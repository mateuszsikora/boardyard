// The on-disk format of session log segments, version 1, and the log cursor (plan U8, KTD7). A segment is a
// 32-byte header followed by records; each record is a 16-byte header and its payload. The format is a durable
// contract, specified in docs/session-log-v1.md; how it is used is in docs/features/serial-logs-technical.md.

import type { LogCursor, LogDirection, LogMarkerKind } from "@boardyard/shared";

/** The first four bytes of every segment file: `BYLG`. */
export const SEGMENT_MAGIC = Uint8Array.of(0x42, 0x59, 0x4c, 0x47);
export const FORMAT_VERSION = 1;
export const SEGMENT_HEADER_BYTES = 32;
export const RECORD_HEADER_BYTES = 16;

/** Record types, the first byte of a record header. */
export const RECORD_TYPE = { rx: 1, tx: 2, marker: 3 } as const;

/** Marker kinds, the second byte of a marker record's header. */
export const MARKER_CODE: Readonly<Record<LogMarkerKind, number>> = {
  gap: 1,
  reset: 2,
  baud: 3,
  interface_changed: 4,
  restart: 5,
};
const MARKER_BY_CODE = new Map<number, LogMarkerKind>(
  Object.entries(MARKER_CODE).map(([kind, code]) => [code, kind as LogMarkerKind]),
);

/** What the header of a segment says. */
export type SegmentHeader = {
  /** The segment's number in its board's log, from 1. */
  seq: number;
  /** Wall time of the segment's start, UTC milliseconds. */
  startedAtMs: number;
  /** The log's µs timestamp at the segment's start: a record's wall time is `startedAtMs + (us - startUs) / 1000`. */
  startUs: number;
};

export type DataRecord = { type: "data"; dir: LogDirection; us: number; data: Uint8Array };
export type MarkerRecord = { type: "marker"; kind: LogMarkerKind; us: number; detail: string | null };
export type LogRecord = DataRecord | MarkerRecord;

/** A record found in a segment, with the byte offset of its header in the file. */
export type PositionedRecord = { offset: number; size: number; record: LogRecord };

export class LogFormatError extends Error {
  override readonly name = "LogFormatError";
}

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder();

function u64(view: DataView, at: number, value: number): void {
  view.setBigUint64(at, BigInt(value), true);
}

function readU64(view: DataView, at: number): number {
  const value = view.getBigUint64(at, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new LogFormatError("a 64-bit field exceeds 2^53 - 1");
  return Number(value);
}

export function encodeSegmentHeader(header: SegmentHeader): Uint8Array {
  const bytes = new Uint8Array(SEGMENT_HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  bytes.set(SEGMENT_MAGIC, 0);
  bytes[4] = FORMAT_VERSION;
  view.setUint32(8, header.seq, true);
  u64(view, 16, header.startedAtMs);
  u64(view, 24, header.startUs);
  return bytes;
}

/** Reads a segment header; throws a LogFormatError when the bytes are not one of this version. */
export function decodeSegmentHeader(bytes: Uint8Array): SegmentHeader {
  if (bytes.length < SEGMENT_HEADER_BYTES) throw new LogFormatError("the segment is shorter than its header");
  if (!SEGMENT_MAGIC.every((b, i) => bytes[i] === b)) throw new LogFormatError("not a session log segment");
  if (bytes[4] !== FORMAT_VERSION) throw new LogFormatError(`unsupported session log version ${bytes[4]}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, SEGMENT_HEADER_BYTES);
  return { seq: view.getUint32(8, true), startedAtMs: readU64(view, 16), startUs: readU64(view, 24) };
}

function encodeRecord(type: number, code: number, us: number, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(RECORD_HEADER_BYTES + payload.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = type;
  bytes[1] = code;
  view.setUint32(4, payload.length, true);
  u64(view, 8, us);
  bytes.set(payload, RECORD_HEADER_BYTES);
  return bytes;
}

export function encodeData(dir: LogDirection, us: number, data: Uint8Array): Uint8Array {
  return encodeRecord(RECORD_TYPE[dir], 0, us, data);
}

export function encodeMarker(kind: LogMarkerKind, us: number, detail: string | null = null): Uint8Array {
  return encodeRecord(
    RECORD_TYPE.marker,
    MARKER_CODE[kind],
    us,
    detail === null ? new Uint8Array(0) : utf8.encode(detail),
  );
}

/**
 * The records of `bytes`, which start at a record boundary that is `base` bytes into the segment file. Stops at
 * the end, or before a record whose payload is not all there yet (the writer appends while readers read).
 * Records of a type or marker kind this version does not know are skipped. Throws a LogFormatError on a header
 * that cannot be one (non-zero reserved bytes), which is what a cursor into the middle of a record runs into.
 */
export function* decodeRecords(bytes: Uint8Array, base = 0): Generator<PositionedRecord, number> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at + RECORD_HEADER_BYTES <= bytes.length) {
    const type = bytes[at] as number;
    const code = bytes[at + 1] as number;
    if (view.getUint16(at + 2, true) !== 0) throw new LogFormatError(`no record starts at offset ${base + at}`);
    const length = view.getUint32(at + 4, true);
    const size = RECORD_HEADER_BYTES + length;
    if (at + size > bytes.length) return at;
    const us = readU64(view, at + 8);
    const payload = bytes.subarray(at + RECORD_HEADER_BYTES, at + size);
    const offset = base + at;
    at += size;
    if (type === RECORD_TYPE.rx || type === RECORD_TYPE.tx) {
      if (code !== 0) throw new LogFormatError(`no record starts at offset ${offset}`);
      yield { offset, size, record: { type: "data", dir: type === RECORD_TYPE.rx ? "rx" : "tx", us, data: payload } };
    } else if (type === RECORD_TYPE.marker) {
      const kind = MARKER_BY_CODE.get(code);
      if (kind === undefined) continue;
      const detail = length === 0 ? null : utf8Decoder.decode(payload);
      yield { offset, size, record: { type: "marker", kind, us, detail } };
    } else if (type === 0) {
      throw new LogFormatError(`no record starts at offset ${offset}`);
    }
  }
  return at;
}

/**
 * A position in one board's session log: the segment, the byte offset of a record in it (or the segment's end),
 * and how many bytes of that record's payload a previous read already returned. Segment 0 is the start of the log,
 * whatever segments exist.
 */
export type LogPosition = { seq: number; offset: number; skip: number };

export const LOG_START: LogPosition = { seq: 0, offset: 0, skip: 0 };

/**
 * Where an open line of a direction starts, for a `lines` read that held it back: the next read resumes that
 * direction there and every other direction at the cursor's position.
 */
export type LogHolds = Partial<Record<LogDirection, LogPosition>>;

/** Logical end offset. A failed tail occupies its reserved bytes and one position for the indexed gap. */
export function segmentEndOffset(size: number, lostBytes = 0): number {
  if (lostBytes === 0) return Math.max(size, SEGMENT_HEADER_BYTES);
  return Math.max(size + lostBytes, SEGMENT_HEADER_BYTES) + 1;
}

/** A decoded cursor: its position, and the starts of the lines it holds back. */
export type DecodedCursor = { position: LogPosition; holds: LogHolds };

const HOLD_PREFIX: Readonly<Record<LogDirection, string>> = { rx: "r", tx: "t" };

const positionText = (p: LogPosition) => `${p.seq}_${p.offset}${p.skip === 0 ? "" : `_${p.skip}`}`;

/**
 * `c_0` for the start of the log, else `c_<seq>_<offset>`, with `_<skip>` when it is not 0, followed by
 * `-r<seq>_<offset>[_<skip>]` and `-t…` for the lines held back in each direction.
 */
export function encodeCursor(position: LogPosition, holds: LogHolds = {}): LogCursor {
  if (position.seq === 0) return "c_0";
  let cursor = `c_${positionText(position)}`;
  for (const dir of ["rx", "tx"] as const) {
    const hold = holds[dir];
    if (hold !== undefined) cursor += `-${HOLD_PREFIX[dir]}${positionText(hold)}`;
  }
  return cursor;
}

const POSITION = /^([1-9]\d{0,9})_(0|[1-9]\d{0,14})(?:_([1-9]\d{0,14}))?$/;

function decodePosition(text: string): LogPosition | null {
  const match = POSITION.exec(text);
  if (match === null) return null;
  return { seq: Number(match[1]), offset: Number(match[2]), skip: match[3] === undefined ? 0 : Number(match[3]) };
}

/**
 * The position and holds a cursor names, or null when the cursor is not one this server writes. A hold must lie
 * before the position, since it marks bytes before it that were not returned yet.
 */
export function decodeCursor(cursor: string): DecodedCursor | null {
  if (cursor === "c_0") return { position: LOG_START, holds: {} };
  if (!cursor.startsWith("c_")) return null;
  const [main = "", ...rest] = cursor.slice(2).split("-");
  const position = decodePosition(main);
  if (position === null) return null;
  const holds: LogHolds = {};
  for (const part of rest) {
    const dir = part[0] === "r" ? "rx" : part[0] === "t" ? "tx" : null;
    if (dir === null || holds[dir] !== undefined || (dir === "rx" && holds.tx !== undefined)) return null;
    const hold = decodePosition(part.slice(1));
    if (hold === null || comparePositions(hold, position) >= 0) return null;
    holds[dir] = hold;
  }
  return { position, holds };
}

/** Orders two positions: negative when `a` is before `b`. */
export function comparePositions(a: LogPosition, b: LogPosition): number {
  return a.seq - b.seq || a.offset - b.offset || a.skip - b.skip;
}
