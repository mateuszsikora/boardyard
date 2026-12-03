// The esp driver (docs/spec.md, "Drivers"; plan U7): Espressif chips behind a UART bridge or their own USB,
// identified, reset, flashed and erased with esptool, and their eFuses read with espefuse, each as a subprocess
// killed at the call's deadline (plan KTD6, plan R33). Documented in docs/features/boards-technical.md.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Fingerprint, InterfaceType } from "@boardyard/shared";
import { normalizeMac } from "../../boards/identity.ts";
import type { SerialDevice } from "../../devices/topology.ts";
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
import { Esptool, type EsptoolOptions, parseChipInfo, withTempDir } from "./esptool.ts";
import { openLines, resetInvocation, resetLines, resetStrategy } from "./reset.ts";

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

export type EspDriverOptions = EsptoolOptions & {
  /** The `write-flash` baud rate over a UART bridge; default FLASH_BAUD. */
  flashBaud?: number;
};

export class EspDriver implements Driver {
  readonly family = ESP_FAMILY;
  readonly capabilities = ESP_CAPABILITIES;
  readonly #esptool: Esptool;
  readonly #flashBaud: number;

  constructor(options: EspDriverOptions = {}) {
    this.#esptool = new Esptool(options);
    this.#flashBaud = options.flashBaud ?? FLASH_BAUD;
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
    const strategy = resetStrategy(target.device.interfaceType);
    const output = await this.#esptool.run(
      { port: target.port, before: strategy.before, after: strategy.hardReset, command: "flash-id" },
      "probe",
      call.signal,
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
    };
  }

  async reset(target: { port: string; device: Pick<SerialDevice, "interfaceType"> }, call: DriverCall): Promise<void> {
    await this.#esptool.run(resetInvocation("run", target.port, target.device.interfaceType), "reset", call.signal);
  }

  async enterBootloader(
    target: { port: string; device: Pick<SerialDevice, "interfaceType"> },
    call: DriverCall,
  ): Promise<void> {
    await this.#esptool.run(
      resetInvocation("bootloader", target.port, target.device.interfaceType),
      "enterBootloader",
      call.signal,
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
    const strategy = resetStrategy(target.device.interfaceType);
    await withTempDir(async (dir) => {
      const args: string[] = ["--no-progress"];
      for (const [index, part] of image.parts.entries()) {
        const file = join(dir, `part-${index}-0x${part.offset.toString(16)}.bin`);
        await writeFile(file, part.data);
        args.push(`0x${part.offset.toString(16)}`, file);
      }
      await this.#esptool.run(
        {
          port: target.port,
          ...(target.device.interfaceType === "uart" ? { baud: this.#flashBaud } : {}),
          before: strategy.before,
          after: options.reset === false ? "no-reset" : strategy.hardReset,
          command: "write-flash",
          args,
        },
        "flash",
        call.signal,
      );
    });
  }

  /** `esptool erase-region <offset> <size>`; both must be multiples of the 4 KB erase sector. */
  async eraseRegion(target: DriverTarget, offset: number, size: number, call: DriverCall): Promise<void> {
    const strategy = resetStrategy(target.device.interfaceType);
    await this.#esptool.run(
      {
        port: target.port,
        before: strategy.before,
        after: strategy.hardReset,
        command: "erase-region",
        args: [hex(offset), hex(size)],
      },
      "eraseRegion",
      call.signal,
    );
  }

  /** `esptool read-flash <offset> <size> <file>`, through a temporary file. */
  async readFlash(target: DriverTarget, offset: number, size: number, call: DriverCall): Promise<Uint8Array> {
    const strategy = resetStrategy(target.device.interfaceType);
    return withTempDir(async (dir) => {
      const file = join(dir, "read.bin");
      await this.#esptool.run(
        {
          port: target.port,
          before: strategy.before,
          after: strategy.hardReset,
          command: "read-flash",
          args: [hex(offset), hex(size), file],
        },
        "readFlash",
        call.signal,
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
    const strategy = resetStrategy(target.device.interfaceType);
    await this.#esptool.run(
      { port: target.port, before: strategy.before, after: strategy.hardReset, command: "erase-flash" },
      "erase",
      call.signal,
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
    const { interfaceType } = target.device;
    const strategy = resetStrategy(interfaceType);
    const watchdog = strategy.hardReset === "watchdog-reset";
    const after = watchdog ? "no-reset" : strategy.hardReset;
    const dump = await this.#esptool.readEfuse(target.port, strategy.before, after, "readEfuse", call.signal);
    if (watchdog) await this.#esptool.run(resetInvocation("run", target.port, interfaceType), "readEfuse", call.signal);
    return dump;
  }
}
