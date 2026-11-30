// The transport for real ttys (plan U8, KTD9, KTD16), on `@serialport/bindings-cpp`, the native layer of
// `serialport`, without its stream wrapper. Ports are opened with `hupcl: false`, so closing and reopening one
// (esptool handover, re-enumeration, restart) never drops DTR and RTS and resets a board. Documented in
// docs/features/serial-logs-technical.md.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { write } from "node:fs";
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

const writeOnce = promisify(write);

type BindingPort = Awaited<ReturnType<ReturnType<typeof autoDetect>["open"]>>;

/** Opens `options.path` at `options.baud`, 8N1, no flow control, no hang-up on close, and starts reading. */
export async function openSerialportTransport(
  options: TransportOpenOptions,
  handlers: TransportHandlers,
): Promise<SerialTransport> {
  const port = await autoDetect().open({ path: options.path, baudRate: options.baud, hupcl: false });
  return new SerialportTransport(options.path, port, handlers);
}

class SerialportTransport implements SerialTransport {
  readonly path: string;
  readonly #port: BindingPort;
  readonly #handlers: TransportHandlers;
  #closed = false;
  #descriptorReady: Promise<void> = Promise.resolve();
  #closing: Promise<void> | undefined;

  constructor(path: string, port: BindingPort, handlers: TransportHandlers) {
    this.path = path;
    this.#port = port;
    this.#handlers = handlers;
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

  setBaud(baud: number): Promise<void> {
    return this.#port.update({ baudRate: baud });
  }

  setLines(lines: LineState): Promise<void> {
    return this.#port.set({ dtr: lines.dtr, rts: lines.rts });
  }

  close(): Promise<void> {
    this.#closing ??= this.#port.isOpen ? this.#port.close() : Promise.resolve();
    return this.#closing.then(() => this.#finish(null));
  }

  async #readLoop(): Promise<void> {
    const buffer = Buffer.alloc(READ_BUFFER_BYTES);
    for (;;) {
      try {
        const { bytesRead } = await this.#port.read(buffer, 0, buffer.length);
        if (bytesRead > 0) this.#handlers.data(new Uint8Array(buffer.subarray(0, bytesRead)));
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
