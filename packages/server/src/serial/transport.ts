// The serial transport seam (plan U8, KTD16): what the logical port talks to instead of a tty. Real ttys go
// through `serialport` (serialport-transport.ts); simulated boards will go through the esp32sim transport (plan
// U36); tests use FakeTransports (fake-transport.ts). Documented in docs/features/serial-logs-technical.md.

/** The two modem control lines. Every change passes both, because `serialport` fills a missing one with a default. */
export type LineState = { dtr: boolean; rts: boolean };

export type PurgeDirection = 1 | 2 | 3; // RFC2217 receive, transmit or both

export type TransportOpenOptions = {
  /** What to open: a tty such as `/dev/ttyACM0`. */
  path: string;
  baud: number;
};

export type TransportHandlers = {
  /** A virtual UART applied a reset pulse. */
  reset?(kind: "run" | "bootloader"): void;
  /** Bytes from the board, in order. The transport does not reuse the array after the call. */
  data(chunk: Uint8Array): void;
  /**
   * The transport is closed and delivers nothing more: `null` after `close()`, an error when the device went away
   * or failed. Called once.
   */
  closed(error: Error | null): void;
};

/** An open serial connection to one board interface. */
export interface SerialTransport {
  readonly path: string;
  /** Resolves when the bytes are handed to the device (not when they are sent on the wire). */
  /** On abort, stop submitting bytes and settle so the caller can flush the tty. */
  write(data: Uint8Array, signal?: AbortSignal): Promise<void>;
  purge(direction: PurgeDirection): Promise<void>;
  setBaud(baud: number): Promise<void>;
  setLines(lines: LineState): Promise<void>;
  /**
   * Turns the wait between reads (READ_COALESCE_MS on a real tty) off or back on; off, bytes are delivered as they
   * arrive. A transport that does not batch its reads leaves it out.
   */
  setReadCoalescing?(enabled: boolean): void;
  /** Closes without touching DTR and RTS (no hang-up on close, plan KTD9); `closed(null)` follows. */
  close(): Promise<void>;
}

/** Opens a transport; rejects when the device cannot be opened. */
export type TransportOpener = (options: TransportOpenOptions, handlers: TransportHandlers) => Promise<SerialTransport>;
