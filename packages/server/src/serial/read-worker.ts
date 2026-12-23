// The tty reader thread (plan U8, R32): reads every open tty of the server in a worker thread of its own, so a busy
// main thread (a large log read, a SQLite query, a JSON answer) never leaves a tty unread. The kernel holds only
// about 4 KiB per tty before it throttles the device, 45 ms at 921600 baud, and a throttled USB-UART bridge drops
// bytes, or with cdc_acm reorders them. serialport-transport.ts starts it and owns the ports; this thread only reads
// their descriptors and posts the bytes back. Documented in docs/features/serial-logs-technical.md and
// docs/decisions/server.md.
//
// It reads with readSync on the descriptors the main thread opened with O_NONBLOCK: an empty tty answers EAGAIN at
// once, so nothing here waits on a tty, and the libuv thread pool, which session log writes and log reads share,
// is not used. It only imports node: modules, so Node runs it without a build step.

import { readSync } from "node:fs";
import { parentPort } from "node:worker_threads";

/** What the main thread asks. `token` matches the answer to the request. */
export type ReaderRequest =
  | { type: "start"; id: number; fd: number; coalesceMs: number }
  | { type: "coalesce"; id: number; enabled: boolean }
  /**
   * Stop reading; with `drain`, first read what the tty holds and post it. Without `drain` (a purge) the descriptor
   * may turn blocking while held, so nothing reads it until that hold is resumed. Answered with `held`.
   */
  | { type: "hold"; id: number; token: number; drain: boolean }
  /** Ends one hold; `drain` as in that hold. */
  | { type: "resume"; id: number; drain: boolean }
  /** Read what the tty holds unless a purge holds it, post it, and forget the port: the descriptor closes next. */
  | { type: "stop"; id: number; token: number };

export type ReaderEvent =
  | { type: "data"; id: number; chunk: ArrayBuffer }
  /** The tty failed or hung up; the port is forgotten. */
  | { type: "lost"; id: number; message: string; code: string | undefined }
  | { type: "held"; id: number; token: number }
  | { type: "stopped"; id: number; token: number };

/** Bytes asked for per read. */
const READ_BUFFER_BYTES = 64 * 1024;
/** How often a tty is read soon after bytes, and always while coalescing is off: the most a byte then waits. */
export const IDLE_POLL_MS = 2;
/**
 * How often a tty that sent nothing for QUIET_AFTER_MS is read. Every read of an empty tty costs a thrown EAGAIN: on
 * the Raspberry Pi 4, seven quiet ttys read every 2 ms took 18% of a core, 14% without stack traces, and 6.4% read
 * every 10 ms. 10 ms of data at 921600 baud is far less than the 4 KiB the kernel holds per tty.
 */
export const QUIET_POLL_MS = 10;
export const QUIET_AFTER_MS = 100;
/** Reads at most this many times in one go, so a board that never stops sending cannot hold the others up. */
const BURST_READS = 16;

type Port = {
  fd: number;
  coalesceMs: number;
  coalescing: boolean;
  /** Holds not yet resumed: a purge and a rate change may overlap, and each resumes only its own. */
  holds: number;
  /** Of those, the holds of purges, during which the descriptor may be blocking. */
  purges: number;
  /** When the port is read next, and when a read last returned bytes, on performance.now(). */
  next: number;
  lastBytes: number;
};

const ports = new Map<number, Port>();
const buffer = Buffer.alloc(READ_BUFFER_BYTES);
let timer: ReturnType<typeof setTimeout> | undefined;

function post(event: ReaderEvent, transfer: ArrayBuffer[] = []): void {
  parentPort?.postMessage(event, transfer);
}

/** Reads what the tty holds and posts it. False when the tty is lost (the port is then forgotten). */
function readPort(id: number, port: Port): { ok: boolean; bytes: number } {
  // Reads of an empty tty throw (EAGAIN) hundreds of times a second, and a stack trace for each would cost a quarter
  // of the thread's time; the errors posted carry only their message and code.
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  try {
    return readOnce(id, port);
  } finally {
    Error.stackTraceLimit = limit;
  }
}

function readOnce(id: number, port: Port): { ok: boolean; bytes: number } {
  let total = 0;
  for (let i = 0; i < BURST_READS; i++) {
    let bytesRead: number;
    try {
      bytesRead = readSync(port.fd, buffer, 0, buffer.length, null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EINTR") return { ok: true, bytes: total };
      ports.delete(id);
      post({ type: "lost", id, message: (error as Error).message, code });
      return { ok: false, bytes: total };
    }
    // With VMIN=1 and O_NONBLOCK an empty tty answers EAGAIN; 0 is the end of file of a tty that hung up.
    if (bytesRead === 0) {
      ports.delete(id);
      post({ type: "lost", id, message: "The tty hung up.", code: undefined });
      return { ok: false, bytes: total };
    }
    const chunk = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + bytesRead) as ArrayBuffer;
    post({ type: "data", id, chunk }, [chunk]);
    total += bytesRead;
    if (bytesRead < buffer.length) break;
  }
  return { ok: true, bytes: total };
}

function tick(): void {
  timer = undefined;
  const now = performance.now();
  for (const [id, port] of ports) {
    if (port.holds > 0 || port.next > now) continue;
    const { ok, bytes } = readPort(id, port);
    if (!ok) continue;
    // After bytes, wait so the next read takes what arrives meanwhile (READ_COALESCE_MS); else poll again soon, less
    // often once the tty has been quiet for a while.
    if (bytes > 0) {
      port.lastBytes = now;
      port.next = now + (port.coalescing ? port.coalesceMs : IDLE_POLL_MS);
    } else {
      const quiet = port.coalescing && now - port.lastBytes >= QUIET_AFTER_MS;
      port.next = now + (quiet ? QUIET_POLL_MS : IDLE_POLL_MS);
    }
  }
  schedule();
}

function schedule(): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  let next = Number.POSITIVE_INFINITY;
  for (const port of ports.values()) if (port.holds === 0) next = Math.min(next, port.next);
  if (next === Number.POSITIVE_INFINITY) return;
  timer = setTimeout(tick, Math.max(0, next - performance.now()));
}

parentPort?.on("message", (request: ReaderRequest) => {
  const port = ports.get(request.id);
  switch (request.type) {
    case "start":
      ports.set(request.id, {
        fd: request.fd,
        coalesceMs: request.coalesceMs,
        coalescing: true,
        holds: 0,
        purges: 0,
        next: performance.now(),
        lastBytes: performance.now(),
      });
      break;
    case "coalesce":
      if (port) {
        port.coalescing = request.enabled;
        // Turning it off ends the wait: what arrived is read now.
        if (!request.enabled) port.next = performance.now();
      }
      break;
    case "hold":
      if (port) {
        if (request.drain && port.holds === 0) readPort(request.id, port);
        const still = ports.get(request.id);
        if (still) {
          still.holds++;
          if (!request.drain) still.purges++;
        }
      }
      post({ type: "held", id: request.id, token: request.token });
      break;
    case "resume":
      if (port) {
        port.holds = Math.max(0, port.holds - 1);
        if (!request.drain) port.purges = Math.max(0, port.purges - 1);
        port.next = performance.now();
      }
      break;
    case "stop":
      // The kernel drops what the tty holds when the descriptor closes, so it is read first, also during a rate
      // change, but not during a purge: its helper may have made the descriptor blocking, and a read would then wait
      // for the board's next byte with every other tty unread.
      if (port) {
        if (port.purges === 0) readPort(request.id, port);
        ports.delete(request.id);
      }
      post({ type: "stopped", id: request.id, token: request.token });
      break;
  }
  schedule();
});
