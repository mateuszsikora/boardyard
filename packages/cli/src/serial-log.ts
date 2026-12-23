// Reading a lease's session log in bounded pieces, shared by `by log` and the read_serial tool of `by mcp`: from a
// cursor or time, or its last lines, at most a number of bytes, optionally reading on until a regular expression
// matches the board's output or a timeout passes. Documented in docs/features/cli-technical.md.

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
/** The pause between two reads while a read that has reached the end of the log waits for its pattern. */
const POLL_MS = 250;
/**
 * How much a wait for a pattern reads at once at least, and how much of the raw output before that it searches again,
 * also when fewer bytes are returned. Not more, because a pattern such as `.*READY` takes time that grows with the
 * square of a text without line endings.
 */
const SEARCH_BYTES = DEFAULT_READ_BYTES;

export type SerialRead = {
  /** What was read, with a pattern the newest of it; continue after it with `since` set to `log.cursor`. */
  log: LogRead;
  /** Whether the pattern appeared before the timeout; null without a pattern. */
  matched: boolean | null;
};

export type SerialReadOptions = {
  leaseId: string;
  board?: string | undefined;
  since?: string | undefined;
  /** Read the last this many lines of the board instead of from `since`; not with `pattern`. */
  tail?: number | undefined;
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

/** What the entries of an answer may still take: bytes of output (`entryBytes`) and characters of JSON. */
type Room = { bytes: number; chars: number };

/** Takes `entry` out of `room` when it fits, and says whether it did. */
function take(room: Room, entry: LogEntry): boolean {
  const bytes = room.bytes - entryBytes(entry);
  const chars = room.chars === Number.POSITIVE_INFINITY ? room.chars : room.chars - entryChars([entry]);
  if (bytes < 0 || chars < 0) return false;
  room.bytes = bytes;
  room.chars = chars;
  return true;
}

const isLine = (entry: LogEntry) => entry.kind === "line";
const isBoardLine = (entry: LogEntry): entry is Extract<LogEntry, { kind: "line" }> =>
  entry.kind === "line" && entry.dir === "rx";

/** The newest of `entries` that fit in `room`, which they are taken out of. */
function newest(entries: LogEntry[], room: Room): LogEntry[] {
  let start = entries.length;
  while (start > 0 && take(room, entries[start - 1] as LogEntry)) start--;
  return entries.slice(start);
}

/**
 * Reads the lease's session log from `since` (or its start), or its last `tail` lines: at most `maxBytes`, and entries
 * of at most `maxChars`. A lines read from `since` with more entries is read again with a lower limit, so that its
 * cursor is where it was cut; the last lines lose the oldest of them, since their cursor is the end of the log.
 *
 * With a pattern, reads on, at once while the log holds more and every 250 ms at its end, until the board's output
 * matches it or `timeout` seconds pass. It searches at least SEARCH_BYTES at a time, whatever the limits are, and
 * returns the newest output that fits in them, with `omitted` when some was left out: the oldest, or the rest of a
 * matching line longer than `maxBytes`. When the match and what was read after it do not fit, the last read is made
 * again so that no output of the board follows the match, and `cursor` continues after it.
 */
export async function readSerial(client: Client, options: SerialReadOptions, signal: AbortSignal): Promise<SerialRead> {
  const { pattern, maxBytes, tail, maxChars = Number.POSITIVE_INFINITY } = options;
  const readFrom = (since: string | undefined, limit: number) => {
    signal.throwIfAborted();
    return client.call("readLog", LogReadSchema, {
      params: { id: options.leaseId },
      query: {
        board: options.board,
        format: options.format,
        since,
        limit: String(limit),
        tail: tail === undefined ? undefined : String(tail),
      },
      signal,
    });
  };
  if (pattern === null) {
    const log = await readFrom(options.since, maxBytes);
    if (log.format === "raw") return { log, matched: null };
    if (tail !== undefined) {
      const kept = newest(log.entries, { bytes: Number.POSITIVE_INFINITY, chars: maxChars });
      // The last line always fits, as the first does in a read from a cursor.
      const lastLine = log.entries.findLastIndex(isLine);
      const entries = lastLine === -1 || kept.some(isLine) ? kept : log.entries.slice(lastLine);
      return { log: entries.length < log.entries.length ? { ...log, entries, omitted: true } : log, matched: null };
    }
    const fit = fittingEntries(log.entries, maxChars);
    if (fit === log.entries.length) return { log, matched: null };
    const limit = Math.min(maxBytes, limitFor(log.entries.slice(0, fit)));
    return { log: await readFrom(options.since, limit), matched: null };
  }

  const deadline = Date.now() + options.timeout * 1000;
  const search = options.format === "lines" ? searchLines(pattern, maxBytes, maxChars) : searchBytes(pattern, maxBytes);
  let since = options.since;
  for (;;) {
    const from = since;
    const read = await readFrom(from, Math.max(maxBytes, SEARCH_BYTES));
    const last = await search.add(read, (limit) => readFrom(from, limit));
    if (last !== null) return { log: search.join(last), matched: true };
    if (Date.now() >= deadline) return { log: search.join(read), matched: false };
    since = read.cursor;
    if (!read.truncated) await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
  }
}

/** The newest output of the reads of one wait for a pattern. */
type Search = {
  /**
   * Adds the next read. Null when the pattern does not match the board's output with it; else the read, or a shorter
   * one that `again` made from the same place and that ends with the match.
   */
  add(read: LogRead, again: (limit: number) => Promise<LogRead>): Promise<LogRead | null>;
  /** `last`, the read added last, with the newest output of all of them. */
  join(last: LogRead): LogRead;
};

/** At most `room` bytes of `text`, from character `from` on, or from earlier when there is room before it. */
function excerpt(text: string, from: number, room: number): string {
  const bytes = Buffer.from(text);
  const inCharacter = (at: number) => at < bytes.length && ((bytes[at] as number) & 0xc0) === 0x80;
  let start = Math.max(0, Math.min(Buffer.byteLength(text.slice(0, from)), bytes.length - room));
  while (inCharacter(start)) start++;
  let end = Math.min(bytes.length, start + room);
  while (end > start && inCharacter(end)) end--;
  return bytes.toString("utf8", start, end);
}

function searchLines(pattern: RegExp, maxBytes: number, maxChars: number): Search {
  let entries: LogEntry[] = [];
  let omitted = false;
  const wholeRoom = (): Room => ({ bytes: maxBytes, chars: maxChars });
  const keep = (more: LogEntry[]) => {
    const all = entries.concat(more);
    entries = newest(all, wholeRoom());
    // A last line that does not fit is returned all the same, from where it fits in maxBytes.
    const line = entries.some(isLine) ? undefined : all[all.length - entries.length - 1];
    if (line?.kind === "line") {
      const text = excerpt(line.text, line.text.length, maxBytes - 1);
      entries.unshift({ ...line, text });
      omitted ||= text !== line.text;
    }
    omitted ||= entries.length < all.length;
  };
  /** Keeps the matching line, then what follows it, then what came before it, as far as they fit. */
  const keepMatch = (more: LogEntry[], at: number) => {
    const line = more[at] as Extract<LogEntry, { kind: "line" }>;
    const whole = entryBytes(line) <= maxBytes;
    const match = whole ? line : { ...line, text: excerpt(line.text, line.text.search(pattern), maxBytes - 1) };
    const room = wholeRoom();
    // It is returned even when it takes more JSON than the entries may.
    if (!take(room, match)) room.bytes = room.chars = 0;
    let end = at + 1;
    while (end < more.length && take(room, more[end] as LogEntry)) end++;
    const older = entries.concat(more.slice(0, at));
    const before = whole ? newest(older, room) : [];
    omitted ||= !whole || end < more.length || before.length < older.length;
    entries = [...before, match, ...more.slice(at + 1, end)];
  };
  return {
    async add(read, again) {
      if (read.format !== "lines") return null;
      const at = read.entries.findIndex((entry) => isBoardLine(entry) && pattern.test(entry.text));
      if (at === -1) {
        keep(read.entries);
        return null;
      }
      const upToMatch = read.entries.slice(0, at + 1);
      const wanted = upToMatch.filter(isBoardLine).length;
      const next = read.entries.slice(at + 1).find(isBoardLine);
      let last = read;
      const room = wholeRoom();
      if (next !== undefined && !read.entries.slice(at).every((entry) => take(room, entry))) {
        // Read as far as the log goes without another line of the board after the match. Only the server knows how
        // many bytes of the log a line took, so look for that limit, starting around what the lines' text says.
        const guess = logBytes({ ...read, entries: upToMatch }) + upToMatch.length;
        const guesses = [guess, guess + entryBytes(next) + 1];
        let low = 0;
        let high = Math.max(maxBytes, SEARCH_BYTES);
        while (high - low > 1) {
          const guessed = guesses.shift();
          const limit =
            guessed !== undefined && guessed > low && guessed < high ? guessed : Math.floor((low + high) / 2);
          const shorter = await again(limit);
          if (shorter.format !== "lines") break;
          if (shorter.entries.filter(isBoardLine).length > wanted) {
            high = limit;
          } else {
            low = limit;
            last = shorter;
          }
        }
      }
      // The same line in `last`, where fewer lines to the board can come before it: those that ended after it.
      let lines = 0;
      keepMatch(
        last.entries,
        last.entries.findIndex((entry) => isBoardLine(entry) && ++lines === wanted),
      );
      return last;
    },
    join: (last) => (last.format === "lines" ? { ...last, entries, omitted } : last),
  };
}

function searchBytes(pattern: RegExp, maxBytes: number): Search {
  // Matches from its lastIndex on, so that `^` does not match where older output was cut off.
  const later = new RegExp(pattern.source, "g");
  let kept: Buffer = Buffer.alloc(0);
  let total = 0;
  const keep = (bytes: Buffer) => {
    total += bytes.length;
    kept = Buffer.concat([kept, bytes]).subarray(-Math.max(maxBytes, SEARCH_BYTES));
  };
  return {
    async add(read, again) {
      if (read.format !== "raw") return null;
      const bytes = Buffer.from(read.data, "base64");
      const searched = Buffer.concat([kept, bytes]);
      later.lastIndex = total > kept.length ? 1 : 0;
      const match = later.exec(searched.toString("utf8"));
      if (match === null) {
        keep(bytes);
        return null;
      }
      const end = byteOffset(searched, match.index + match[0].length) - kept.length;
      const fits = searched.length - byteOffset(searched, match.index) <= maxBytes;
      const last = fits || end <= 0 || end >= bytes.length ? read : await again(end);
      keep(last.format === "raw" ? Buffer.from(last.data, "base64") : bytes);
      return last;
    },
    join: (last) =>
      last.format === "raw"
        ? { ...last, data: kept.subarray(-maxBytes).toString("base64"), omitted: total > maxBytes }
        : last,
  };
}

/** How many of `bytes` make the first `length` characters of their UTF-8 text, also when some are not UTF-8. */
function byteOffset(bytes: Buffer, length: number): number {
  let low = 0;
  let high = bytes.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (bytes.toString("utf8", 0, middle).length < length) low = middle + 1;
    else high = middle;
  }
  // The rest of a character of several bytes.
  while (low > 0 && low < bytes.length && ((bytes[low] as number) & 0xc0) === 0x80) low++;
  return low;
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
