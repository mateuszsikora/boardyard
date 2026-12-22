// The capture window of a flash or reset (plan U13, R14; docs/spec.md, "Capture for simulator comparisons"): sets
// the bootloader baud rate, opens the window on the session log before the reset, switches to the application
// baud rate after a time or when a pattern appears, and closes the window after the requested seconds. The bytes
// themselves are in the session log, which the caller reads from the window's start. Documented in
// docs/features/serial-logs-technical.md.

import type { CaptureSettings, LogCursor } from "@boardyard/shared";
import type { Clock } from "../clock.ts";

/** What a capture needs of the board's logical port. */
export interface CapturePort {
  readonly baud: number;
  /**
   * False when the port refuses the change (a driver operation holds it, or it is closed). True for the rate it
   * already has, without a change.
   */
  setBaud(baud: number): boolean;
  subscribe(listener: (chunk: Uint8Array) => void): () => void;
  /** Reads bytes as they arrive, not coalesced, until the returned function is called. */
  lowLatency(): () => void;
}

/** Waits `ms` on `clock`; rejects with the signal's reason when `signal` aborts first. */
export function sleep(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const handle = clock.setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clock.clearTimeout(handle);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

/**
 * Watches board bytes for `pattern`, byte for byte (the pattern as UTF-8), across chunk boundaries, and calls
 * `found` once when it appears.
 */
export function patternWatcher(pattern: string, found: () => void): (chunk: Uint8Array) => void {
  const needle = Buffer.from(pattern, "utf8").toString("latin1");
  let tail = "";
  let done = false;
  return (chunk) => {
    if (done) return;
    const text = tail + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1");
    if (text.includes(needle)) {
      done = true;
      found();
      return;
    }
    tail = text.slice(Math.max(0, text.length - (needle.length - 1)));
  };
}

export type CaptureWindowOptions = {
  port: CapturePort;
  clock: Clock;
  settings: CaptureSettings;
  /** Aborts the capture: the lease ended, or the server stops. */
  signal: AbortSignal;
  /**
   * Resets the board and resolves with the log position at the reset, where the window starts. Calls `begin` once,
   * right before the reset itself, after anything it waits for first (a USB-Serial/JTAG reset lets the chip's old
   * output through before its marker): the window's seconds and the switch pattern count from there. A reset that
   * never calls it starts them when it resolves. Calls `cancel` when that reset reached no chip and another one
   * follows: the window waits for that one's `begin`, or its end.
   */
  reset(begin: () => void, cancel: () => void): Promise<LogCursor>;
};

/**
 * Records one capture window: sets `bootBaud` on the port, resets the board, and waits until `seconds` have passed
 * since the reset began (`begin`), switching to `appBaud` on the way when the settings ask for a switch (after
 * `after` seconds, or when `pattern` appears in the board's bytes from `begin` on; bytes before it, such as the old
 * output a USB-Serial/JTAG reset lets through, are recorded but do not switch). Resolves with
 * the log position at the reset. The port keeps the baud rate the capture ended at, the one the board talks at;
 * when the reset fails, it goes back to the rate it had before, since the board never got to the capture.
 */
export async function recordWindow(options: CaptureWindowOptions): Promise<LogCursor> {
  const { port, clock, settings, signal } = options;
  const setBaud = (baud: number) => {
    // The port itself skips a rate it already has, and applies again one its transport refused.
    if (!port.setBaud(baud)) throw new Error(`the port refused the baud rate ${baud}`);
  };
  const before = port.baud;
  setBaud(settings.bootBaud);
  const change = settings.baudSwitch;
  let switchError: unknown;
  const switchBaud = () => {
    if (change === null) return;
    try {
      setBaud(change.appBaud);
    } catch (error) {
      switchError = error;
    }
  };
  let start: number | null = null;
  /** Opens the window, once; returns when it opened. */
  const begin = (): number => {
    start ??= clock.monotonic();
    return start;
  };
  const watch = change !== null && "pattern" in change ? patternWatcher(change.pattern, switchBaud) : null;
  const unsubscribe =
    watch === null
      ? () => {}
      : port.subscribe((chunk) => {
          if (start !== null) watch(chunk);
        });
  // Bytes are timestamped when read, and the pattern switch reacts when they are read: no wait between reads.
  const coalesce = port.lowLatency();
  const timers = new AbortController();
  try {
    let from: LogCursor;
    try {
      from = await options.reset(begin, () => {
        start = null;
      });
    } catch (error) {
      port.setBaud(before);
      throw error;
    }
    const began = begin();
    const elapsed = () => clock.monotonic() - began;
    const both = AbortSignal.any([signal, timers.signal]);
    if (change !== null && "after" in change) {
      sleep(clock, Math.max(0, change.after * 1000 - elapsed()), both).then(switchBaud, () => {});
    }
    await sleep(clock, Math.max(0, settings.seconds * 1000 - elapsed()), signal);
    if (switchError !== undefined) throw switchError;
    return from;
  } finally {
    timers.abort();
    unsubscribe();
    coalesce();
  }
}
