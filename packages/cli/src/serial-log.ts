// Reading a lease's session log in bounded pieces, shared by `by log` and the read_serial tool of `by mcp`: from a
// cursor or time, at most a number of bytes, optionally polling until a regular expression matches the board's
// output or a timeout passes. Documented in docs/features/cli-technical.md.

import { BoardyardError, type LogEntry, type LogFormat, type LogRead, LogReadSchema } from "@boardyard/shared";
import type { Client } from "./client.ts";

/** The most bytes one read returns, as `GET /leases/:id/log` takes. */
export const MAX_READ_BYTES = 1_048_576;
/** What a read returns at most when the caller gives no limit: a few screens, not a flood. */
export const DEFAULT_READ_BYTES = 8192;
/** How long a read waits for its pattern without a timeout, and at most, in seconds. */
export const DEFAULT_PATTERN_TIMEOUT = 10;
export const MAX_PATTERN_TIMEOUT = 300;
/** The pause between two reads while a read waits for its pattern. */
const POLL_MS = 250;

export type SerialRead = {
  /** What was read; continue after it with `since` set to `log.cursor`. */
  log: LogRead;
  /** Whether the pattern appeared before the timeout or the byte limit; null without a pattern. */
  matched: boolean | null;
  /** What ended a read whose pattern did not match: the byte limit (`bytes`) or the timeout; else null. */
  stoppedBy: "bytes" | "timeout" | null;
};

export type SerialReadOptions = {
  leaseId: string;
  board?: string | undefined;
  since?: string | undefined;
  format: LogFormat;
  maxBytes: number;
  /** Read until a line (lines) or the text (raw) the board sent matches this. */
  pattern: RegExp | null;
  /** Seconds to wait for `pattern`. */
  timeout: number;
};

/** The bytes a lines read counts for an entry: the line and its line ending. */
const entryBytes = (entry: LogEntry) => (entry.kind === "line" ? Buffer.byteLength(entry.text) + 1 : 0);

/**
 * `pattern` as a regular expression. When it is not one, throws what `fail` makes of the message naming `field`:
 * `invalid_request` with `details.field` unless the caller gives its own error, such as a usage error.
 */
export function compilePattern(
  pattern: string,
  field: string,
  fail: (message: string) => BoardyardError = (message) =>
    new BoardyardError("invalid_request", { message, details: { field } }),
): RegExp {
  try {
    return new RegExp(pattern);
  } catch (error) {
    throw fail(`${field} is not a regular expression: ${(error as Error).message}.`);
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Reads the lease's session log from `since` (or its start), at most `maxBytes`. With a pattern, reads again every
 * 250 ms until the board's output matches it, the byte limit is reached, the server cuts a read short, or `timeout`
 * seconds pass; the reads are joined into one.
 */
export async function readSerial(client: Client, options: SerialReadOptions, signal: AbortSignal): Promise<SerialRead> {
  const { pattern } = options;
  const deadline = Date.now() + options.timeout * 1000;
  const entries: LogEntry[] = [];
  const chunks: Buffer[] = [];
  let since = options.since;
  let left = options.maxBytes;
  let matched = pattern === null ? null : false;
  for (;;) {
    const read = await client.call("readLog", LogReadSchema, {
      params: { id: options.leaseId },
      query: { board: options.board, format: options.format, since, limit: String(left) },
    });
    since = read.cursor;
    if (read.format === "lines") {
      entries.push(...read.entries);
      left -= read.entries.reduce((sum, entry) => sum + entryBytes(entry), 0);
      if (pattern !== null) {
        matched = read.entries.some((entry) => entry.kind === "line" && entry.dir === "rx" && pattern.test(entry.text));
      }
    } else {
      const bytes = Buffer.from(read.data, "base64");
      chunks.push(bytes);
      left -= bytes.length;
      if (pattern !== null) matched = pattern.test(Buffer.concat(chunks).toString("utf8"));
    }
    const done = pattern === null || matched === true || read.truncated || left <= 0 || Date.now() >= deadline;
    if (done) {
      const log: LogRead =
        read.format === "lines" ? { ...read, entries } : { ...read, data: Buffer.concat(chunks).toString("base64") };
      const stoppedBy = matched !== false ? null : read.truncated || left <= 0 ? "bytes" : "timeout";
      return { log, matched, stoppedBy };
    }
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
  }
}
