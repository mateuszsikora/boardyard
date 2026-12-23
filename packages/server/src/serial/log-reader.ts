// The reader of session logs (plan U8, R14, KTD7): resolves `since` as a cursor or a time, reads the segments
// from there, or finds the last lines of the log, and answers a `LogRead` in `raw` (board bytes) or `lines` (one
// timestamp per line, and markers) format, with the cursor to continue from. Documented in
// docs/features/serial-logs-technical.md.

import { open } from "node:fs/promises";
import { join } from "node:path";
import {
  BoardyardError,
  type LogCursor,
  type LogDirection,
  type LogEntry,
  type LogFormat,
  type LogRead,
  parseSince,
} from "@boardyard/shared";
import {
  comparePositions,
  type DecodedCursor,
  decodeCursor,
  decodeRecords,
  decodeSegmentHeader,
  encodeCursor,
  LOG_START,
  LogFormatError,
  type LogHolds,
  type LogPosition,
  type LogRecord,
  RECORD_HEADER_BYTES,
  SEGMENT_HEADER_BYTES,
  segmentEndOffset,
} from "./log-format.ts";
import { SEGMENT_BYTES } from "./log-writer.ts";
import type { Segment, SegmentIndex } from "./segment-index.ts";

/** The `limit` of a read that gives none: the largest `LogQuerySchema` accepts. */
export const DEFAULT_READ_LIMIT = 1_048_576;
/** A line longer than this is cut, and the rest continues as the next line. */
export const MAX_LINE_BYTES = 64 * 1024;
/**
 * An open line that started more than this many bytes of log before the end of a read is returned as it is
 * instead of held back, so a line that never ends does not make every later read scan the log from its start.
 */
export const MAX_HOLD_BYTES = 1024 * 1024;
/** How much of a segment file a read takes at a time. */
const READ_CHUNK_BYTES = 1024 * 1024;

export type ReadLogOptions = {
  dataDir: string;
  index: SegmentIndex;
  leaseId: string;
  boardId: string;
  format: LogFormat;
  /** A cursor (`c_…`) to read after, or a UTC timestamp to read from. Without it, the read starts at the beginning. */
  since?: string | undefined;
  /** Bytes of data at most; DEFAULT_READ_LIMIT without it. */
  limit?: number | undefined;
  /** Read the last this many lines of the board, as far as `limit` allows, instead of from `since`. */
  tail?: number | undefined;
  /**
   * The log is complete: recording has ended, so a last line without its line ending is returned. While the log is
   * written, such a line waits for its ending, and the cursor stays at its start.
   */
  ended?: boolean;
};

/** The `cursor_expired` answer to a cursor that names no position of this board's log. */
export function logCursorExpired(since: string): BoardyardError {
  return new BoardyardError("cursor_expired", {
    message: `Log cursor ${since} is not in this board's log: its segment was deleted, or it is not from this server.`,
    details: { since },
  });
}

type Located = { segment: Segment; offset: number; size: number; record: LogRecord | null };

/** Wall time of a record's timestamp, UTC milliseconds, from its segment's anchors. */
function wallMs(segment: Segment, us: number): number {
  return segment.startedAt.getTime() + (us - segment.startUs) / 1000;
}

const iso = (ms: number) => new Date(Math.floor(ms)).toISOString();

/**
 * The records of one segment file from `from` on, reading it in chunks. Stops before a record that is not all
 * written yet. A segment file that does not exist yet (its writer has not created it) has no records.
 */
async function* fileRecords(dataDir: string, segment: Segment, from: number, skip = 0): AsyncGenerator<Located> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(join(dataDir, segment.path), "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Not created yet by its writer, or deleted: a position inside it no longer exists.
    if (from <= SEGMENT_HEADER_BYTES && skip === 0) return;
    throw new LogFormatError(`segment ${segment.seq} is gone`);
  }
  try {
    const fileSize = (await handle.stat()).size;
    const size = segment.endedAt === null ? fileSize : Math.min(fileSize, segment.sizeBytes);
    if (skip && from + RECORD_HEADER_BYTES + skip >= size) throw new LogFormatError("invalid byte skip");
    if (from > Math.max(size, SEGMENT_HEADER_BYTES))
      throw new LogFormatError(`offset ${from} is past the segment's end`);
    if (size < SEGMENT_HEADER_BYTES) return;
    const header = Buffer.alloc(SEGMENT_HEADER_BYTES);
    const read = await handle.read(header, 0, header.length, 0);
    if (decodeSegmentHeader(header.subarray(0, read.bytesRead)).seq !== segment.seq)
      throw new LogFormatError("segment sequence differs from its index");
    let at = from;
    let want = READ_CHUNK_BYTES;
    while (at + RECORD_HEADER_BYTES <= size) {
      const length = Math.min(size - at, want);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, at);
      const bytes = buffer.subarray(0, bytesRead);
      const records = decodeRecords(bytes, at);
      let next = records.next();
      let lastKnownEnd = at;
      while (!next.done) {
        lastKnownEnd = next.value.offset + next.value.size;
        yield { segment, ...next.value };
        next = records.next();
      }
      const consumed = next.value;
      if (lastKnownEnd < at + consumed) {
        yield { segment, offset: lastKnownEnd, size: at + consumed - lastKnownEnd, record: null };
      }
      if (consumed === 0) {
        // The next record does not fit in the chunk: read it whole, unless it is not all written yet.
        const needed = RECORD_HEADER_BYTES + bytes.readUInt32LE(4);
        if (at + needed > size || needed <= want) return;
        want = needed;
        continue;
      }
      at += consumed;
      want = READ_CHUNK_BYTES;
    }
  } finally {
    await handle.close();
  }
}

/** A failed segment ends with an indexed gap, even when its file could never be created. */
async function* segmentRecords(dataDir: string, segment: Segment, from: number, skip = 0): AsyncGenerator<Located> {
  if (!segment.loss) {
    yield* fileRecords(dataDir, segment, from, skip);
    return;
  }
  if (from < segment.sizeBytes) yield* fileRecords(dataDir, segment, from, skip);
  const offset = segmentEndOffset(segment.sizeBytes, segment.loss.bytes) - 1;
  if (from > offset + 1 || (from === offset + 1 && skip)) throw new LogFormatError("cursor past segment gap");
  if (from <= offset) {
    yield {
      segment,
      offset,
      size: 1,
      record: {
        type: "marker",
        kind: "gap",
        us: segment.loss.us,
        detail: `segment write failed; ${segment.loss.bytes} encoded bytes were lost`,
      },
    };
  }
}

/** Every record from `start` on, across segments. */
async function* recordsFrom(dataDir: string, segments: Segment[], start: LogPosition): AsyncGenerator<Located> {
  for (const segment of segments) {
    if (segment.seq < start.seq) continue;
    yield* segmentRecords(
      dataDir,
      segment,
      segment.seq === start.seq ? start.offset : SEGMENT_HEADER_BYTES,
      segment.seq === start.seq ? start.skip : 0,
    );
  }
}

/** The position of the first record at or after `at` (UTC milliseconds), or the end of the log. */
async function positionAt(dataDir: string, segments: Segment[], at: number): Promise<LogPosition> {
  let end: LogPosition = LOG_START;
  for (const [i, segment] of segments.entries()) {
    const next = segments[i + 1];
    // The next monotonic anchor bounds this segment even if the wall clock jumped during rotation.
    if (next && next.runId === segment.runId && wallMs(segment, next.startUs) < at) continue;
    end = { seq: segment.seq, offset: SEGMENT_HEADER_BYTES, skip: 0 };
    for await (const { offset, size, record } of segmentRecords(dataDir, segment, SEGMENT_HEADER_BYTES)) {
      if (record && wallMs(segment, record.us) >= at) return { seq: segment.seq, offset, skip: 0 };
      end = { seq: segment.seq, offset: offset + size, skip: 0 };
    }
  }
  return end;
}

/**
 * A record from which on the log holds more than `lines` line endings of the board, or enough bytes that the lines
 * finished after it exceed `limit`: a read from there has the last `lines` lines, or the last `limit` bytes, whole.
 * The start of the first segment when the log has less. Walks each segment once, the newest first; its records can
 * only be found from its start. A line sent to the board that is open at that record is held from its own start, as a
 * cursor does, when it started in the same segment.
 */
async function tailStart(
  dataDir: string,
  segments: Segment[],
  format: LogFormat,
  lines: number,
  limit: number,
): Promise<DecodedCursor> {
  let needLines = lines + 1;
  // Of the bytes after the record, less than `limit` each can be in the line of the board and the line to the board
  // that are open at the end, which are held back, and in the one to the board that is open at the record, which
  // counts where it started. What is left still exceeds `limit`.
  let needBytes = 4 * limit;
  for (const segment of segments.toReversed()) {
    // The records that may be the start, with what the segment holds before each; the first of them is at `head`.
    let window: { offset: number; lines: number; bytes: number; tx: LogPosition | null }[] = [];
    let head = 0;
    let seenLines = 0;
    let seenBytes = 0;
    let openTx: LogPosition | null = null;
    const enoughFrom = (at: number) => {
      const from = window[at];
      return from !== undefined && (seenLines - from.lines >= needLines || seenBytes - from.bytes >= needBytes);
    };
    for await (const { offset, record } of segmentRecords(dataDir, segment, SEGMENT_HEADER_BYTES)) {
      if (record?.type === "marker") openTx = null;
      if (record?.type !== "data" || (format === "raw" && record.dir === "tx")) continue;
      const { data, dir } = record;
      window.push({ offset, lines: seenLines, bytes: seenBytes, tx: openTx });
      seenBytes += data.length;
      if (dir === "rx") for (const byte of data) if (byte === 0x0a) seenLines++;
      if (dir === "tx") {
        const next = data.lastIndexOf(0x0a) + 1;
        if (next > 0 || openTx === null) openTx = { seq: segment.seq, offset, skip: next };
        if (next === data.length) openTx = null;
      }
      while (enoughFrom(head + 1)) head++;
      if (head > 4096) {
        window = window.slice(head);
        head = 0;
      }
    }
    const from = window[head];
    if (from !== undefined && enoughFrom(head)) {
      const position = { seq: segment.seq, offset: from.offset, skip: 0 };
      // Not from further back than a read holds a line, or this one would read most of the segment again.
      const held = from.tx !== null && from.offset - from.tx.offset <= MAX_HOLD_BYTES;
      return { position, holds: held && from.tx !== null ? { tx: from.tx } : {} };
    }
    needLines -= seenLines;
    needBytes -= seenBytes;
  }
  return { position: { seq: segments[0]?.seq ?? 0, offset: SEGMENT_HEADER_BYTES, skip: 0 }, holds: {} };
}

/** The last `tail` lines of the board, at most `limit` bytes, with the entries between and after them. */
async function readTail(options: ReadLogOptions, segments: Segment[], tail: number, limit: number): Promise<LogRead> {
  const { dataDir, boardId, format } = options;
  if (segments.length === 0) return empty(options, LOG_START);
  const { position: start, holds } = await tailStart(dataDir, segments, format, tail, limit);
  const records = recordsFrom(dataDir, segments, earliest([start, ...Object.values(holds)]));
  if (format === "raw") {
    const { data, cursor } = await readRaw(records, start, Number.POSITIVE_INFINITY);
    let from = data.length;
    // The ending of the last line does not start another one.
    for (let lines = 0; lines < tail && from > 0; lines++) from = from < 2 ? 0 : data.lastIndexOf(0x0a, from - 2) + 1;
    const omitted = data.length - from > limit;
    if (omitted) from = data.length - limit;
    return { format, boardId, data: data.subarray(from).toString("base64"), cursor, truncated: false, omitted };
  }
  const { done, cursor } = await readLines(records, start, holds, {
    limit: Number.POSITIVE_INFINITY,
    maxLine: Math.min(MAX_LINE_BYTES, limit),
    ended: options.ended === true,
    distance: (a, b) => logDistance(segments, a, b),
  });
  let from = done.length;
  let lines = 0;
  let bytes = 0;
  let omitted = false;
  while (from > 0 && lines < tail) {
    const { entry, length, continues } = done[from - 1] as FinishedEntry;
    omitted = bytes + length > limit;
    if (omitted) break;
    bytes += length;
    // A line that was cut counts once, at its first piece.
    if (entry.kind === "line" && entry.dir === "rx" && !continues) lines++;
    from--;
  }
  return { format, boardId, entries: done.slice(from).map((d) => d.entry), cursor, truncated: false, omitted };
}

/** Where a read starts, and the lines a previous `lines` read held back. */
async function startOf(dataDir: string, segments: Segment[], since: string | undefined): Promise<DecodedCursor> {
  if (since === undefined) return { position: LOG_START, holds: {} };
  const parsed = parseSince(since);
  if (parsed.kind === "time") {
    return { position: await positionAt(dataDir, segments, new Date(parsed.at).getTime()), holds: {} };
  }
  const decoded = decodeCursor(parsed.cursor);
  if (decoded === null) throw logCursorExpired(since);
  const exists = (p: LogPosition) => p.offset >= SEGMENT_HEADER_BYTES && segments.some((s) => s.seq === p.seq);
  if (decoded.position.seq !== 0 && ![decoded.position, ...Object.values(decoded.holds)].every(exists)) {
    throw logCursorExpired(since);
  }
  return decoded;
}

/**
 * Bytes of log from `a` to `b` (`a` first), using the index's sizes for the finished segments in between and
 * treating a segment without a recorded size as SEGMENT_BYTES long.
 */
function logDistance(segments: Segment[], a: LogPosition, b: LogPosition): number {
  if (a.seq === b.seq) return b.offset - a.offset;
  let bytes = b.offset;
  for (const segment of segments) {
    if (segment.seq < a.seq || segment.seq >= b.seq) continue;
    const size = segment.sizeBytes > 0 ? segment.sizeBytes : SEGMENT_BYTES;
    bytes += segment.seq === a.seq ? Math.max(0, size - a.offset) : size;
  }
  return bytes;
}

/** The earliest of positions. */
const earliest = (positions: LogPosition[]) => positions.reduce((a, b) => (comparePositions(a, b) <= 0 ? a : b));

/**
 * Reads a board's session log in a lease. `since` without it, a cursor, or a time; a cursor that names no
 * position of this log is `cursor_expired`. A time before the log starts reads from its start, one after it ends
 * reads nothing and answers the log's end as the cursor. With `tail` instead of `since`, reads the log's last lines.
 */
export async function readLog(options: ReadLogOptions): Promise<LogRead> {
  const segments = options.index.list(options.leaseId, options.boardId);
  const limit = options.limit ?? DEFAULT_READ_LIMIT;
  if (options.tail !== undefined) return readTail(options, segments, options.tail, limit);
  try {
    const { position, holds } = await startOf(options.dataDir, segments, options.since);
    let start = position;
    const first = segments[0];
    if (start.seq === 0) {
      if (first === undefined) return empty(options, LOG_START);
      start = { seq: first.seq, offset: SEGMENT_HEADER_BYTES, skip: 0 };
    }
    if (options.format === "raw") {
      // A held-back rx line has not been returned in any form, so raw bytes resume at its start.
      const from = holds.rx ?? start;
      const { data, ...rest } = await readRaw(recordsFrom(options.dataDir, segments, from), from, limit);
      return { format: "raw", boardId: options.boardId, data: data.toString("base64"), ...rest };
    }
    const scan = earliest([start, ...Object.values(holds)]);
    const records = recordsFrom(options.dataDir, segments, scan);
    const { done, ...rest } = await readLines(records, start, holds, {
      limit,
      maxLine: Math.min(MAX_LINE_BYTES, limit),
      ended: options.ended === true,
      distance: (a, b) => logDistance(segments, a, b),
    });
    return { format: "lines", boardId: options.boardId, entries: done.map((d) => d.entry), ...rest };
  } catch (error) {
    if (error instanceof LogFormatError && options.since !== undefined) throw logCursorExpired(options.since);
    throw error;
  }
}

function empty(options: ReadLogOptions, at: LogPosition): LogRead {
  const cursor = encodeCursor(at);
  return options.format === "raw"
    ? { format: "raw", boardId: options.boardId, data: "", cursor, truncated: false }
    : { format: "lines", boardId: options.boardId, entries: [], cursor, truncated: false };
}

async function readRaw(
  records: AsyncGenerator<Located>,
  start: LogPosition,
  limit: number,
): Promise<{ data: Buffer; cursor: LogCursor; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let position = start;
  let truncated = false;
  for await (const { segment, offset, size, record } of records) {
    const skip = segment.seq === start.seq && offset === start.offset ? start.skip : 0;
    if (skip && (record?.type !== "data" || skip >= record.data.length)) throw new LogFormatError("invalid byte skip");
    if (record?.type === "data" && record.dir === "rx" && skip < record.data.length) {
      const room = limit - bytes;
      if (room <= 0) {
        truncated = true;
        break;
      }
      const take = Math.min(record.data.length - skip, room);
      chunks.push(record.data.subarray(skip, skip + take));
      bytes += take;
      if (skip + take < record.data.length) {
        position = { seq: segment.seq, offset, skip: skip + take };
        truncated = true;
        break;
      }
    }
    position = { seq: segment.seq, offset: offset + size, skip: 0 };
  }
  return { data: Buffer.concat(chunks), cursor: encodeCursor(position), truncated };
}

type PendingLine = {
  position: LogPosition;
  us: number;
  at: string;
  dir: LogDirection;
  chunks: Uint8Array[];
  length: number;
  /** It goes on with a line that was cut at `maxLine`. */
  continues: boolean;
};
/**
 * An entry of a `lines` read, where it starts, the bytes of the log it counts against the limit, and whether it goes
 * on with a line that was cut.
 */
type FinishedEntry = { position: LogPosition; entry: LogEntry; length: number; continues: boolean };
type LinesOptions = {
  limit: number;
  /** A line is cut at this many bytes. */
  maxLine: number;
  ended: boolean;
  distance: (a: LogPosition, b: LogPosition) => number;
};
const decoder = new TextDecoder();

/** The text of a line: its bytes as UTF-8 (invalid sequences as U+FFFD), without `\n` or `\r\n` at the end. */
function lineText(chunks: Uint8Array[]): string {
  let bytes = chunks.length === 1 ? (chunks[0] as Uint8Array) : Buffer.concat(chunks);
  if (bytes[bytes.length - 1] === 0x0a) {
    bytes = bytes.subarray(0, bytes[bytes.length - 2] === 0x0d ? -2 : -1);
  }
  return decoder.decode(bytes);
}

/**
 * The `lines` read: lines per direction, each ending at `\n` or at a marker (which ends the lines of both), with
 * the time of its first byte, in log order of that byte. Bytes going the other way do not end a line, so a board
 * line stays whole while the agent types. A line still open at the end of the read is held back unless the log has
 * ended: the cursor keeps where it starts (a hold), and the next read resumes that direction there and the other
 * at the cursor's position, so it returns the line whole and nothing twice; one that started more than
 * MAX_HOLD_BYTES of log before the end is returned as it is, and its rest starts a new line. The page
 * budget counts source bytes, including line endings. Oversized lines are split at the budget.
 */
async function readLines(
  records: AsyncGenerator<Located>,
  start: LogPosition,
  holds: LogHolds,
  { limit, maxLine, ended, distance }: LinesOptions,
): Promise<{ done: FinishedEntry[]; cursor: LogCursor; truncated: boolean }> {
  const from: Record<LogDirection, LogPosition> = { rx: holds.rx ?? start, tx: holds.tx ?? start };
  const open: Record<LogDirection, PendingLine | null> = { rx: null, tx: null };
  const wasCut: Record<LogDirection, boolean> = { rx: false, tx: false };
  const done: FinishedEntry[] = [];
  let bytes = 0;
  let position = start;
  let truncated = false;

  const finish = (dir: LogDirection) => {
    const line = open[dir];
    if (line === null) return true;
    if (bytes + line.length > limit) return false;
    open[dir] = null;
    done.push({
      position: line.position,
      entry: { kind: "line", us: line.us, at: line.at, dir, text: lineText(line.chunks) },
      length: line.length,
      continues: line.continues,
    });
    bytes += line.length;
    return true;
  };
  const finishBoth = () => {
    const lines = [open.rx, open.tx].filter((l): l is PendingLine => l !== null);
    return lines.sort((a, b) => comparePositions(a.position, b.position)).every((line) => finish(line.dir));
  };
  const recordAt = (seq: number, offset: number): LogPosition => ({ seq, offset, skip: 0 });
  const startRecord = recordAt(start.seq, start.offset);

  let scanned = start;
  scan: for await (const { segment, offset, size, record } of records) {
    const here = recordAt(segment.seq, offset);
    scanned = here;
    const fromStart = comparePositions(here, startRecord) >= 0;
    if (fromStart && bytes >= limit && done.length > 0) {
      truncated = true;
      position = comparePositions(here, startRecord) === 0 ? start : here;
      break;
    }
    if (record?.type !== "data" && comparePositions(here, startRecord) === 0 && start.skip)
      throw new LogFormatError("invalid byte skip");
    if (record === null) {
      if (fromStart) position = { seq: segment.seq, offset: offset + size, skip: 0 };
      continue;
    }
    const at = iso(wallMs(segment, record.us));
    if (record.type === "marker") {
      // Before the start, every marker was returned already (and a marker ends any line that is held back).
      if (!fromStart) continue;
      if (!finishBoth()) {
        truncated = true;
        position = here;
        break;
      }
      const entry: LogEntry = { kind: "marker", us: record.us, at, marker: record.kind };
      if (record.detail !== null) entry.detail = record.detail;
      done.push({ position: here, entry, length: 0, continues: false });
      wasCut.rx = wasCut.tx = false;
    } else {
      const { data, dir } = record;
      const resume = from[dir];
      const order = comparePositions(here, recordAt(resume.seq, resume.offset));
      let i = order < 0 ? data.length : order === 0 ? resume.skip : 0;
      if (order === 0 && i && i >= data.length) throw new LogFormatError("invalid byte skip");
      while (i < data.length) {
        scanned = { seq: segment.seq, offset, skip: i };
        if (bytes >= limit) {
          truncated = true;
          break scan;
        }
        const line: PendingLine = open[dir] ?? {
          position: { seq: segment.seq, offset, skip: i },
          us: record.us,
          at,
          dir,
          chunks: [],
          length: 0,
          continues: wasCut[dir],
        };
        open[dir] = line;
        const newline = data.indexOf(0x0a, i);
        let end = newline === -1 ? data.length : newline + 1;
        const full = end - i >= maxLine - line.length;
        if (full) end = i + (maxLine - line.length);
        line.chunks.push(data.subarray(i, end));
        line.length += end - i;
        wasCut[dir] = full && data[end - 1] !== 0x0a;
        i = end;
        scanned = i === data.length ? recordAt(segment.seq, offset + size) : { seq: segment.seq, offset, skip: i };
        if ((full || newline !== -1) && !finish(dir)) {
          truncated = true;
          break scan;
        }
      }
    }
    if (fromStart) position = { seq: segment.seq, offset: offset + size, skip: 0 };
  }
  if (truncated && comparePositions(scanned, position) > 0) position = scanned;
  if (ended && !truncated && !finishBoth()) truncated = true;
  for (const dir of ["rx", "tx"] as const) {
    const line = open[dir];
    if (line !== null && distance(line.position, position) > MAX_HOLD_BYTES && !finish(dir)) truncated = true;
  }
  const held: LogHolds = {};
  for (const dir of ["rx", "tx"] as const) {
    const line = open[dir];
    if (line !== null) held[dir] = line.position;
    else if (truncated && comparePositions(scanned, start) < 0) {
      const resume = comparePositions(scanned, from[dir]) > 0 ? scanned : from[dir];
      if (comparePositions(resume, start) < 0) held[dir] = resume;
    }
  }
  done.sort((a, b) => comparePositions(a.position, b.position));
  return { done, cursor: encodeCursor(position, held), truncated };
}
