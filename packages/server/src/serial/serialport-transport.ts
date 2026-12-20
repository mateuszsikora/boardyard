// The transport for real ttys (plan U8, KTD9, KTD16), on `@serialport/bindings-cpp`, the native layer of
// `serialport`, without its stream wrapper. Ports are opened with `hupcl: false`, so closing and reopening one
// (esptool handover, re-enumeration, restart) never drops DTR and RTS and resets a board. The main thread opens,
// writes, purges and configures each port; the tty reader thread (read-worker.ts) reads them all, so a busy main
// thread never leaves a tty unread. Documented in docs/features/serial-logs-technical.md.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { write } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { autoDetect } from "@serialport/bindings-cpp";
import { type LineHelper, startLineHelper } from "./line-helper.ts";
import type { ReaderEvent, ReaderRequest } from "./read-worker.ts";
import type {
  LineState,
  PurgeDirection,
  SerialTransport,
  TransportHandlers,
  TransportOpenOptions,
} from "./transport.ts";

/**
 * How long the reader waits after a read that returned bytes, so the next read takes what arrived meanwhile.
 * USB-UART bridges hand over one USB packet per read (32 bytes on a CH340), which at 921600 baud is ~2900 reads/s
 * per port; at 5 ms a read takes ~460 bytes. See docs/decisions/server.md.
 */
export const READ_COALESCE_MS = 5;

const writeOnce = promisify(write);

type BindingPort = Awaited<ReturnType<ReturnType<typeof autoDetect>["open"]>>;

type ReaderPort = {
  data(chunk: Uint8Array): void;
  lost(error: Error): void;
};

/**
 * The main thread's side of the tty reader thread: one worker for every port of the process, started with the
 * first port. Bytes and losses come back as messages, which wait in memory while the main thread is busy.
 */
class TtyReader {
  #worker: Worker | null = null;
  #ports = new Map<number, ReaderPort>();
  #waiting = new Map<number, () => void>();
  #nextId = 1;
  #nextToken = 1;

  start(fd: number, coalesceMs: number, port: ReaderPort): number {
    const id = this.#nextId++;
    this.#ports.set(id, port);
    this.#send({ type: "start", id, fd, coalesceMs });
    return id;
  }

  coalesce(id: number, enabled: boolean): void {
    this.#send({ type: "coalesce", id, enabled });
  }

  /** Stops reading the port, after reading what its tty holds when `drain` is set; resolves once it stopped. */
  hold(id: number, drain: boolean): Promise<void> {
    return this.#ask((token) => ({ type: "hold", id, token, drain }));
  }

  /** Ends the hold that `hold(id, drain)` started. */
  resume(id: number, drain: boolean): void {
    this.#send({ type: "resume", id, drain });
  }

  /** Reads what the tty holds and forgets the port; resolves once nothing reads its descriptor any more. */
  async stop(id: number): Promise<void> {
    if (!this.#ports.has(id)) return;
    await this.#ask((token) => ({ type: "stop", id, token }));
    this.#ports.delete(id);
    this.#updateRef();
  }

  #ask(request: (token: number) => ReaderRequest): Promise<void> {
    const token = this.#nextToken++;
    return new Promise<void>((resolve) => {
      this.#waiting.set(token, resolve);
      if (!this.#send(request(token))) {
        this.#waiting.delete(token);
        resolve();
      }
    });
  }

  /** Posts the request; false, without starting a thread, when the port is gone and no thread runs. */
  #send(request: ReaderRequest): boolean {
    if (this.#worker === null && !this.#ports.has(request.id)) return false;
    const worker = this.#worker ?? this.#spawn();
    worker.postMessage(request);
    this.#updateRef();
    return true;
  }

  /** The thread keeps the process alive only while it reads a port, so the server can exit once none is open. */
  #updateRef(): void {
    if (this.#ports.size > 0) this.#worker?.ref();
    else this.#worker?.unref();
  }

  #spawn(): Worker {
    const worker = new Worker(new URL("./read-worker.ts", import.meta.url), { name: "boardyard tty reader" });
    worker.on("message", (event: ReaderEvent) => this.#receive(event));
    // A failed reader takes every port's reading with it: each port is lost, and the next open starts a new one.
    const fail = (error: Error) => {
      if (this.#worker !== worker) return;
      this.#worker = null;
      const ports = [...this.#ports.values()];
      this.#ports.clear();
      for (const resolve of this.#waiting.values()) resolve();
      this.#waiting.clear();
      for (const port of ports) port.lost(error);
    };
    worker.on("error", fail);
    worker.on("exit", (code) => fail(new Error(`The tty reader thread exited with code ${code}.`)));
    this.#worker = worker;
    return worker;
  }

  #receive(event: ReaderEvent): void {
    switch (event.type) {
      case "data":
        this.#ports.get(event.id)?.data(new Uint8Array(event.chunk));
        break;
      case "lost": {
        const port = this.#ports.get(event.id);
        this.#ports.delete(event.id);
        this.#updateRef();
        const error: NodeJS.ErrnoException = new Error(event.message);
        if (event.code !== undefined) error.code = event.code;
        port?.lost(error);
        break;
      }
      case "held":
      case "stopped":
        this.#waiting.get(event.token)?.();
        this.#waiting.delete(event.token);
        break;
    }
  }
}

const reader = new TtyReader();

/** What tests change in a transport: the read wait, and the line setting of the bindings and of the helper. */
export type SerialportTuning = {
  /** The wait after a read that returned bytes; default READ_COALESCE_MS. */
  coalesceMs?: number;
  /** Stands in for the bindings' `set` of DTR and RTS. */
  bindingSet?: (lines: LineState) => Promise<void>;
  /** The interpreter of the DTR/RTS helper (line-helper.ts); default `python3`. */
  python?: string;
};

/**
 * Opens `options.path` at `options.baud`, 8N1, no flow control, no hang-up on close, and starts reading it.
 * `tuning` is for tests (SerialportTuning).
 */
export async function openSerialportTransport(
  options: TransportOpenOptions,
  handlers: TransportHandlers,
  tuning: SerialportTuning = {},
): Promise<SerialTransport> {
  const port = await autoDetect().open({ path: options.path, baudRate: options.baud, hupcl: false });
  return new SerialportTransport(options.path, port, handlers, tuning);
}

/**
 * The bindings' `set` failed with EOPNOTSUPP: it clears the break (TIOCCBRK) before it sets the lines, and the tty's
 * driver offers no break (`cdc_acm` on a CH9102), so the lines were not changed.
 */
function refusesBreak(error: unknown): error is Error {
  return error instanceof Error && error.message.includes("Operation not supported");
}

class SerialportTransport implements SerialTransport {
  readonly path: string;
  readonly #port: BindingPort;
  readonly #handlers: TransportHandlers;
  readonly #reader: number;
  #closed = false;
  #descriptorReady: Promise<void> = Promise.resolve();
  #closing: Promise<void> | undefined;
  /** The last rate change, so changes run one after another. */
  #changing: Promise<void> = Promise.resolve();
  readonly #bindingSet: (lines: LineState) => Promise<void>;
  readonly #python: string | undefined;
  /** The last change of the lines, so changes run one after another. */
  #linesChanging: Promise<void> = Promise.resolve();
  /** The bindings' refusal of the lines (`refusesBreak`); from then on the lines go through the DTR/RTS helper. */
  #breakRefusal: Error | null = null;
  /** The DTR/RTS helper, started at the first refusal and again when it exited while the port stayed open. */
  #lineHelper: Promise<LineHelper> | null = null;
  /** The loss of the tty, while `#lost` ends the helper; a helper start that fails meanwhile reports it. */
  #loss: Error | null = null;

  constructor(path: string, port: BindingPort, handlers: TransportHandlers, tuning: SerialportTuning) {
    this.path = path;
    this.#port = port;
    this.#handlers = handlers;
    this.#bindingSet = tuning.bindingSet ?? ((lines) => port.set({ dtr: lines.dtr, rts: lines.rts }));
    this.#python = tuning.python;
    const fd = port.fd;
    if (typeof fd !== "number") throw new Error(`${path} opened without a descriptor.`);
    this.#reader = reader.start(fd, tuning.coalesceMs ?? READ_COALESCE_MS, {
      data: (chunk) => {
        if (!this.#closed) this.#handlers.data(chunk);
      },
      lost: (error) => void this.#lost(error),
    });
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
      // The helper shares the descriptor, and starting it can make the descriptor blocking until the helper sets
      // it back: the reader thread must not read it meanwhile, or it would wait in read() for the board's next byte.
      await reader.hold(this.#reader, false);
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
      } finally {
        reader.resume(this.#reader, false);
      }
    });
  }

  /**
   * Changes the rate. The bindings discard both directions of the tty when they change it (`tcflush(TCIOFLUSH)`),
   * so the reader first reads what the tty holds and hands it to `data`, and reads nothing more until the change is
   * done: bytes the board sent before the change are not lost. Rejects once `close()` was called.
   */
  setBaud(baud: number): Promise<void> {
    const change = this.#changing.then(async () => {
      if (this.#closing !== undefined) throw new Error("The tty is closed.");
      await reader.hold(this.#reader, true);
      try {
        // Closing reads the tty itself, and a flush now would discard what it has not read yet.
        if (this.#closing !== undefined) throw new Error("The tty is closed.");
        await this.#withDescriptor(() => this.#port.update({ baudRate: baud }));
      } finally {
        reader.resume(this.#reader, true);
      }
    });
    this.#changing = change.catch(() => {});
    return change;
  }

  /**
   * Sets both lines through the bindings, or, once they refused because the tty offers no break, through the DTR/RTS
   * helper, which this port then keeps until it closes. Changes run one after another, in the order they were asked.
   */
  setLines(lines: LineState): Promise<void> {
    const change = this.#linesChanging.then(() => this.#setLines(lines));
    this.#linesChanging = change.catch(() => {});
    return change;
  }

  async #setLines(lines: LineState): Promise<void> {
    if (this.#breakRefusal === null) {
      try {
        await this.#bindingSet(lines);
        return;
      } catch (error) {
        if (!refusesBreak(error)) throw error;
        this.#breakRefusal ??= error;
      }
    }
    const helper = await this.#runningLineHelper();
    try {
      await helper.set(lines);
    } catch (error) {
      // A helper that died with the change in flight: the change goes to the next one.
      if (helper.running) throw error;
      await (await this.#runningLineHelper()).set(lines);
    }
  }

  /** The helper that sets the lines: started the first time, and again when the last one exited (killed, crashed). */
  async #runningLineHelper(): Promise<LineHelper> {
    // Never a helper after a loss: it would keep a copy of the descriptor, and the tty's lock, with nothing to end it.
    if (this.#closed || this.#closing !== undefined || this.#loss !== null) throw new Error("The tty is closed.");
    if (this.#lineHelper !== null) {
      // Changes run one at a time (`setLines`), so no other change replaces the helper while this one waits for it.
      const helper = await this.#lineHelper;
      if (helper.running) return helper;
    }
    this.#lineHelper = this.#startLineHelper();
    return this.#lineHelper;
  }

  /** Starts the helper with the reader held, since the spawn can leave the descriptor blocking until it is up. */
  #startLineHelper(): Promise<LineHelper> {
    return this.#withDescriptor(async (fd) => {
      await reader.hold(this.#reader, false);
      try {
        return await startLineHelper(fd, { python: this.#python });
      } catch (error) {
        this.#lineHelper = null;
        // The descriptor may still be blocking: stop reading and close it while the reader still holds it, as the
        // purge does. Not through close(), which may be running already and waiting for this start.
        await reader.stop(this.#reader);
        if (this.#port.isOpen) await this.#port.close().catch(() => {});
        this.#closing ??= Promise.resolve();
        this.#finish(this.#loss);
        throw new Error(
          `DTR and RTS cannot be set on ${this.path}: its driver refuses the break ioctl the serial bindings send ` +
            `first (${this.#breakRefusal?.message}), and the helper that sets the lines without it failed: ` +
            (error as Error).message,
        );
      } finally {
        reader.resume(this.#reader, false);
      }
    });
  }

  /** Ends the DTR/RTS helper, which holds a copy of the descriptor, so closing the port really closes the tty. */
  async #stopLineHelper(): Promise<void> {
    const helper = await this.#lineHelper?.catch(() => null);
    await helper?.close();
  }

  setReadCoalescing(enabled: boolean): void {
    reader.coalesce(this.#reader, enabled);
  }

  close(): Promise<void> {
    if (this.#closing === undefined) {
      // The kernel drops what the tty holds when the descriptor closes: the reader reads it first, and closing waits
      // until nothing reads the descriptor any more.
      this.#closing = this.#stopLineHelper()
        .then(() => reader.stop(this.#reader))
        .then(() => (this.#port.isOpen ? this.#port.close() : undefined))
        .then(() => this.#finish(null));
    }
    return this.#closing;
  }

  async #lost(error: Error): Promise<void> {
    // A tty that fails while closing is the close's to report, also when close() starts while the helper ends.
    if (this.#closing !== undefined) return;
    this.#loss = error;
    await this.#stopLineHelper();
    if (this.#closing !== undefined) return;
    if (this.#port.isOpen) await this.#port.close().catch(() => {});
    this.#finish(error);
  }

  #finish(error: Error | null): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#handlers.closed(error);
  }
}
