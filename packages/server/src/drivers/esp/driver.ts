// The esp driver (docs/spec.md, "Drivers"; plan U7): Espressif chips behind a UART bridge or their own USB,
// identified, reset, flashed and erased with esptool, and their eFuses read with espefuse, each as a subprocess
// killed at the call's deadline (plan KTD6, plan R33). A board on `usb-cdc` that esptool's reset does not reach is
// restarted into download mode with a 1200 baud touch and followed through its re-enumeration. Documented in
// docs/features/boards-technical.md.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Fingerprint, InterfaceType } from "@boardyard/shared";
import { normalizeMac, REENUMERATION_GRACE_MS } from "../../boards/identity.ts";
import { type Clock, systemClock } from "../../clock.ts";
import type { SerialDevice } from "../../devices/topology.ts";
import type { UsbReset } from "../../devices/usb-reset.ts";
import type { LineState } from "../../serial/transport.ts";
import {
  type Driver,
  type DriverCall,
  type DriverCapabilities,
  DriverError,
  type DriverTarget,
  type FlashImage,
  type FlashOptions,
  type LineStep,
  type ProbeResult,
  type ResetKind,
} from "../contract.ts";
import {
  type AfterReset,
  type BeforeReset,
  Esptool,
  type EsptoolOptions,
  parseChipInfo,
  parseHardware,
  withTempDir,
} from "./esptool.ts";
import { openLines, resetInvocation, resetLines, resetStrategy } from "./reset.ts";
import { type Touch, touch1200 } from "./touch.ts";

export const ESP_FAMILY = "esp";

const hex = (value: number) => `0x${value.toString(16)}`;

/**
 * The USB IDs the esp driver takes (docs/spec.md, "Drivers"): Espressif's own VID (native USB), and the UART
 * bridges of ESP boards: the CP2102, CH340, CH9102 and CH343. Other bridges (FTDI, PL2303) stay generic-serial.
 */
export const ESP_USB_IDS: readonly string[] = ["303a:*", "10c4:ea60", "1a86:7523", "1a86:55d4", "1a86:55d3"];

/** The Espressif USB-Serial/JTAG controller, whose USB serial is the chip's MAC (plan KTD4). */
export const USB_SERIAL_JTAG = "303a:1001";

/** Whether the device's `vid:pid` is in `ids`, where `<vid>:*` takes any product of the vendor. */
export function matchesUsbIds(ids: readonly string[], device: SerialDevice): boolean {
  return ids.some((id) => id === `${device.vid}:${device.pid}` || id === `${device.vid}:*`);
}

/** The MAC an Espressif USB-Serial/JTAG interface reports as its USB serial; null for any other device. */
export function usbSerialJtagFingerprint(device: SerialDevice): Fingerprint | null {
  if (`${device.vid}:${device.pid}` !== USB_SERIAL_JTAG) return null;
  const mac = normalizeMac(device.serial);
  return mac === null ? null : { kind: "mac", value: mac };
}

/** The esp driver's capabilities; `power_cycle` is the RTS reset that stands in on slots without power (KTD14). */
export const ESP_CAPABILITIES: Readonly<DriverCapabilities> = Object.freeze({
  reset: true,
  bootloader: true,
  flash: true,
  power_cycle: "emulated",
});

/**
 * The chips the driver takes: those whose eFuses espefuse reads, the ESP32 family. esptool also knows the ESP8266,
 * which has no eFuse baseline to take, so it would end `error` (`efuse_baseline_failed`) on every plug-in.
 */
export function isSupportedChip(chip: string): boolean {
  return chip.startsWith("esp32");
}

/**
 * The baud rate of `write-flash` over a UART bridge: esptool's documented safe fast rate, which every bridge the
 * driver takes (CP2102, CH340, CH9102, CH343) supports. A 16 MiB image takes about 6 minutes at it uncompressed,
 * against about 24 at esptool's default 115200. Native USB ignores the rate.
 */
export const FLASH_BAUD = 460800;

/**
 * How the driver follows a board through the re-enumeration of a 1200 baud touch, and of the reset that ends the
 * run after it, in milliseconds of monotonic time:
 * - `pollMs` between looks at the board's interface (`DriverTarget.current`);
 * - `goneMs`, after a failure other than "no answer in download mode", for the board registry to report the device
 *   gone (udev and the sysfs scan tell it a little after the device left); a device still there then was not reset;
 * - `leaveMs` for a device to leave the bus after the touch (or the final reset), else the touch did nothing (or the
 *   firmware stays on the bus);
 * - `returnMs` for a device that left to come back, counted from when it left: the board registry's default
 *   re-enumeration window, REENUMERATION_GRACE_MS;
 * - `minMs`, the least time before the call's deadline for which a touch is still tried.
 */
export type TouchTimings = { pollMs: number; goneMs: number; leaveMs: number; returnMs: number; minMs: number };

export const TOUCH_TIMINGS: Readonly<TouchTimings> = Object.freeze({
  pollMs: 100,
  goneMs: 1000,
  leaveMs: 3000,
  returnMs: REENUMERATION_GRACE_MS,
  minMs: 5000,
});

/** How long before the call's deadline the wait after the final reset gives up, so the call itself ends in time. */
const DEADLINE_MARGIN_MS = 500;

export type EspDriverOptions = EsptoolOptions & {
  /** The `write-flash` baud rate over a UART bridge; default FLASH_BAUD. */
  flashBaud?: number;
  /** The 1200 baud touch; default `touch1200`, on the serial port library. */
  touch?: Touch;
  /**
   * Resets from the host a USB-Serial/JTAG device that stopped answering (#194); `boardyard serve` passes `usbReset`.
   * Without it, a call on such a device fails.
   */
  usbReset?: UsbReset;
  /** Default TOUCH_TIMINGS. */
  touchTimings?: Partial<TouchTimings>;
  /** The clock of the waits around a touch; `DriverCall.deadline` must be on its monotonic clock. Default systemClock. */
  clock?: Clock;
};

/**
 * A run of esptool or espefuse on `port` through an interface of `type`, with `before`, and `after` where the run
 * resets the chip into its firmware (a run that leaves it in the bootloader passes `no-reset` itself).
 */
type Attempt<T> = (port: string, before: BeforeReset, after: AfterReset, type: InterfaceType) => Promise<T>;

/** `error` with `; <why>` after its message (without its final full stop), keeping its `failure` unless one is given. */
function failWith(error: DriverError, why: string, failure = error.failure): DriverError {
  return new DriverError("failed", error.operation, `${error.message.replace(/\.$/, "")}; ${why}`, {
    cause: error,
    ...(failure === null ? {} : { failure }),
  });
}

export class EspDriver implements Driver {
  readonly family = ESP_FAMILY;
  readonly capabilities = ESP_CAPABILITIES;
  readonly #esptool: Esptool;
  readonly #flashBaud: number;
  readonly #touch: Touch;
  readonly #usbReset: UsbReset | undefined;
  readonly #timings: TouchTimings;
  readonly #clock: Clock;

  constructor(options: EspDriverOptions = {}) {
    this.#esptool = new Esptool(options);
    this.#flashBaud = options.flashBaud ?? FLASH_BAUD;
    this.#touch = options.touch ?? touch1200;
    this.#usbReset = options.usbReset;
    this.#timings = { ...TOUCH_TIMINGS, ...options.touchTimings };
    this.#clock = options.clock ?? systemClock;
  }

  match(device: SerialDevice): boolean {
    return matchesUsbIds(ESP_USB_IDS, device);
  }

  fingerprintOf(device: SerialDevice): Fingerprint | null {
    return usbSerialJtagFingerprint(device);
  }

  /**
   * `esptool flash-id`: resets the chip into its bootloader, prints the chip, its MAC and its flash, and resets
   * it into its firmware. The fingerprint is the chip's (base) MAC.
   */
  async probe(target: DriverTarget, call: DriverCall): Promise<ProbeResult> {
    const output = await this.#connect(target, call, true, (port, before, after) =>
      this.#esptool.run({ port, before, after, command: "flash-id" }, "probe", call),
    );
    const info = parseChipInfo(output);
    if (info.chip === null) throw new DriverError("failed", "probe", "esptool flash-id named no chip");
    if (!isSupportedChip(info.chip)) {
      throw new DriverError(
        "failed",
        "probe",
        `esptool flash-id found an ${info.chip}; the esp driver takes ESP32 chips only, whose eFuses espefuse reads`,
      );
    }
    if (info.mac === null) throw new DriverError("failed", "probe", `esptool flash-id printed no MAC for ${info.chip}`);
    return {
      family: ESP_FAMILY,
      chip: info.chip,
      fingerprint: { kind: "mac", value: info.mac },
      flashSize: info.flashSize,
      hardware: parseHardware(output),
    };
  }

  async reset(target: DriverTarget, call: DriverCall): Promise<void> {
    await this.#connect(target, call, true, (port, before, after, type) =>
      this.#esptool.run({ ...resetInvocation("run", port, type), before, after }, "reset", call),
    );
  }

  async enterBootloader(target: DriverTarget, call: DriverCall): Promise<void> {
    await this.#connect(target, call, false, (port, before, _after, type) =>
      this.#esptool.run({ ...resetInvocation("bootloader", port, type), before }, "enterBootloader", call),
    );
  }

  resetLines(type: InterfaceType, kind: ResetKind): readonly LineStep[] | null {
    return resetLines(type, kind);
  }

  openLines(type: InterfaceType): LineState | null {
    return openLines(type);
  }

  /**
   * `esptool write-flash` with every part at its offset, written to a temporary directory first, at `flashBaud`
   * over a UART bridge; esptool checks
   * each part's MD5 after writing it (plan KTD24), then resets the chip into the new firmware, or with
   * `reset: false` leaves it in the bootloader (`--after no-reset`). Images are checked by `image.ts` before they
   * get here.
   */
  async flash(target: DriverTarget, image: FlashImage, call: DriverCall, options: FlashOptions = {}): Promise<void> {
    if (image.parts.length === 0) throw new DriverError("failed", "flash", "the image has no parts");
    const resets = options.reset !== false;
    await withTempDir(async (dir) => {
      const args: string[] = ["--no-progress"];
      for (const [index, part] of image.parts.entries()) {
        const file = join(dir, `part-${index}-0x${part.offset.toString(16)}.bin`);
        await writeFile(file, part.data);
        args.push(`0x${part.offset.toString(16)}`, file);
      }
      await this.#connect(target, call, resets, (port, before, after, type) =>
        this.#esptool.run(
          {
            port,
            ...(type === "uart" ? { baud: this.#flashBaud } : {}),
            before,
            after: resets ? after : "no-reset",
            command: "write-flash",
            args,
          },
          "flash",
          call,
        ),
      );
    });
  }

  /** `esptool erase-region <offset> <size>`; both must be multiples of the 4 KB erase sector. */
  async eraseRegion(target: DriverTarget, offset: number, size: number, call: DriverCall): Promise<void> {
    await this.#connect(target, call, true, (port, before, after) =>
      this.#esptool.run(
        { port, before, after, command: "erase-region", args: [hex(offset), hex(size)] },
        "eraseRegion",
        call,
      ),
    );
  }

  /** `esptool read-flash <offset> <size> <file>`, through a temporary file. */
  async readFlash(target: DriverTarget, offset: number, size: number, call: DriverCall): Promise<Uint8Array> {
    return withTempDir(async (dir) => {
      const file = join(dir, "read.bin");
      await this.#connect(target, call, true, (port, before, after) =>
        this.#esptool.run(
          { port, before, after, command: "read-flash", args: [hex(offset), hex(size), file] },
          "readFlash",
          call,
        ),
      );
      const data = await readFile(file);
      if (data.length !== size) {
        throw new DriverError("failed", "readFlash", `esptool read-flash returned ${data.length} of ${size} bytes`);
      }
      return new Uint8Array(data);
    });
  }

  /** `esptool erase-flash`: the whole flash. Cleanup erases only the flash in use unless it must (plan U15). */
  async erase(target: DriverTarget, call: DriverCall): Promise<void> {
    await this.#connect(target, call, true, (port, before, after) =>
      this.#esptool.run({ port, before, after, command: "erase-flash" }, "erase", call),
    );
  }

  /**
   * `espefuse summary --format json`, as a dump of each eFuse's raw value (parseEfuseSummary). espefuse 5 closes
   * the port before its `--after` reset, and a watchdog reset writes the chip's registers through that port, so
   * `--after watchdog-reset` fails with pySerial's `PortNotOpenError` once the summary is written. Where the reset
   * out of the bootloader is a watchdog reset (`usb-cdc`), espefuse leaves the chip in the bootloader
   * (`--after no-reset`) and the driver's reset, an esptool run, starts the firmware again.
   */
  async readEfuse(target: DriverTarget, call: DriverCall): Promise<Record<string, string>> {
    return this.#connect(target, call, true, async (port, before, after, type) => {
      if (after !== "watchdog-reset") return this.#esptool.readEfuse(port, before, after, "readEfuse", call);
      const dump = await this.#esptool.readEfuse(port, before, "no-reset", "readEfuse", call);
      await this.#esptool.run(resetInvocation("run", port, type), "readEfuse", call);
      return dump;
    });
  }

  /**
   * Runs `attempt` on the target with its interface's reset into the bootloader. On USB-Serial/JTAG, when the target
   * can be followed and the device was replaced while the run failed, the call starts over once on its successor; a
   * device still there that stopped answering is reset from the host first (`#afterJtagFailure`). On `usb-cdc`, when
   * the target can be followed (`current`) and the run failed because the chip did not answer in download mode, or
   * because the device went away under it (the registry hears of that within `goneMs`): a device still there gets a 1200 baud
   * touch while enough time is left, the device that takes its place in the slot is waited for, and `attempt` runs
   * again on it with `--before no-reset --after no-reset`. When the call resets the chip into its firmware
   * (`resets`), a `--no-stub chip-id` run then restarts it with a watchdog reset, and the driver waits for a firmware
   * with its own USB stack to come back on the bus too, so the board's operation still holds it while it
   * re-enumerates.
   */
  async #connect<T>(
    target: DriverTarget,
    call: DriverCall,
    resets: boolean,
    attempt: Attempt<T>,
    retried = false,
  ): Promise<T> {
    const type = target.device.interfaceType;
    const strategy = resetStrategy(type);
    try {
      return await attempt(target.port, strategy.before, strategy.hardReset, type);
    } catch (error) {
      if (type === "uart" || call.signal.aborted || !(error instanceof DriverError) || error.kind !== "failed") {
        throw error;
      }
      if (type === "usb-serial-jtag") {
        if (retried) throw error;
        return this.#connect(await this.#afterJtagFailure(target, call, error), call, resets, attempt, true);
      }
      const current = target.current;
      if (current === undefined) throw error;
      const stillThere = () => current()?.key === target.device.key;
      const fail = (why: string) => failWith(error, why);
      let why = "the board did not come back on the bus";
      if (error.failure !== "connect") {
        if (!(await this.#until(() => !stillThere(), this.#timings.goneMs, call.signal))) throw error;
      } else if (stillThere()) {
        if (call.deadline - this.#clock.monotonic() < this.#timings.minMs) {
          throw fail("too little time was left for a 1200 baud touch");
        }
        why = "a 1200 baud touch did not restart the board into download mode";
        await this.#touch(target.port).catch((touchError: unknown) => {
          why = `the 1200 baud touch failed: ${touchError instanceof Error ? touchError.message : String(touchError)}`;
        });
      }
      const successor = await this.#successor(target.device, current, call.signal, call.deadline);
      if (successor === null) throw fail(why);
      // The run leaves the chip in download mode: an RTS reset through USB-Serial/JTAG would restart it there again,
      // because firmware that restarts into download mode on a touch sets the chip's "force download boot" bit,
      // which only a watchdog reset clears; and espefuse 5's own watchdog reset fails (it closes the port first).
      const result = await attempt(successor.tty, "no-reset", "no-reset", successor.interfaceType);
      if (resets) {
        await this.#esptool.run(
          { port: successor.tty, before: "no-reset", after: "watchdog-reset", stub: false, command: "chip-id" },
          error.operation,
          call,
        );
        await this.#successor(successor, current, call.signal, call.deadline - DEADLINE_MARGIN_MS);
      }
      return result;
    }
  }

  /**
   * The target on which a call that failed on USB-Serial/JTAG with `error` starts over once, with that target's own
   * reset; rejects when there is none:
   * - the device that took its place, when the run met a device on its way out: the reset that ended the previous call
   *   started firmware with its own USB stack, which took the bus (and often the same tty name) only once that call
   *   had returned;
   * - when the device is still there but stopped answering, because such firmware took the port and the host saw no
   *   disconnect (#194), the device that enumerates after a reset from the host, or the same one when the reset
   *   brought it back, on the tty it has now when the target can be followed. A target that cannot be followed fails
   *   with `usb_reset` in the first of these two cases.
   */
  async #afterJtagFailure(target: DriverTarget, call: DriverCall, error: DriverError): Promise<DriverTarget> {
    const { device, current } = target;
    const left = () => current !== undefined && current()?.key !== device.key;
    if (current === undefined || !(await this.#until(left, this.#timings.goneMs, call.signal))) {
      // A write that read back differently went through a device that answers.
      const outcome = error.failure === "verify" ? undefined : await this.#usbReset?.(device, call.signal);
      call.signal.throwIfAborted();
      if (outcome === "reset") {
        if (current === undefined) return target;
        // The tty was away, and its name can be another one now: the registry hears of either within `goneMs`.
        await this.#until(left, this.#timings.goneMs, call.signal);
        await this.#until(() => current() !== null, this.#timings.goneMs, call.signal);
        const back = current();
        return back === null ? target : { port: back.tty, device: back, current };
      }
      // It may have left during the check: by itself, or by a reset that a lease's port began and did not wait for.
      if (outcome !== "left" && !left()) throw error;
      if (current === undefined) {
        throw failWith(error, "its USB device had stopped answering and was reset from the host", "usb_reset");
      }
    }
    const successor = await this.#successor(device, current, call.signal, call.deadline);
    if (successor === null) throw failWith(error, "the board did not come back on the bus");
    return { port: successor.tty, device: successor, current };
  }

  /**
   * The device that took `device`'s place in its slot (`current` names another one), once it is there; null when
   * `device` is still there after `leaveMs`, when it left and nothing came back within `returnMs` of leaving, or at
   * `until` (monotonic time).
   */
  async #successor(
    device: SerialDevice,
    current: () => SerialDevice | null,
    signal: AbortSignal,
    until: number,
  ): Promise<SerialDevice | null> {
    const { pollMs, leaveMs, returnMs } = this.#timings;
    const start = this.#clock.monotonic();
    let leftAt: number | undefined;
    for (;;) {
      const now = current();
      if (now !== null && now.key !== device.key) return now;
      const time = this.#clock.monotonic();
      if (now === null) leftAt ??= time;
      if (time >= until || (leftAt === undefined ? time - start >= leaveMs : time - leftAt >= returnMs)) return null;
      await this.#sleep(pollMs, signal);
    }
  }

  /** Whether `condition` holds within `ms`, looked at every `pollMs`. */
  async #until(condition: () => boolean, ms: number, signal: AbortSignal): Promise<boolean> {
    const end = this.#clock.monotonic() + ms;
    for (;;) {
      if (condition()) return true;
      if (this.#clock.monotonic() >= end) return false;
      await this.#sleep(this.#timings.pollMs, signal);
    }
  }

  /** Waits `ms` on the clock; rejects with the signal's reason when it aborts first. */
  #sleep(ms: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.#clock.clearTimeout(handle);
        reject(signal.reason);
      };
      const handle = this.#clock.setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        resolve();
      }, ms);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
}
