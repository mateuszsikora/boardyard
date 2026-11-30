// The reader of session logs (plan U8, R14, KTD7): resolves `since` as a cursor or a time, reads the segments
// from there, and answers a `LogRead` in `raw` (board bytes) or `lines` (one timestamp per line, and markers)
// format, with the cursor to continue from. Documented in docs/features/serial-logs-technical.md.

import { open } from "node:fs/promises";
import { join } from "node:path";
import {
  BoardyardError,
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
 * reads nothing and answers the log's end as the cursor.
 */
export async function readLog(options: ReadLogOptions): Promise<LogRead> {
  const segments = options.index.list(options.leaseId, options.boardId);
  const limit = options.limit ?? DEFAULT_READ_LIMIT;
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
      return await readRaw(options.boardId, recordsFrom(options.dataDir, segments, from), from, limit);
    }
    const scan = earliest([start, ...Object.values(holds)]);
    const records = recordsFrom(options.dataDir, segments, scan);
    const distance = (a: LogPosition, b: LogPosition) => logDistance(segments, a, b);
    return await readLines(options.boardId, records, start, holds, limit, options.ended === true, distance);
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
  boardId: string,
  records: AsyncGenerator<Located>,
  start: LogPosition,
  limit: number,
): Promise<LogRead> {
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
  return {
    format: "raw",
    boardId,
    data: Buffer.concat(chunks).toString("base64"),
    cursor: encodeCursor(position),
    truncated,
  };
}

type PendingLine = {
  position: LogPosition;
  us: number;
  at: string;
  dir: LogDirection;
  chunks: Uint8Array[];
  length: number;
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
  boardId: string,
  records: AsyncGenerator<Located>,
  start: LogPosition,
  holds: LogHolds,
  limit: number,
  ended: boolean,
  distance: (a: LogPosition, b: LogPosition) => number,
): Promise<LogRead> {
  const from: Record<LogDirection, LogPosition> = { rx: holds.rx ?? start, tx: holds.tx ?? start };
  const open: Record<LogDirection, PendingLine | null> = { rx: null, tx: null };
  const done: { position: LogPosition; entry: LogEntry }[] = [];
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

  const maxLine = Math.min(MAX_LINE_BYTES, limit);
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
      done.push({ position: here, entry });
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
        };
        open[dir] = line;
        const newline = data.indexOf(0x0a, i);
        let end = newline === -1 ? data.length : newline + 1;
        const full = end - i >= maxLine - line.length;
        if (full) end = i + (maxLine - line.length);
        line.chunks.push(data.subarray(i, end));
        line.length += end - i;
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
  const entries = done.sort((a, b) => comparePositions(a.position, b.position)).map((d) => d.entry);
  return { format: "lines", boardId, entries, cursor: encodeCursor(position, held), truncated };
}
