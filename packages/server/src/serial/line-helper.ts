// The DTR/RTS helper of a tty whose driver refuses the break ioctl: a `python3` process that shares the
// transport's descriptor and sets the two lines with TIOCMSET alone. `@serialport/bindings-cpp` clears the break
// (TIOCCBRK) before it sets the lines and gives up when that fails, and Linux's `cdc_acm` refuses a break
// (EOPNOTSUPP) on a device whose descriptors offer none, such as the CH9102. One process per tty serves every later
// change in a few milliseconds, so a reset sequence keeps its timing. Documented in
// docs/features/serial-logs-technical.md.

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { LineState } from "./transport.ts";

/** How long the helper may take to start and answer `ready`. */
export const LINE_HELPER_START_MS = 5000;

// Fd 3 is the transport's descriptor. Spawning can clear its O_NONBLOCK, which the reader thread relies on, so the
// helper sets it again before it says `ready`. Each line on stdin is `<dtr> <rts>` (0 or 1); each answer is `ok` or
// `error <strerror>`.
const SCRIPT = `
import fcntl, os, struct, sys, termios
os.set_blocking(3, False)
print("ready", flush=True)
for line in sys.stdin:
    try:
        dtr, rts = line.split()
        bits = struct.unpack("i", fcntl.ioctl(3, termios.TIOCMGET, bytes(4)))[0]
        bits &= ~(termios.TIOCM_DTR | termios.TIOCM_RTS)
        if dtr == "1":
            bits |= termios.TIOCM_DTR
        if rts == "1":
            bits |= termios.TIOCM_RTS
        fcntl.ioctl(3, termios.TIOCMSET, struct.pack("i", bits))
        print("ok", flush=True)
    except OSError as error:
        print("error", error.strerror, flush=True)
    except ValueError as error:
        print("error", error, flush=True)
`;

export type LineHelperOptions = {
  /** The Python interpreter; default `python3` on `PATH`. Tests give a stand-in that answers the same protocol. */
  python?: string;
};

/** A running helper. `set` calls are answered in order; `close` ends the process and its copy of the descriptor. */
export interface LineHelper {
  /** False once the process exited or failed; every `set` then rejects. */
  readonly running: boolean;
  set(lines: LineState): Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts the helper on `fd` and resolves once it answered `ready` (the descriptor is non-blocking again). Rejects
 * when it cannot start, exits first, or does not answer within LINE_HELPER_START_MS.
 */
export async function startLineHelper(fd: number, options: LineHelperOptions = {}): Promise<LineHelper> {
  const child = spawn(options.python ?? "python3", ["-I", "-S", "-c", SCRIPT], {
    stdio: ["pipe", "pipe", "ignore", fd],
  });
  if (child.stdin === null || child.stdout === null) throw new Error("The DTR/RTS helper has no stdin or stdout.");
  const helper = new PythonLineHelper(child, child.stdin, child.stdout);
  try {
    await helper.ready();
  } catch (error) {
    await helper.close();
    throw error;
  }
  return helper;
}

type Waiter = { resolve(line: string): void; reject(error: Error): void };

class PythonLineHelper implements LineHelper {
  readonly #child: ChildProcess;
  readonly #stdin: Writable;
  readonly #exited: Promise<unknown>;
  readonly #waiting: Waiter[] = [];
  #gone: Error | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(child: ChildProcess, stdin: Writable, stdout: Readable) {
    this.#child = child;
    this.#stdin = stdin;
    this.#exited = once(child, "close").catch(() => {});
    // The helper lives as long as its tty is open; it never keeps the server's process alive by itself.
    child.unref();
    (stdout as Readable & { unref?(): void }).unref?.();
    (stdin as Writable & { unref?(): void }).unref?.();
    stdin.on("error", () => {});
    createInterface({ input: stdout }).on("line", (line) => this.#waiting.shift()?.resolve(line));
    child.on("error", (error) => this.#fail(new Error(`The DTR/RTS helper failed: ${error.message}`)));
    child.on("close", (code, signal) =>
      this.#fail(new Error(`The DTR/RTS helper exited (${signal ?? `code ${code}`}).`)),
    );
  }

  get running(): boolean {
    return this.#gone === null;
  }

  async ready(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`The DTR/RTS helper did not start within ${LINE_HELPER_START_MS} ms.`)),
        LINE_HELPER_START_MS,
      );
    });
    try {
      const line = await Promise.race([this.#next(), timeout]);
      if (line !== "ready") throw new Error(`The DTR/RTS helper answered "${line}" instead of "ready".`);
    } finally {
      clearTimeout(timer);
    }
  }

  set(lines: LineState): Promise<void> {
    const result = this.#queue.then(async () => {
      const answer = this.#next();
      this.#stdin.write(`${lines.dtr ? 1 : 0} ${lines.rts ? 1 : 0}\n`);
      const line = await answer;
      if (line === "ok") return;
      throw new Error(`TIOCMSET failed: ${line.replace(/^error /, "")}.`);
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  async close(): Promise<void> {
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#stdin.end();
      this.#child.kill();
    }
    await this.#exited;
  }

  #next(): Promise<string> {
    if (this.#gone !== null) return Promise.reject(this.#gone);
    return new Promise<string>((resolve, reject) => this.#waiting.push({ resolve, reject }));
  }

  #fail(error: Error): void {
    this.#gone ??= error;
    for (const waiter of this.#waiting.splice(0)) waiter.reject(this.#gone);
  }
}
