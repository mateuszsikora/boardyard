// The logical port of a board (plan U8, R12, KTD9): owns the board's serial transport, follows the interface by
// USB path through re-enumeration and reopens it under its new tty, applies baud and line changes, fans board
// bytes out to subscribers, records both directions and markers to the session log, and lends the port to a
// driver operation, dropping agent writes and line changes meanwhile and keeping a baud rate for the reopen.
// Documented in docs/features/serial-logs-technical.md.

import type { InterfaceType, LogCursor, LogDirection, LogMarkerKind } from "@boardyard/shared";
import type { Logger } from "../log.ts";
import type { LineState, PurgeDirection, SerialTransport, TransportOpener } from "./transport.ts";

/** The baud rate a port opens at until something sets another (docs/spec.md, both capture rates default to it). */
export const MAX_PENDING_WRITE_BYTES = 1024 * 1024;
const WRITE_CHUNK_BYTES = 4096;
const MAX_PENDING_OPERATIONS = 4096;
export class SerialQueueFull extends Error {
  constructor() {
    super("The serial write queue is full.");
  }
}

export const DEFAULT_BAUD = 115200;

/**
 * How often, and how far apart, the port tries to reopen its tty after a driver operation (`yieldTo`) before it
 * counts the device as gone: the tool may still be letting go of the tty, or the device may be re-enumerating
 * after a reset, so the first open can fail for a moment.
 */
export const REOPEN_ATTEMPTS = 5;
export const REOPEN_DELAY_MS = 200;

/**
 * How long a USB-Serial/JTAG reset on the open port (`pulse`) waits, after a later step's line change failed, for
 * the transport to report the device gone, and how often it looks: a tty whose device left refuses the change at
 * once, while the reader hears of the loss a moment later.
 */
export const LEAVE_WAIT_MS = 1000;
export const LEAVE_POLL_MS = 50;

/**
 * How a USB-Serial/JTAG reset on the open port (`pulse`) lets the old firmware's output through first. It always waits
 * until the port has received nothing for BACKLOG_QUIET_MS, counted from the reset's turn at the earliest, at most
 * BACKLOG_MAX_MS, so a line still in transit over USB lands before the `reset` marker, not in the reset's capture
 * (#193). What the firmware prints between that wait and the first step, a few milliseconds, can still land after the
 * marker, and so can the output of firmware that never pauses for BACKLOG_QUIET_MS.
 *
 * A port just opened, or silent since its open, can have a backlog in the chip too. The chip keeps what its
 * firmware printed while no host read the port (up to about 1 KB): an ESP32-C6 hands it over a few milliseconds after
 * the open, an ESP32-C3 only at its next write or at the next change of the lines, which the reset's own first step
 * would be. Within BACKLOG_WINDOW_MS of the transport's open, and on a port that has received nothing since its open,
 * the reset therefore releases both lines, which restarts nothing on USB-Serial/JTAG, before that wait. A port open
 * longer that has received bytes since has no backlog left: the firmware's writes since the open handed it over.
 */
export const BACKLOG_WINDOW_MS = 2000;
export const BACKLOG_QUIET_MS = 50;
export const BACKLOG_MAX_MS = 500;

/**
 * A USB-Serial/JTAG reset on the open port (`pulse`) that did not restart the chip: its USB device had stopped
 * answering and was reset from the host (`LogicalPortOptions.usbReset`). The port loses the device and takes the one
 * that enumerates in its place, and the reset can run again then.
 */
export class UsbDeviceReset extends Error {
  override readonly name = "UsbDeviceReset";

  constructor(cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(`${why.replace(/\.$/, "")}; the board's USB device had stopped answering and was reset from the host`, {
      cause,
    });
  }
}

/** The interface a logical port follows; a `SerialDevice` of the device source is one. */
export type PortDevice = { tty: string; usbPath: string; interfaceNumber: number; interfaceType: InterfaceType };

/** Where a port records: a `SessionLogWriter`. */
export interface PortRecorder {
  write(dir: LogDirection, data: Uint8Array): void;
  mark(kind: LogMarkerKind, detail?: string | null): void;
  cursor(): LogCursor;
}

/**
 * `open`: the transport is open. `gone`: the device went away (or could not be opened) and the port waits for it
 * to be added again. `yielded`: a driver operation holds the port. `closed`: for good.
 */
export type PortState = "open" | "gone" | "yielded" | "closed";

export type LogicalPortOptions = {
  boardId: string;
  open: TransportOpener;
  baud?: number;
  recorder?: PortRecorder;
  lines?: LineState;
  /**
   * The lines to set right after each open while nothing has set them (`lines`, `setLines`, `pulse`): the driver's
   * `openLines` for the device, since opening a tty asserts DTR and RTS. Null, or no option, leaves them as the open
   * left them. Not remembered, so a later open asks again, for the device it opens then.
   */
  openLines?: (device: PortDevice) => LineState | null;
  onSettings?: (change: { baud: number } | LineState) => void;
  /**
   * Resets the port's USB-Serial/JTAG device from the host when it stopped answering (#194), and resolves whether it
   * did: its tty then goes away, and the device that enumerates is handed to `deviceAdded`, also when it is the same
   * one. Without it, a device that does not answer stays as it is. `close` waits for it, so whoever closes the port
   * cancels it first (`LeaseRecordings` with the lease's lifetime).
   */
  usbReset?: (device: PortDevice) => Promise<boolean>;
  logger?: Logger;
  /** Waits between reopen attempts after a driver operation: on the server's clock; a real timer by default. */
  wait?: (ms: number) => Promise<void>;
  /** Monotonic milliseconds, on the same clock as `wait` and `pulse`'s wait; `performance.now()` by default. */
  now?: () => number;
};

/** What `yieldTo` returns: the operation's result and the log position where the operation's output starts. */
export type Yielded<T> = { value: T; cursor: LogCursor | null };

const sameInterface = (a: PortDevice, b: PortDevice) =>
  a.usbPath === b.usbPath && a.interfaceNumber === b.interfaceNumber;
const describe = (device: PortDevice) => `${device.tty} (${device.interfaceType})`;

export class LogicalPort {
  readonly boardId: string;
  readonly #open: TransportOpener;
  readonly #logger: Logger | undefined;
  readonly #onSettings: LogicalPortOptions["onSettings"];
  readonly #openLines: LogicalPortOptions["openLines"];
  readonly #usbReset: LogicalPortOptions["usbReset"];
  readonly #wait: (ms: number) => Promise<void>;
  readonly #now: () => number;
  #device: PortDevice;
  #present = true;
  #transport: SerialTransport | null = null;
  /** When the current transport opened, and when the port last received bytes, on `#now`. */
  #openedAt = Number.NEGATIVE_INFINITY;
  /** A failed open reset the USB device since the last open that worked: the next failed one does not. */
  #resetToOpen = false;
  #receivedAt = Number.NEGATIVE_INFINITY;
  /** The transport being closed on purpose; its `closed` callback is not a loss. */
  #closing: SerialTransport | null = null;
  /**
   * The transport the port is closing on purpose while it still holds the device (a driver operation, `close`):
   * what it drains on the way is the board's output and is recorded. A transport closed because the device went,
   * or one not wanted after it opened, is not.
   */
  #draining: SerialTransport | null = null;
  #baud: number;
  /**
   * The transport refused `#baud`, so the tty may still run at another rate, and setting `#baud` again applies it
   * again. It describes the last queued change to `#baud`: every change that is not skipped clears it, and that
   * change's own outcome sets or clears it once it ran, so a later success at the same rate clears an earlier failure.
   */
  #baudFailed = false;
  #loggedBaud: number;
  /**
   * The lines as last set; null until something sets them, so a reopen sets the device's `openLines`, or leaves the
   * lines as the open left them.
   */
  #lines: LineState | null = null;
  #yielded = false;
  /** A `pulse` runs: its reset marker is written already, so a transport's own reset report is not recorded again. */
  #pulsing = false;
  /** How many `pulse` sequences are queued or running; a purge leaves the tty alone meanwhile. */
  #pulses = 0;
  /** How many callers asked for bytes as they arrive (lowLatency); the transport coalesces reads while none do. */
  #lowLatency = 0;
  #closed = false;
  #recorder: PortRecorder | null = null;
  readonly #listeners = new Set<(chunk: Uint8Array) => void>();
  /** Writes and control changes, in order. */
  #pendingBytes = 0;
  #pendingOperations = 0;
  #writes = new AbortController();
  #receivePurges: Promise<void> = Promise.resolve();
  #chain: Promise<void> = Promise.resolve();

  /** Creates the port for `device` and opens it. Use `LogicalPort.open`. */
  private constructor(options: LogicalPortOptions, device: PortDevice) {
    this.boardId = options.boardId;
    this.#open = options.open;
    this.#logger = options.logger;
    this.#device = device;
    this.#onSettings = options.onSettings;
    this.#openLines = options.openLines;
    this.#usbReset = options.usbReset;
    this.#wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = options.now ?? (() => performance.now());
    this.#lines = options.lines ?? null;
    this.#recorder = options.recorder ?? null;
    this.#baud = options.baud ?? DEFAULT_BAUD;
    this.#loggedBaud = this.#baud;
  }

  /** A port following `device`, opened at once; when the open fails, the port is `gone` until the device returns. */
  static async open(options: LogicalPortOptions, device: PortDevice): Promise<LogicalPort> {
    const port = new LogicalPort(options, device);
    await port.#openTransport();
    return port;
  }

  get state(): PortState {
    if (this.#closed) return "closed";
    if (this.#yielded) return "yielded";
    return this.#transport === null ? "gone" : "open";
  }

  /** The interface the port follows, with its current tty. */
  get device(): PortDevice {
    return this.#device;
  }

  get baud(): number {
    return this.#baud;
  }

  /** Records from now on to `recorder`, or stops recording with null. Recording does not depend on subscribers. */
  record(recorder: PortRecorder | null): void {
    this.#recorder = recorder;
  }

  /** The end of the session log, or null while nothing records. */
  cursor(): LogCursor | null {
    return this.#recorder?.cursor() ?? null;
  }

  /** Writes a marker to the session log, when one is recorded. */
  mark(kind: LogMarkerKind, detail: string | null = null): void {
    this.#recorder?.mark(kind, detail);
  }

  /**
   * Delivers the board's bytes as they arrive, without the transport's wait between reads, until the returned
   * function is called; across reopens too. A capture window uses it, since its timestamps and its baud switch on a
   * pattern depend on when bytes are read.
   */
  lowLatency(): () => void {
    this.#lowLatency++;
    this.#transport?.setReadCoalescing?.(false);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#lowLatency--;
      if (this.#lowLatency === 0) this.#transport?.setReadCoalescing?.(true);
    };
  }

  /** Calls `listener` with every chunk of bytes from the board until the returned function is called. */
  subscribe(listener: (chunk: Uint8Array) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Sends bytes to the board. Returns false, and the bytes are dropped rather than buffered (plan Key Decision),
   * when the port is not open: during a driver operation, while the device is gone, or after `close`.
   */
  write(data: Uint8Array, onDispatch?: (bytes: Uint8Array) => void): boolean {
    const transport = this.#transport;
    if (transport === null || this.#yielded || this.#closed) return false;
    if (this.#pendingBytes + data.length > MAX_PENDING_WRITE_BYTES) throw new SerialQueueFull();
    const { signal } = this.#writes;
    const bytes = new Uint8Array(data);
    this.#enqueue(`write to ${transport.path}`, async () => {
      try {
        for (let offset = 0; offset < bytes.length && !signal.aborted; offset += WRITE_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, offset + WRITE_CHUNK_BYTES);
          onDispatch?.(chunk);
          this.#recorder?.write("tx", chunk);
          await transport.write(chunk, signal);
        }
      } finally {
        this.#pendingBytes -= bytes.length;
      }
    });
    this.#pendingBytes += bytes.length;
    return true;
  }

  /**
   * Changes the baud rate and keeps it for reopening. Dropped (false) after `close`; during a driver operation and
   * while the device is gone, it applies when the port reopens, which opens at the saved rate. The rate the port
   * already has is accepted (true) without touching the transport: a rate change flushes the tty, and pySerial's
   * RFC2217 client sends the rate again with every timeout change, which esptool makes while it reads the chip's
   * answers. A reopen opens at the saved rate, so the transport never needs it again. A rate the transport refused
   * is not one the port has, so it is applied again. The `baud` marker is recorded only when the rate differs from
   * the one the log last showed (the rate the port opened at, or the last marker).
   */
  setBaud(baud: number): boolean {
    if (this.#closed) return false;
    if (baud === this.#baud && !this.#baudFailed) return true;
    this.#baudFailed = false;
    // A driver operation is about to close the transport, or has: the reopen applies the rate.
    const transport = this.#yielded ? null : this.#transport;
    if (transport !== null) {
      this.#enqueue(`baud ${baud} on ${transport.path}`, async () => {
        const current = () => this.#baud === baud && transport === this.#transport;
        try {
          await transport.setBaud(baud);
        } catch (error) {
          if (current()) this.#baudFailed = true;
          throw error;
        }
        if (current()) this.#baudFailed = false;
        this.#markBaud(baud);
      });
    } else this.#markBaud(baud);
    this.#onSettings?.({ baud });
    this.#baud = baud;
    return true;
  }

  /**
   * Sets DTR and RTS, both always (plan KTD9), and keeps them for reopening. Dropped (false) during a driver
   * operation and after `close`; while the device is gone, they apply when the device returns.
   */
  setLines(lines: LineState, physical = true): boolean {
    const state = { ...lines };
    if (this.#yielded || this.#closed) return false;
    const transport = this.#transport;
    if (physical && transport && this.#device.interfaceType !== "usb-serial-jtag")
      this.#enqueue(`lines on ${transport.path}`, () => transport.setLines(state));
    return this.rememberLines(state);
  }

  /** Remember the requested levels while the tunnel reset owns the tty, for the subsequent reopen. */
  rememberLines(lines: LineState): boolean {
    if (this.#closed) return false;
    this.#onSettings?.(lines);
    this.#lines = { ...lines };
    return true;
  }

  /**
   * Clears the receive buffer (1), the transmit buffer (2) or both (3). A transmit purge cancels the writes not yet
   * dispatched. With `tty: false` (the tunnel during a board operation, whose log must keep every byte), while a
   * `pulse` is queued or runs (the ROM prints its banner during the sequence, and the log keeps it), or while a
   * driver operation holds the port or the device is gone, it only does that and succeeds without touching a tty:
   * there the port has no tty to flush, and the board's bytes reach subscribers again only from the reopen on
   * (esptool purges right after the reset sequence that the tunnel turns into a reset). False after `close` and
   * when the flush fails.
   */
  purge(direction: PurgeDirection, tty = true): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    const transport = this.#transport;
    if (!tty || !transport || this.#yielded || this.#pulses > 0) {
      if (direction & 2) this.#cancelWrites();
      return Promise.resolve(true);
    }
    const result = this.#enqueue(
      "purge",
      () => {
        if (this.#closed || transport !== this.#transport) throw new Error("The serial port has closed.");
        return transport.purge(direction);
      },
      direction === 1,
    );
    if (direction & 2) this.#cancelWrites();
    return result;
  }

  /** Resolves when the writes and control changes made so far are handed to the transport. */
  settled(): Promise<void> {
    return Promise.all([this.#chain, this.#receivePurges]).then(() => {});
  }

  /**
   * A serial device appeared. When it is the interface this port follows (same USB path and interface number),
   * the port takes it, under its new tty if that changed, records an `interface_changed` marker, and reopens unless
   * a driver operation holds the port. Returns whether the port took it.
   */
  async deviceAdded(device: PortDevice, previous?: PortDevice): Promise<boolean> {
    if (this.#closed || this.#present || device.usbPath !== this.#device.usbPath) return false;
    // Only the registry can identify a different USB interface number as the successor of this port.
    if (!sameInterface(previous ?? device, this.#device)) return false;
    this.#device = device;
    this.#present = true;
    this.#recorder?.mark("interface_changed", describe(device));
    await this.settled();
    if (this.#present && !this.#yielded && !this.#closed) await this.#openTransport();
    return true;
  }

  /** A serial device went away. When it is this port's, the transport is lost until the device is added again. */
  deviceRemoved(device: PortDevice): void {
    if (this.#closed || !sameInterface(device, this.#device) || !this.#present) return;
    this.#lost();
  }

  /**
   * Lends the port to a driver operation (esptool opens the tty itself): waits for pending writes, closes the
   * transport, runs `run` with the tty, and reopens. Agent writes and line changes are dropped meanwhile; a baud
   * rate set meanwhile is kept, and the reopen opens at it. When the device re-enumerates during the operation, the
   * port reopens under the new tty, or waits for it. The cursor
   * is taken after the operation and before the reopen, so a read from it starts with `marker`, when given, and
   * then exactly what the board sent after the operation.
   */
  async yieldTo<T>(
    run: (tty: string) => Promise<T>,
    marker?: { kind: LogMarkerKind; detail?: string },
  ): Promise<Yielded<T>> {
    if (this.#closed) throw new Error(`the port of ${this.boardId} is closed`);
    if (this.#yielded) throw new Error(`the port of ${this.boardId} is held by another operation`);
    this.#yielded = true;
    try {
      await this.settled();
      await this.#closeTransport();
      const value = await run(this.#device.tty);
      return { value, cursor: this.#afterOperation(marker) };
    } catch (error) {
      if (marker) {
        const reason = error instanceof Error ? error.message : String(error);
        this.#recorder?.mark(marker.kind, `${marker.detail ? `${marker.detail}; ` : ""}failed: ${reason}`);
      }
      throw error;
    } finally {
      this.#yielded = false;
      if (!this.#closed && this.#present) await this.#reopen();
    }
  }

  /**
   * Resets the board with the modem lines while the port stays open and recording (plan U13), so the log holds the
   * board's first bytes after the reset: waits for pending writes, records a `reset` marker with `detail`, then sets
   * each step's lines on the transport and waits its `ms`. On USB-Serial/JTAG it first waits for a quiet port, so what
   * the old firmware printed before the reset lands before the marker (see BACKLOG_WINDOW_MS).
   * Writes and control changes queued after the call wait until the sequence ends, and a purge meanwhile leaves the tty
   * alone (see `purge`). The lines reach the device on every interface type, USB-Serial/JTAG included, because the
   * sequence is the driver's, not an agent's line change; the port keeps the last step's lines, as it would after
   * `setLines`, except on USB-Serial/JTAG, where lines reach nothing after the sequence and a `usb-cdc` device that
   * takes its place must get none (its lines belong to the firmware). Rejects when the port is not open, and when the
   * transport fails or goes away during the sequence, except on USB-Serial/JTAG once the first step is set: that step
   * restarts the chip, and firmware with its own USB stack can take the USB device off the bus before the sequence
   * ends, so the reset is done and the port follows the device that takes its place. A later step that fails there
   * waits up to LEAVE_WAIT_MS for the transport to report the device gone before it counts as a failure. A device still
   * there then, whose firmware took the USB port without the host seeing a disconnect, is reset from the host
   * (`usbReset`), which makes it leave: the reset is done too. When the device refuses the lines before the chip
   * restarted (the backlog's release, the first step) and is reset, the call rejects with UsbDeviceReset. Calls
   * `begin`, when given, right before the marker. Resolves with the log position at the `reset` marker, null while
   * nothing records.
   */
  async pulse(
    steps: readonly (LineState & { ms: number })[],
    wait: (ms: number) => Promise<void>,
    detail: string,
    begin?: () => void,
  ): Promise<LogCursor | null> {
    const transport = this.#transport;
    if (transport === null || this.#yielded || this.#closed) throw new Error(`the port of ${this.boardId} is not open`);
    const device = this.#device;
    const mayLeave = device.interfaceType === "usb-serial-jtag";
    /** Whether the port loses the transport within LEAVE_WAIT_MS. */
    const leaves = async () => {
      for (let waited = 0; transport === this.#transport && waited < LEAVE_WAIT_MS; waited += LEAVE_POLL_MS) {
        await wait(LEAVE_POLL_MS);
      }
      return transport !== this.#transport;
    };
    /** Whether the device under the transport had stopped answering, was reset from the host and left. */
    const resetUsb = async () =>
      mayLeave && transport === this.#transport && (await this.#usbReset?.(device)) === true && (await leaves());
    this.#pulses++;
    const run = this.settled().then(async () => {
      try {
        // The device may have gone while earlier work ran: the sequence then has no port to reach.
        if (transport !== this.#transport) throw new Error(`the port of ${this.boardId} closed during the reset`);
        if (mayLeave) {
          if (this.#mayHoldBacklog()) {
            try {
              await transport.setLines({ dtr: false, rts: false });
            } catch (error) {
              throw (await resetUsb()) ? new UsbDeviceReset(error) : error;
            }
          }
          await this.#quiet(wait);
          // Nor may the log show a reset that never began, when the device left during that wait.
          if (transport !== this.#transport) throw new Error(`the port of ${this.boardId} closed during the reset`);
        }
        const at = this.cursor();
        begin?.();
        this.#recorder?.mark("reset", detail);
        this.#pulsing = true;
        let set = 0;
        // The device left after the chip restarted: what is left of the sequence has nothing to reach.
        const left = () => mayLeave && set > 0 && transport !== this.#transport;
        for (const step of steps) {
          if (left()) return at;
          if (transport !== this.#transport) throw new Error(`the port of ${this.boardId} closed during the reset`);
          try {
            await transport.setLines({ dtr: step.dtr, rts: step.rts });
          } catch (error) {
            if (set === 0) throw (await resetUsb()) ? new UsbDeviceReset(error) : error;
            if (mayLeave && ((await leaves()) || (await resetUsb()) || left())) return at;
            throw error;
          }
          set++;
          if (step.ms > 0) await wait(step.ms);
        }
        return at;
      } finally {
        this.#pulsing = false;
        this.#pulses--;
        const last = steps.at(-1);
        if (last !== undefined && !mayLeave) this.rememberLines({ dtr: last.dtr, rts: last.rts });
      }
    });
    // Writes and control changes made during the sequence wait for it, so none reaches a chip held in reset.
    this.#chain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** Whether a USB-Serial/JTAG chip may still hold old output: see BACKLOG_WINDOW_MS. */
  #mayHoldBacklog(): boolean {
    return this.#receivedAt < this.#openedAt || this.#now() - this.#openedAt < BACKLOG_WINDOW_MS;
  }

  /**
   * Waits until the port has received nothing for BACKLOG_QUIET_MS from now on, at most BACKLOG_MAX_MS, so that the
   * output of a USB-Serial/JTAG chip from before the reset reaches the log before the reset's marker.
   */
  async #quiet(wait: (ms: number) => Promise<void>): Promise<void> {
    // Quiet counts from here, not from the last byte: a line in transit has not reached the port yet.
    const from = this.#now();
    // What is left of BACKLOG_MAX_MS shrinks by every wait, so the loop ends even on a clock that stands still.
    let left = BACKLOG_MAX_MS;
    while (left > 0) {
      const quiet = Math.max(from, this.#receivedAt) + BACKLOG_QUIET_MS - this.#now();
      if (quiet <= 0) return;
      const ms = Math.min(quiet, left);
      await wait(ms);
      left -= ms;
    }
  }

  /** Closes the transport for good. The recorder is the caller's to close. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancelWrites();
    this.#listeners.clear();
    await this.settled();
    await this.#closeTransport();
    this.#recorder = null;
  }

  /**
   * Records a `baud` marker when `baud` is not the rate the log last showed (the rate the port opened at, or the
   * last marker); an unchanged rate records nothing.
   */
  #markBaud(baud: number) {
    if (baud === this.#loggedBaud) return;
    this.#loggedBaud = baud;
    this.#recorder?.mark("baud", String(baud));
  }

  #afterOperation(marker: { kind: LogMarkerKind; detail?: string } | undefined): LogCursor | null {
    const cursor = this.cursor();
    if (marker !== undefined) this.#recorder?.mark(marker.kind, marker.detail ?? null);
    return cursor;
  }

  #cancelWrites() {
    this.#writes.abort();
    this.#writes = new AbortController();
  }

  #enqueue(what: string, run: () => Promise<void>, receiveOnly = false): Promise<boolean> {
    if (this.#pendingOperations >= MAX_PENDING_OPERATIONS) throw new SerialQueueFull();
    this.#pendingOperations++;
    const result = (receiveOnly ? this.#receivePurges : this.#chain)
      .then(run)
      .then(() => true)
      .catch((error: unknown) => {
        this.#logger?.warn(
          `serial ${this.boardId}: ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      });
    const done = result.then(() => {
      this.#pendingOperations--;
    });
    if (receiveOnly) this.#receivePurges = done;
    else this.#chain = done;
    return result;
  }

  /**
   * Reopens after a driver operation, trying REOPEN_ATTEMPTS times REOPEN_DELAY_MS apart; only the last failure
   * counts the device as gone. Stops early when the port closed, the device went away (`deviceRemoved`) or came
   * back and was opened (`deviceAdded`), or another operation took the port meanwhile.
   */
  async #reopen(): Promise<void> {
    for (let attempt = 1; attempt < REOPEN_ATTEMPTS; attempt++) {
      if (await this.#openTransport(false)) return;
      await this.#wait(REOPEN_DELAY_MS);
      if (this.#closed || this.#yielded || !this.#present || this.#transport !== null) return;
    }
    await this.#openTransport();
  }

  /**
   * Opens the transport of the current device; true when the port has one afterwards. A failure is logged, marked
   * and makes the port `gone` when `final`; otherwise it only returns false, for `#reopen` to try again. A final
   * failure with an I/O error on USB-Serial/JTAG has the device reset from the host, once until an open works.
   */
  async #openTransport(final = true): Promise<boolean> {
    if (this.#transport !== null) return true;
    const device = this.#device;
    let transport: SerialTransport;
    try {
      transport = await this.#open(
        { path: device.tty, baud: this.#baud },
        {
          reset: (kind) => {
            if (!this.#pulsing) this.mark("reset", kind);
          },
          data: (chunk) => this.#received(transport, chunk),
          closed: (error) => this.#transportClosed(transport, error),
        },
      );
    } catch (error) {
      if (!final) return false;
      const why = error instanceof Error ? error.message : String(error);
      this.#logger?.warn(`serial ${this.boardId}: cannot open ${device.tty}: ${why}`);
      this.#recorder?.mark("interface_changed", `${device.tty} cannot be opened: ${why}`);
      this.#present = false;
      // cdc_acm answers EIO when the device does not take the lines the open sets.
      if (device.interfaceType === "usb-serial-jtag" && !this.#resetToOpen && /Input\/output error/.test(why)) {
        this.#resetToOpen = true;
        await this.#usbReset?.(device);
      }
      return false;
    }
    if (this.#closed || this.#yielded || device !== this.#device || !this.#present) {
      // Closed, lent or gone while it opened: this transport is not wanted any more.
      this.#closing = transport;
      await transport.close().catch(() => {});
      return false;
    }
    this.#transport = transport;
    this.#openedAt = this.#now();
    this.#resetToOpen = false;
    // Opened at `#baud`, so the tty runs at it now.
    this.#baudFailed = false;
    if (this.#lowLatency > 0) transport.setReadCoalescing?.(false);
    this.#markBaud(this.#baud);
    const lines = this.#lines ?? this.#openLines?.(device) ?? null;
    if (lines !== null && device.interfaceType !== "usb-serial-jtag")
      this.#enqueue(`lines on ${transport.path}`, () => transport.setLines({ ...lines }));
    return true;
  }

  async #closeTransport(): Promise<void> {
    const transport = this.#transport;
    if (transport === null) return;
    this.#transport = null;
    this.#closing = transport;
    this.#draining = transport;
    try {
      await transport.close();
    } catch (error) {
      this.#logger?.warn(
        `serial ${this.boardId}: closing ${transport.path} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.#draining = null;
    }
  }

  #received(transport: SerialTransport, chunk: Uint8Array): void {
    // A transport closed for an operation or `close` still delivers what it drains before its descriptor closes.
    if (transport !== this.#transport && transport !== this.#draining) return;
    this.#receivedAt = this.#now();
    try {
      this.#recorder?.write("rx", chunk);
    } catch (error) {
      this.#logger?.error(`serial ${this.boardId}: recording received bytes failed:`, error);
    }
    for (const listener of this.#listeners) {
      try {
        listener(chunk);
      } catch (error) {
        this.#logger?.error(`serial ${this.boardId}: a subscriber failed:`, error);
      }
    }
  }

  #transportClosed(transport: SerialTransport, error: Error | null): void {
    if (transport === this.#closing) {
      this.#closing = null;
      return;
    }
    if (transport !== this.#transport) return;
    if (error !== null) this.#logger?.warn(`serial ${this.boardId}: ${transport.path} lost: ${error.message}`);
    this.#lost();
  }

  /** The device is gone: drop the transport, record it, and wait for `deviceAdded`. */
  #lost(): void {
    this.#present = false;
    this.#cancelWrites();
    const transport = this.#transport;
    this.#transport = null;
    this.#recorder?.mark("interface_changed", `${this.#device.tty} disconnected`);
    if (transport !== null) {
      this.#closing = transport;
      const closing = transport.close().catch(() => {});
      this.#chain = Promise.all([this.#chain, closing]).then(() => {});
    }
  }
}
