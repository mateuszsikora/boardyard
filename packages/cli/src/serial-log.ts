// Reading a lease's session log in bounded pieces, shared by `by log` and the read_serial tool of `by mcp`: from a
// cursor or time, at most a number of bytes, optionally polling until a regular expression matches the board's
// output or a timeout passes. Documented in docs/features/cli-technical.md.

import {
  BoardyardError,
  type Capture,
  type LogEntry,
  type LogFormat,
  type LogRead,
  LogReadSchema,
} from "@boardyard/shared";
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
  /** The most JSON characters the entries of a lines read may take (`maxCharsOf`); no limit without it. */
  maxChars?: number;
  /** Read until a line (lines) or the text (raw) the board sent matches this. */
  pattern: RegExp | null;
  /** Seconds to wait for `pattern`. */
  timeout: number;
};

/** How long the second read of a capture may take: the board is flashed already, and the agent waits for the answer. */
const CAPTURE_READ_TIMEOUT_MS = 10_000;

/**
 * The most JSON characters the entries of a lines read may take in a tool's answer, for `maxBytes`. Each entry carries
 * about 80 characters around its text, so a board that prints short or empty lines would otherwise fill an answer
 * with many times `maxBytes`. Ordinary logs take about three and a half per byte, or just over four with colour codes.
 */
export const maxCharsOf = (maxBytes: number) => maxBytes * 4;

/**
 * The bytes a lines read counts for an entry: the line and its line ending, never more than the board sent. A
 * character that replaces bytes that are not UTF-8 counts as one, since it stands for one byte at least.
 */
const entryBytes = (entry: LogEntry) =>
  entry.kind === "line" ? Buffer.byteLength(entry.text.replaceAll("\uFFFD", "?")) + 1 : 0;

/** The bytes of board output a read holds, counted as `readSerial` counts them against `maxBytes`. */
const logBytes = (log: LogRead) =>
  log.format === "lines"
    ? log.entries.reduce((sum, entry) => sum + entryBytes(entry), 0)
    : Buffer.byteLength(log.data, "base64");

/** The characters `entries` take as JSON, with a comma each. */
const entryChars = (entries: LogEntry[]) => entries.reduce((sum, entry) => sum + JSON.stringify(entry).length + 1, 0);

/** How many of the first `entries` fit in `maxChars` of JSON; the first line always does, so that a read gets on. */
function fittingEntries(entries: LogEntry[], maxChars: number): number {
  let left = maxChars;
  let lines = 0;
  for (const [index, entry] of entries.entries()) {
    left -= entryChars([entry]);
    if (left < 0 && lines > 0) return index;
    if (entry.kind === "line") lines++;
  }
  return entries.length;
}

/**
 * The `limit` with which the server returns no more than `entries`: at most the bytes the board sent for them. A single
 * line gets a byte more, for the `\r` that its text no longer shows, or the server would split it before its end.
 */
const limitFor = (entries: LogEntry[]) =>
  entries.reduce((sum, entry) => sum + entryBytes(entry), 0) +
  (entries.filter((entry) => entry.kind === "line").length === 1 ? 1 : 0);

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
 * Reads the lease's session log from `since` (or its start), at most `maxBytes`, and entries of at most `maxChars`: a
 * lines read with more is read again with a lower limit, so that its cursor is where it was cut. With a
 * pattern, reads again every 250 ms until the board's output matches it, a limit is reached, the server cuts a read
 * short, or `timeout` seconds pass; the reads are joined into one.
 */
export async function readSerial(client: Client, options: SerialReadOptions, signal: AbortSignal): Promise<SerialRead> {
  const { pattern } = options;
  const deadline = Date.now() + options.timeout * 1000;
  const entries: LogEntry[] = [];
  const chunks: Buffer[] = [];
  let since = options.since;
  let left = options.maxBytes;
  let charsLeft = options.maxChars ?? Number.POSITIVE_INFINITY;
  let matched = pattern === null ? null : false;
  for (;;) {
    const from = since;
    const readUpTo = (limit: number) =>
      client.call("readLog", LogReadSchema, {
        params: { id: options.leaseId },
        query: { board: options.board, format: options.format, since: from, limit: String(limit) },
        signal,
      });
    let read = await readUpTo(left);
    if (read.format === "lines") {
      const fit = fittingEntries(read.entries, charsLeft);
      if (fit < read.entries.length) read = await readUpTo(Math.min(left, limitFor(read.entries.slice(0, fit))));
    }
    since = read.cursor;
    if (read.format === "lines") {
      charsLeft -= entryChars(read.entries);
      entries.push(...read.entries);
      left -= logBytes(read);
      if (pattern !== null) {
        matched = read.entries.some((entry) => entry.kind === "line" && entry.dir === "rx" && pattern.test(entry.text));
      }
    } else {
      const bytes = Buffer.from(read.data, "base64");
      chunks.push(bytes);
      left -= bytes.length;
      if (pattern !== null) matched = pattern.test(Buffer.concat(chunks).toString("utf8"));
    }
    const full = read.truncated || left <= 0 || charsLeft <= 0;
    const done = pattern === null || matched === true || full || Date.now() >= deadline;
    if (done) {
      const log: LogRead =
        read.format === "lines" ? { ...read, entries } : { ...read, data: Buffer.concat(chunks).toString("base64") };
      const stoppedBy = matched !== false ? null : full ? "bytes" : "timeout";
      return { log, matched, stoppedBy };
    }
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
  }
}

/** What `limitCapture` cuts, and to what. */
export type CaptureLimit = {
  leaseId: string;
  board: string;
  capture: Capture;
  maxBytes: number;
  /** How long the second read may take; CAPTURE_READ_TIMEOUT_MS unless a test gives less. */
  timeoutMs?: number;
};

/**
 * `capture` with at most the first `maxBytes` of its log, the start of the boot, and of a lines read at most the
 * entries that fit `maxCharsOf(maxBytes)`. The server returns the whole window, and only it can name a position
 * inside it, so a longer log is read again from the capture's start with the limit: the answer is `truncated`, and
 * its `cursor` continues where it was cut. When that read fails or takes too long (the lease ended, the server went
 * away), the operation is done all the same, so the log is cut here, at a whole line, and its `cursor` is the
 * capture's start: reading on from it repeats what was returned and skips nothing.
 */
export async function limitCapture(client: Client, options: CaptureLimit, signal: AbortSignal): Promise<Capture> {
  const { leaseId, board, capture, maxBytes, timeoutMs = CAPTURE_READ_TIMEOUT_MS } = options;
  const { from, log } = capture;
  const fit = log.format === "lines" ? fittingEntries(log.entries, maxCharsOf(maxBytes)) : 0;
  const tooManyEntries = log.format === "lines" && fit < log.entries.length;
  if (logBytes(log) <= maxBytes && !tooManyEntries) return capture;
  const limit = tooManyEntries ? Math.min(maxBytes, limitFor(log.entries.slice(0, fit))) : maxBytes;
  try {
    const { log: head } = await readSerial(
      client,
      { leaseId, board, since: from, format: log.format, maxBytes: limit, pattern: null, timeout: 0 },
      AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    );
    return { ...capture, log: head };
  } catch {
    return { ...capture, log: { ...cutLog(log, maxBytes, fit), cursor: from, truncated: true } };
  }
}

/** The first `maxBytes` of `log`: of a lines read, the whole lines that fit, among its first `maxEntries` entries. */
function cutLog(log: LogRead, maxBytes: number, maxEntries: number): LogRead {
  if (log.format === "raw") {
    return { ...log, data: Buffer.from(log.data, "base64").subarray(0, maxBytes).toString("base64") };
  }
  let left = maxBytes;
  const entries = log.entries.slice(0, maxEntries);
  const end = entries.findIndex((entry) => {
    left -= entryBytes(entry);
    return left < 0;
  });
  return { ...log, entries: end === -1 ? entries : entries.slice(0, end) };
}
