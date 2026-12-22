// Simulated ESP boards (plan U36). See docs/features/sim-boards-technical.md.

/** The most output that waits for the line; past it the oldest is lost, as in a full receive buffer. */
export const PACER_LIMIT_BYTES = 1024 * 1024;
/** How much line time one chunk takes. */
const SLICE_MS = 10;
/** How much line time a late timer catches up on, so a busy event loop does not slow the line down. */
const CATCH_UP_MS = 50;

/**
 * Hands a simulated UART's output on no faster than a real line at `baud()` carries it (10 bits a byte). esp32sim
 * does not time its UART: the ROM of an ESP32-S3 with an erased flash repeats `invalid header: 0xffffffff` at about
 * 700 KB/s, against 11.5 KB/s at 115200 baud, and pySerial's `reset_input_buffer`, which loops until its queue is
 * empty, may then never return.
 */
export class UartPacer {
  readonly #baud: () => number;
  readonly #send: (bytes: Uint8Array) => void;
  readonly #queue: Uint8Array[] = [];
  #queued = 0;
  /** When the line has carried what was sent so far, on `performance.now()`. */
  #freeAt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(baud: () => number, send: (bytes: Uint8Array) => void) {
    this.#baud = baud;
    this.#send = send;
  }

  push(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.#queue.push(bytes);
    this.#queued += bytes.length;
    while (this.#queued > PACER_LIMIT_BYTES) this.#take(this.#queued - PACER_LIMIT_BYTES);
    if (this.#timer !== undefined) return;
    // The line was idle: there is nothing to catch up on.
    this.#freeAt = Math.max(this.#freeAt, performance.now());
    this.#pump();
  }

  /** Drops the output that has not been sent yet. */
  clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#queue.length = 0;
    this.#queued = 0;
  }

  /** Removes up to `limit` bytes from the front of the queue, at most one pushed chunk. */
  #take(limit: number): Uint8Array {
    const head = this.#queue[0] ?? new Uint8Array();
    const part = head.subarray(0, limit);
    if (part.length === head.length) this.#queue.shift();
    else this.#queue[0] = head.subarray(part.length);
    this.#queued -= part.length;
    return part;
  }

  #pump(): void {
    this.#timer = undefined;
    const bytesPerMs = this.#baud() / 10_000;
    const now = performance.now();
    this.#freeAt = Math.max(this.#freeAt, now - CATCH_UP_MS);
    while (this.#queued > 0 && this.#freeAt <= now) {
      const part = this.#take(Math.max(1, Math.floor(bytesPerMs * SLICE_MS)));
      this.#freeAt += part.length / bytesPerMs;
      this.#send(part);
    }
    if (this.#queued > 0) this.#timer = setTimeout(() => this.#pump(), Math.ceil(this.#freeAt - now));
  }
}
