// The driver contract (plan U6, R4, R33, KTD6): what every board family implements, the deadline and abort
// signal every call takes, and `withDeadline`, which ends a call at its deadline whether the driver listens to the
// signal or not. A new family is a new module behind this contract. Documented in docs/features/boards-technical.md.

import type { Fingerprint, Hardware, InterfaceType } from "@boardyard/shared";
import type { Clock, TimeoutHandle } from "../clock.ts";
import type { SerialDevice } from "../devices/topology.ts";
import type { LineState } from "../serial/transport.ts";

/**
 * What every driver call gets: `deadline`, a time on the server's monotonic clock (`Clock.monotonic()`) by which
 * it must be done, and `signal`, which aborts at the deadline or when the caller gives up. A driver that runs a
 * subprocess kills it when `signal` aborts (plan KTD6).
 */
export type DriverCall = { readonly deadline: number; readonly signal: AbortSignal };

/** The serial interface a call goes through. */
export type DriverTarget = {
  /** What the driver opens: the tty, `/dev/ttyUSB0` (an `rfc2217://` URL for simulated boards, plan KTD16). */
  port: string;
  device: SerialDevice;
  /**
   * The board's interface that is now where `device` was: `device` itself, the device that took its place in the
   * same slot after a re-enumeration (a native-USB reset), or null while none is there. The board registry gives it
   * for the probes and operations of boards without a lease, and for the calls of a leased board that end with the
   * chip running its firmware (a lease's reset, a flash that resets); the esp driver follows a board through the
   * re-enumeration of its 1200 baud touch with it. Without it, a driver cannot follow a board that re-enumerates.
   */
  current?: () => SerialDevice | null;
};

/** What a probe found out about the board behind an interface (docs/spec.md, "Flow after plug-in", step 3). */
export type ProbeResult = {
  family: string;
  /** As esptool names it, e.g. `esp32c6`; null when the family has no chips. */
  chip: string | null;
  fingerprint: Fingerprint;
  /** Flash size in bytes, when the probe reports it. */
  flashSize: number | null;
  /** The chip and flash as the probe read them; null for a driver that reads none (generic serial). */
  hardware: ProbedHardware | null;
};

/** The board's hardware as a probe reads it: `Hardware` of the API without `probedAt`, which the server sets. */
export type ProbedHardware = Omit<Hardware, "probedAt">;

/** What the boards of a driver can do, before slot power and settings are taken into account. */
export type DriverCapabilities = {
  reset: boolean;
  bootloader: boolean;
  flash: boolean;
  /** `emulated`: an RTS reset stands in for a power cycle on slots that cannot cut VBUS (plan KTD14). */
  power_cycle: "emulated" | "none";
};

/** An image to write: each part at its flash offset. `esp/image.ts` builds it from a `.bin` or `flasher_args.json`. */
export type FlashImage = { parts: { offset: number; data: Uint8Array }[] };

/** `run`: restart into the firmware in flash; `bootloader`: stop in the ROM bootloader (download mode). */
export type ResetKind = "run" | "bootloader";

/** One step of a reset done with the modem lines: set both lines, then wait `ms` before the next step. */
export type LineStep = { dtr: boolean; rts: boolean; ms: number };

export type FlashOptions = {
  /**
   * Reset the board into the new firmware when the write is done (the default). False leaves it in the
   * bootloader, for a caller that resets it on an open port so the recording runs through the reset (plan U13).
   */
  reset?: boolean;
};

export interface Driver {
  /** The family of the boards it identifies, e.g. `esp`; used in selectors and in the board ID's prefix. */
  readonly family: string;
  readonly capabilities: DriverCapabilities;
  /** Whether the device is one this driver may handle, from its USB descriptors alone (VID/PID). */
  match(device: SerialDevice): boolean;
  /**
   * The fingerprint the device's USB descriptors prove without opening the port (an Espressif USB-Serial/JTAG
   * interface reports the chip's MAC as its USB serial, plan KTD4), or null when only a probe can tell.
   */
  fingerprintOf?(device: SerialDevice): Fingerprint | null;
  /** Identifies the board behind the interface. May reset it, so it never runs on a leased board. */
  probe(target: DriverTarget, call: DriverCall): Promise<ProbeResult>;
  reset(target: DriverTarget, call: DriverCall): Promise<void>;
  enterBootloader(target: DriverTarget, call: DriverCall): Promise<void>;
  flash(target: DriverTarget, image: FlashImage, call: DriverCall, options?: FlashOptions): Promise<void>;
  /**
   * The DTR/RTS sequence that resets a board behind an interface of `type` into `kind`, for a server that holds the
   * port open and toggles the lines itself, so the session log records the board through the reset (plan U13); null
   * when the driver has no such sequence for that interface and kind (the lines reach no reset there, or the reset
   * needs the driver's own tool), and the caller uses `reset` or `enterBootloader` instead.
   */
  resetLines?(type: InterfaceType, kind: ResetKind): readonly LineStep[] | null;
  /**
   * The DTR and RTS levels that let a board behind an interface of `type` run, which the server sets right after it
   * opens the interface itself (a lease's port, the idle console) unless a lease has set the lines: the kernel
   * asserts both when a tty opens, and some auto-reset circuits hold the chip in reset while RTS is asserted. Null
   * leaves the lines as the open left them.
   */
  openLines?(type: InterfaceType): LineState | null;
  /** Erases the whole flash (`erase-flash`). Cleanup erases only the flash in use with `eraseRegion` (plan U15). */
  erase?(target: DriverTarget, call: DriverCall): Promise<void>;
  /** Erases `size` bytes from `offset`, both multiples of the erase sector (4 KB). */
  eraseRegion?(target: DriverTarget, offset: number, size: number, call: DriverCall): Promise<void>;
  /** Reads `size` bytes of flash from `offset`. */
  readFlash?(target: DriverTarget, offset: number, size: number, call: DriverCall): Promise<Uint8Array>;
  /** The eFuse dump that is the board's baseline on first sight (docs/spec.md, "Protection against permanent damage"). */
  readEfuse?(target: DriverTarget, call: DriverCall): Promise<unknown>;
}

/** Why a driver call failed: past its deadline, given up by the caller, or failed on its own. */
export type DriverErrorKind = "timeout" | "aborted" | "failed";

/**
 * What a `failed` call found, when the driver can tell: `verify`, written flash read back differently (esptool's MD5
 * check, plan KTD24); `connect`, the chip did not answer in download mode (plan U15 reports the board `unreachable`);
 * `usb_reset`, the board's USB device had stopped answering and the driver reset it from the host, so the board comes
 * back on the bus, maybe as another interface, and the call can run again then (#194). Only a call that cannot follow
 * the board (`DriverTarget.current`) fails with it.
 */
export type DriverFailure = "verify" | "connect" | "usb_reset";

export class DriverError extends Error {
  override readonly name = "DriverError";
  readonly kind: DriverErrorKind;
  /** The call, e.g. `probe`. */
  readonly operation: string;
  readonly failure: DriverFailure | null;

  constructor(
    kind: DriverErrorKind,
    operation: string,
    message: string,
    options?: { cause?: unknown; failure?: DriverFailure },
  ) {
    super(message, options);
    this.kind = kind;
    this.operation = operation;
    this.failure = options?.failure ?? null;
  }
}

/**
 * Runs one driver call with a deadline `timeoutMs` from now on `clock`'s monotonic clock. At the deadline the
 * signal aborts and the returned promise rejects with a `timeout` DriverError, even when the driver ignores the
 * signal, so a hung driver never blocks a board (plan R33); when `abort` (the caller's own signal) fires first, it
 * rejects with an `aborted` one. A driver error other than a DriverError becomes a `failed` one.
 */
export function withDeadline<T>(
  clock: Clock,
  operation: string,
  timeoutMs: number,
  run: (call: DriverCall) => Promise<T>,
  abort?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const deadline = clock.monotonic() + timeoutMs;
  return new Promise<T>((resolve, reject) => {
    let handle: TimeoutHandle | undefined;
    const stop = (error: DriverError) => {
      if (controller.signal.aborted) return;
      settle();
      controller.abort(error);
      reject(error);
    };
    const onAbort = () => stop(new DriverError("aborted", operation, `${operation} was cancelled`));
    function settle() {
      if (handle !== undefined) clock.clearTimeout(handle);
      abort?.removeEventListener("abort", onAbort);
    }
    if (abort?.aborted === true) {
      onAbort();
      return;
    }
    abort?.addEventListener("abort", onAbort, { once: true });
    handle = clock.setTimeout(
      () => stop(new DriverError("timeout", operation, `${operation} did not finish within ${timeoutMs / 1000} s`)),
      timeoutMs,
    );
    let started: Promise<T>;
    try {
      started = run({ deadline, signal: controller.signal });
    } catch (error) {
      started = Promise.reject(error);
    }
    started.then(
      (value) => {
        settle();
        if (!controller.signal.aborted) resolve(value);
      },
      (error: unknown) => {
        settle();
        if (controller.signal.aborted) return;
        controller.abort(error);
        reject(
          error instanceof DriverError
            ? error
            : new DriverError("failed", operation, error instanceof Error ? error.message : String(error), {
                cause: error,
              }),
        );
      },
    );
  });
}
