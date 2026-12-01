// The transport for real ttys (plan U8, KTD9, KTD16), on `@serialport/bindings-cpp`, the native layer of
// `serialport`, without its stream wrapper. Ports are opened with `hupcl: false`, so closing and reopening one
// (esptool handover, re-enumeration, restart) never drops DTR and RTS and resets a board. Documented in
// docs/features/serial-logs-technical.md.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { read, write } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { autoDetect } from "@serialport/bindings-cpp";
import type {
  LineState,
  PurgeDirection,
  SerialTransport,
  TransportHandlers,
  TransportOpenOptions,
} from "./transport.ts";

/** Bytes asked for per read; a read returns what has arrived, at least one byte. */
export const READ_BUFFER_BYTES = 64 * 1024;
/**
 * How long the read loop waits after a read that returned bytes, so the next read takes what arrived meanwhile.
 * USB-UART bridges hand over one USB packet per read (32 bytes on a CH340), which at 921600 baud is ~2900 reads/s
 * per port; at 5 ms a read takes ~460 bytes. See docs/decisions/server.md.
 */
export const READ_COALESCE_MS = 5;
/** Reads at most this many times when closing, so a board that never stops sending cannot hold the close up. */
const DRAIN_READS = 16;

const writeOnce = promisify(write);
const readOnce = promisify(read);

type BindingPort = Awaited<ReturnType<ReturnType<typeof autoDetect>["open"]>>;

/**
 * Opens `options.path` at `options.baud`, 8N1, no flow control, no hang-up on close, and starts reading.
 * `tuning.coalesceMs` (default READ_COALESCE_MS) is the wait after a read that returned bytes; tests lengthen it.
 */
export async function openSerialportTransport(
  options: TransportOpenOptions,
  handlers: TransportHandlers,
  tuning: { coalesceMs?: number } = {},
): Promise<SerialTransport> {
  const port = await autoDetect().open({ path: options.path, baudRate: options.baud, hupcl: false });
  return new SerialportTransport(options.path, port, handlers, tuning.coalesceMs ?? READ_COALESCE_MS);
}

class SerialportTransport implements SerialTransport {
  readonly path: string;
  readonly #port: BindingPort;
  readonly #handlers: TransportHandlers;
  #closed = false;
  #descriptorReady: Promise<void> = Promise.resolve();
  #closing: Promise<void> | undefined;
  readonly #coalesceMs: number;
  #coalescing = true;
  /** Set while the read loop waits between reads, when no read is pending; aborting it ends the wait. */
  #wait: AbortController | null = null;
  /** True while a read of the loop is pending; between reads, the bytes that arrive wait in the kernel. */
  #reading = false;
  /** Set while a rate change runs; the read loop starts no read until it settles. */
  #paused: Promise<void> | null = null;

  constructor(path: string, port: BindingPort, handlers: TransportHandlers, coalesceMs: number) {
    this.path = path;
    this.#port = port;
    this.#handlers = handlers;
    this.#coalesceMs = coalesceMs;
    void this.#readLoop();
  }

  async write(data: Uint8Array, signal?: AbortSignal): Promise<void> {
    // The POSIX binding opens the descriptor with O_NONBLOCK. Its write() retries
    // partial writes internally, so it cannot discard the unsent tail on PURGE.
    let offset = 0;
    while (offset < data.length && !signal?.aborted) {
      try {
        const written = await this.#withDescriptor(async (fd) => {
          if (signal?.aborted) return 0;
          const { bytesWritten } = await writeOnce(fd, data, offset, data.length - offset, null);
          return bytesWritten;
        });
        if (written > 0) {
          offset += written;
          continue;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EAGAIN" && code !== "EWOULDBLOCK" && code !== "EINTR") throw error;
      }
      // Only a backpressured tty waits. Check cancellation before the next syscall.
      await delay(5);
    }
  }

  // Spawning with an inherited descriptor can change O_NONBLOCK. Serialize a
  // single nonblocking syscall with a flush, never a whole write or a retry wait.
  #withDescriptor<T>(operation: (fd: number) => Promise<T>): Promise<T> {
    const result = this.#descriptorReady.then(() => {
      const fd = this.#port.fd;
      if (typeof fd !== "number" || !this.#port.isOpen) throw new Error("The tty is closed.");
      return operation(fd);
    });
    this.#descriptorReady = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  purge(direction: PurgeDirection): Promise<void> {
    return this.#withDescriptor(async (fd) => {
      if (direction === 3) return this.#port.flush();
      const selector = direction === 1 ? "TCIFLUSH" : "TCOFLUSH";
      try {
        const child = spawn(
          "python3",
          ["-I", "-S", "-c", `import os, termios; os.set_blocking(3, False); termios.tcflush(3, termios.${selector})`],
          { stdio: ["ignore", "ignore", "ignore", fd] },
        );
        const [status] = await once(child, "close");
        if (status !== 0) throw new Error("Directional tty purge failed.");
      } catch (error) {
        // If the helper never started, the descriptor may still be blocking.
        await this.close();
        throw error;
      }
    });
  }

  /**
   * Changes the rate. The bindings discard both directions of the tty when they change it (`tcflush(TCIOFLUSH)`),
   * so when no read of the loop is pending, what the kernel holds is read first and handed to `data`, and the loop
   * starts no read until the change is done: bytes the board sent before the change are not lost. Rejects once
   * `close()` was called.
   */
  async setBaud(baud: number): Promise<void> {
    const previous = this.#paused;
    let release = () => {};
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#paused = paused;
    try {
      await previous;
      // Closing reads the tty itself, and a flush now would discard what it has not read yet.
      if (this.#closing !== undefined) throw new Error("The tty is closed.");
      if (!this.#reading) await this.#drain();
      // In the descriptor's queue, so the flush comes after any read already queued there.
      await this.#withDescriptor(() => this.#port.update({ baudRate: baud }));
    } finally {
      if (this.#paused === paused) this.#paused = null;
      release();
    }
  }

  setLines(lines: LineState): Promise<void> {
    return this.#port.set({ dtr: lines.dtr, rts: lines.rts });
  }

  setReadCoalescing(enabled: boolean): void {
    this.#coalescing = enabled;
    if (!enabled) this.#wait?.abort();
  }

  close(): Promise<void> {
    if (this.#closing === undefined) {
      // Bytes that arrived while no read was pending (the loop waited, or paused for a rate change) are still in the
      // kernel, which drops them when the descriptor closes: read them first. Setting #closing first keeps the loop
      // from starting another read meanwhile.
      const drained = this.#port.isOpen && !this.#reading ? this.#drain() : Promise.resolve();
      this.#closing = drained.then(() => (this.#port.isOpen ? this.#port.close() : undefined));
    }
    return this.#closing.then(() => this.#finish(null));
  }

  /** Reads what the tty holds now, without waiting for more; only while no read of the loop is pending or starts. */
  async #drain(): Promise<void> {
    const buffer = Buffer.alloc(READ_BUFFER_BYTES);
    for (let i = 0; i < DRAIN_READS; i++) {
      let bytesRead: number;
      try {
        // The descriptor is non-blocking: an empty tty answers EAGAIN, which ends the drain.
        ({ bytesRead } = await this.#withDescriptor((fd) => readOnce(fd, buffer, 0, buffer.length, null)));
      } catch {
        return;
      }
      if (bytesRead <= 0) return;
      this.#handlers.data(new Uint8Array(buffer.subarray(0, bytesRead)));
    }
  }

  async #readLoop(): Promise<void> {
    const buffer = Buffer.alloc(READ_BUFFER_BYTES);
    for (;;) {
      try {
        while (this.#paused !== null) await this.#paused;
        if (this.#closing !== undefined) return;
        this.#reading = true;
        let bytesRead: number;
        try {
          ({ bytesRead } = await this.#port.read(buffer, 0, buffer.length));
        } finally {
          this.#reading = false;
        }
        if (bytesRead > 0) {
          this.#handlers.data(new Uint8Array(buffer.subarray(0, bytesRead)));
          if (this.#coalescing && this.#coalesceMs > 0) {
            const wait = new AbortController();
            this.#wait = wait;
            await delay(this.#coalesceMs, undefined, { signal: wait.signal }).catch(() => {});
            this.#wait = null;
            // close() drains and closes the port itself, and reports the end.
            if (this.#closing !== undefined) return;
          }
        }
      } catch (error) {
        // A read cancelled by close() is the normal end; any other error is a lost device.
        if (this.#closing !== undefined) return;
        if (this.#port.isOpen) await this.#port.close().catch(() => {});
        this.#finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  }

  #finish(error: Error | null): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#handlers.closed(error);
  }
}
