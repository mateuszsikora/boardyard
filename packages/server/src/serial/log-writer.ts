// The writer of one board's session log in a lease (plan U8, KTD7): timestamps every chunk with the log's µs
// clock, appends records to the current segment in batches, rotates segments by size, indexes them, marks a
// server restart at the start of the first segment of a new run, stops recording with gap markers while the
// disk guard says space is low, and keeps a long lease's log under its cap by deleting the oldest segments except
// the first (plan U27). Documented in docs/features/serial-logs-technical.md.

import { mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { LogCursor, LogDirection, LogMarkerKind } from "@boardyard/shared";
import type { Clock, TimeoutHandle } from "../clock.ts";
import {
  decodeRecords,
  encodeCursor,
  encodeData,
  encodeMarker,
  encodeSegmentHeader,
  SEGMENT_HEADER_BYTES,
  segmentEndOffset,
} from "./log-format.ts";
import type { Segment, SegmentIndex } from "./segment-index.ts";

/** A segment is closed and the next one started once a record would take it past this size. */
export const SEGMENT_BYTES = 16 * 1024 * 1024;
/** How long records wait in memory before they are written. */
export const FLUSH_INTERVAL_MS = 100;
/** Records waiting in memory beyond this size are written at once. */
export const FLUSH_BYTES = 256 * 1024;

/** The detail of the marker at the start of the first segment a restarted server writes. */
export const RESTART_DETAIL = "server restarted; what the board sent while it was down was not recorded";

/** The directory of a board's log in a lease, relative to the data directory. */
export function logDirectory(leaseId: string, boardId: string): string {
  return join("logs", leaseId, boardId);
}

/** The file name of segment `seq`: `000001.log`. */
export function segmentFileName(seq: number): string {
  return `${String(seq).padStart(6, "0")}.log`;
}

export type SessionLogOptions = {
  /** The data directory; logs go to `<dataDir>/logs/<lease>/<board>/`. */
  dataDir: string;
  index: SegmentIndex;
  leaseId: string;
  boardId: string;
  clock: Clock;
  /** Identifies this server run; a log whose last segment has another one gets a restart marker. */
  runId: string;
  segmentBytes?: number;
  flushIntervalMs?: number;
  /**
   * The cap of this log in bytes, read after every segment that closes (a long lease's, plan U27): past it, the
   * oldest closed segments except the first are deleted. No cap when absent.
   */
  maxBytes?: () => number;
  /** Failed writes, which have no caller to throw to. */
  onError?: (error: unknown) => void;
};

type OpenSegment = {
  seq: number;
  path: string;
  /** Bytes of the segment, written or waiting. */
  size: number;
  written: number;
  lostBytes: number;
  lastUs: number;
  pending: Uint8Array[];
  pendingBytes: number;
  handle: ReturnType<typeof open>;
  /** True once the next segment started: this one is closed after its last write. */
  done: boolean;
  closedAt?: Date;
};

/** The µs timestamp of the last record of a segment file, or null when it has none (or is missing). */
async function lastRecordUs(path: string, confirmedSize?: number): Promise<{ us: number | null; size: number }> {
  let bytes: Uint8Array;
  try {
    bytes = (await readFile(path)).subarray(0, confirmedSize);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { us: null, size: 0 };
    throw error;
  }
  let us: number | null = null;
  let size = Math.min(bytes.length, SEGMENT_HEADER_BYTES);
  try {
    const records = decodeRecords(bytes.subarray(SEGMENT_HEADER_BYTES));
    let next = records.next();
    while (!next.done) {
      const { record, offset, size: recordSize } = next.value;
      us = record.us;
      size = SEGMENT_HEADER_BYTES + offset + recordSize;
      next = records.next();
    }
    if (bytes.length >= SEGMENT_HEADER_BYTES) size = SEGMENT_HEADER_BYTES + next.value;
  } catch {
    // A damaged tail: the records before it count.
  }
  return { us, size };
}

/**
 * Opens the session log of `boardId` in `leaseId` for writing, in a new segment after the existing ones. When the
 * server stopped during rotation, finish each outstanding index row from its file. On a new server run the
 * log clock continues from the last segment and a `restart` marker starts the
 * new segment (plan R7).
 */
export async function openSessionLog(options: SessionLogOptions): Promise<SessionLogWriter> {
  const relativeDir = logDirectory(options.leaseId, options.boardId);
  await mkdir(join(options.dataDir, relativeDir), { recursive: true });
  const existing = options.index.list(options.leaseId, options.boardId);
  const last = existing.at(-1);
  let startUs = 0;
  let restart = false;
  for (const segment of existing) {
    if (segment.endedAt !== null && segment !== last) continue;
    const found = segment.loss
      ? { us: segment.loss.us, size: segment.sizeBytes }
      : await lastRecordUs(
          join(options.dataDir, segment.path),
          segment.endedAt === null ? undefined : segment.sizeBytes,
        );
    const lastUs = found.us ?? segment.startUs;
    if (segment.endedAt === null) {
      const endedAt = new Date(segment.startedAt.getTime() + Math.floor((lastUs - segment.startUs) / 1000));
      options.index.finish(options.leaseId, options.boardId, segment.seq, endedAt, found.size);
    }
    if (segment === last) {
      const elapsedUs = Math.round((options.clock.now().getTime() - segment.startedAt.getTime()) * 1000);
      startUs = Math.max(lastUs, segment.startUs + elapsedUs);
      restart = segment.runId !== options.runId;
    }
  }
  const closed = options.index
    .list(options.leaseId, options.boardId)
    .map((segment) => ({ seq: segment.seq, path: segment.path, size: segment.sizeBytes }));
  const writer = new SessionLogWriter(options, relativeDir, (last?.seq ?? 0) + 1, startUs, closed);
  if (restart) writer.mark("restart", RESTART_DETAIL);
  return writer;
}

/** Writes one board's session log in a lease. Get one with `openSessionLog`. */
export class SessionLogWriter {
  readonly leaseId: string;
  readonly boardId: string;
  readonly #options: SessionLogOptions;
  readonly #relativeDir: string;
  readonly #segmentBytes: number;
  readonly #flushIntervalMs: number;
  /** The log's µs at `#monoAnchor` (milliseconds on the monotonic clock). */
  readonly #startUs: number;
  readonly #monoAnchor: number;
  #lastUs: number;
  /** Segments with writes or a close outstanding, oldest first; the last one is the current segment. */
  readonly #open: OpenSegment[] = [];
  #current: OpenSegment;
  #timer: TimeoutHandle | undefined;
  #chain: Promise<void> = Promise.resolve();
  #paused = false;
  #dropped = 0;
  /** Encoded records discarded while the index refused a new segment. */
  #rotationLoss = 0;
  #closed = false;
  /** The segments the cap deleted so far: always those right after the first (plan U27). */
  #trimmed: { from: number; to: number; bytes: number | null } | undefined;
  /** The closed segments in the index, oldest first, for the cap (`maxBytes`). */
  readonly #finished: { seq: number; path: string; size: number }[];

  constructor(
    options: SessionLogOptions,
    relativeDir: string,
    firstSeq: number,
    startUs: number,
    finished: { seq: number; path: string; size: number }[] = [],
  ) {
    this.#finished = finished;
    // An earlier run of the server may have deleted segments already: the gap after the first segment in the index.
    // Their sizes are gone with them.
    const [first, second] = finished;
    if (first !== undefined && second !== undefined && second.seq > first.seq + 1) {
      this.#trimmed = { from: first.seq + 1, to: second.seq - 1, bytes: null };
    }
    this.leaseId = options.leaseId;
    this.boardId = options.boardId;
    this.#options = options;
    this.#relativeDir = relativeDir;
    this.#segmentBytes = options.segmentBytes ?? SEGMENT_BYTES;
    this.#flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS;
    this.#startUs = startUs;
    this.#lastUs = startUs;
    this.#monoAnchor = options.clock.monotonic();
    this.#current = this.#startSegment(firstSeq, startUs);
  }

  /** The log's clock now: µs since the start of this board's session log, never going back. */
  now(): number {
    const us = this.#startUs + Math.round((this.#options.clock.monotonic() - this.#monoAnchor) * 1000);
    this.#lastUs = Math.max(this.#lastUs, us);
    return this.#lastUs;
  }

  /** The end of the log: a read from it returns what is written after this call. */
  cursor(): LogCursor {
    return encodeCursor({
      seq: this.#current.seq,
      offset: segmentEndOffset(this.#current.size, this.#current.lostBytes),
      skip: 0,
    });
  }

  /** True while the disk guard has stopped recording. */
  get paused(): boolean {
    return this.#paused;
  }

  /** Bytes not recorded because recording was stopped, since the last resume. */
  get droppedBytes(): number {
    return this.#dropped;
  }

  /** Records bytes from the board (`rx`) or toward it (`tx`). Dropped and counted while recording is stopped. */
  write(dir: LogDirection, data: Uint8Array): void {
    if (this.#closed || data.length === 0) return;
    if (this.#paused) {
      this.#dropped += data.length;
      return;
    }
    this.#append(encodeData(dir, this.now(), data));
  }

  /** Records a marker. Markers are written even while recording is stopped: they are what explains the gap. */
  mark(kind: LogMarkerKind, detail: string | null = null): void {
    if (this.#closed) return;
    this.#append(encodeMarker(kind, this.now(), detail));
  }

  /** Stops recording data, with a `gap` marker saying why. Does nothing while stopped already. */
  pause(detail: string): void {
    if (this.#paused || this.#closed) return;
    this.mark("gap", detail);
    this.#paused = true;
    this.#dropped = 0;
  }

  /** Records data again, with a `gap` marker saying why and how many bytes were not recorded. */
  resume(detail: string): void {
    if (!this.#paused || this.#closed) return;
    this.#paused = false;
    this.mark("gap", `${detail}; ${this.#dropped} bytes were not recorded`);
    this.#dropped = 0;
  }

  /** Writes what waits in memory; resolves once it is in the files. */
  flush(): Promise<void> {
    if (this.#timer !== undefined) {
      this.#options.clock.clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const flush = this.#chain.then(() => this.#drain());
    // Report background failures and let the next flush retry. Explicit callers still receive the error.
    this.#chain = flush.catch((error: unknown) => this.#options.onError?.(error));
    return flush;
  }

  /** Writes what is left, closes the files and finishes the last segment in the index. Runs once. */
  async close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#current.done = true;
    }
    // Lease end may be the last call on this writer. Retry a transient index failure once here.
    try {
      await this.flush().catch(() => this.flush());
    } finally {
      // In the chain, so a flush() meanwhile does not write the same records again.
      this.#chain = this.#chain.then(() => this.#releaseFiles());
      await this.#chain;
    }
  }

  /**
   * Writes and closes the files the last drain left open: an index that failed twice stops it before the segments after
   * the refused one. Nobody else closes them, and Node 26 throws an uncaught error, which ends the server, when it
   * garbage-collects an open FileHandle. Their index rows stay unfinished until another flush, or until the log is
   * opened again; a read of an unfinished segment goes by the size of its file.
   */
  async #releaseFiles(): Promise<void> {
    for (const segment of this.#open) {
      if (segment.closedAt !== undefined) continue;
      const handle = await segment.handle.catch(() => null);
      if (handle === null) continue;
      try {
        const data = Buffer.concat(segment.pending);
        await handle.appendFile(data);
        segment.written += data.byteLength;
        segment.pending = [];
        segment.pendingBytes = 0;
      } catch (error) {
        this.#options.onError?.(error);
      } finally {
        await handle.close().catch(() => {});
      }
    }
  }

  #startSegment(seq: number, startUs: number): OpenSegment {
    const relativePath = join(this.#relativeDir, segmentFileName(seq));
    const startedAt = this.#options.clock.now();
    const segment: Segment = {
      seq,
      path: relativePath,
      runId: this.#options.runId,
      startedAt,
      startUs,
      endedAt: null,
      sizeBytes: 0,
    };
    this.#options.index.add(this.leaseId, this.boardId, segment);
    const header = encodeSegmentHeader({ seq, startedAtMs: startedAt.getTime(), startUs });
    const handle = open(join(this.#options.dataDir, relativePath), "a");
    // A failed open is reported by the write that awaits it; this keeps it from being an unhandled rejection.
    handle.catch(() => {});
    const opened: OpenSegment = {
      seq,
      path: relativePath,
      size: header.length,
      written: 0,
      lostBytes: 0,
      lastUs: startUs,
      pending: [header],
      pendingBytes: header.length,
      handle,
      done: false,
    };
    this.#open.push(opened);
    return opened;
  }

  #rotate(startUs = this.#lastUs): void {
    const previous = this.#current;
    previous.done = true;
    this.#current = this.#startSegment(previous.seq + 1, startUs);
    if (this.#rotationLoss > 0) {
      const detail = `segment index unavailable; ${this.#rotationLoss} encoded bytes were lost`;
      this.#queue(encodeMarker("gap", this.#lastUs, detail));
      this.#rotationLoss = 0;
    }
    this.#current.done = this.#closed;
  }

  #queue(record: Uint8Array): void {
    const segment = this.#current;
    segment.lastUs = this.#lastUs;
    segment.pending.push(record);
    segment.pendingBytes += record.length;
    segment.size += record.length;
  }

  #append(record: Uint8Array): void {
    const previous = this.#current;
    try {
      if (this.#rotationLoss > 0) this.#rotate();
      const segment = this.#current;
      if (segment.done || (segment.size > SEGMENT_HEADER_BYTES && segment.size + record.length > this.#segmentBytes)) {
        this.#rotate();
      }
    } catch (error) {
      this.#rotationLoss += record.length;
      this.#options.onError?.(error);
      this.#scheduleFlush();
      return;
    }
    this.#queue(record);
    if (this.#current !== previous || this.#current.pendingBytes >= FLUSH_BYTES) void this.flush();
    else this.#scheduleFlush();
  }

  #scheduleFlush(): void {
    if (this.#timer === undefined) {
      this.#timer = this.#options.clock.setTimeout(() => {
        this.#timer = undefined;
        void this.flush();
      }, this.#flushIntervalMs);
    }
  }

  async #drain(): Promise<void> {
    while (this.#open.length > 0 || this.#rotationLoss > 0) {
      // Flush or lease end may be the first chance to publish the gap, even with no further serial data.
      if (this.#open.length === 0) this.#rotate(this.now());
      const segment = this.#open[0] as OpenSegment;
      if (segment.closedAt === undefined) {
        try {
          const handle = await segment.handle;
          while (segment.pending.length > 0) {
            const chunks = segment.pending;
            segment.pending = [];
            segment.pendingBytes = 0;
            const data = chunks.length === 1 ? (chunks[0] as Uint8Array) : Buffer.concat(chunks);
            let offset = 0;
            while (offset < data.byteLength) {
              const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset);
              if (bytesWritten === 0) throw new Error("session log write made no progress");
              offset += bytesWritten;
            }
            segment.written += data.byteLength;
          }
          if (!segment.done) return;
          await handle.close();
        } catch (error) {
          segment.pending = [];
          segment.pendingBytes = 0;
          segment.done = true;
          segment.lostBytes = segment.size - segment.written;
          segment.size = segment.written;
          const handle = await segment.handle.catch(() => null);
          if (handle) {
            await handle.truncate(segment.written).catch(() => {});
            await handle.close().catch(() => {});
          }
          this.#options.onError?.(error);
        }
        segment.closedAt = this.#options.clock.now();
      }
      this.#options.index.finish(
        this.leaseId,
        this.boardId,
        segment.seq,
        segment.closedAt,
        segment.written,
        segment.lostBytes ? { bytes: segment.lostBytes, us: segment.lastUs } : undefined,
      );
      this.#open.shift();
      this.#finished.push({ seq: segment.seq, path: segment.path, size: segment.written });
      await this.#trim();
    }
  }

  /**
   * Keeps the log under `maxBytes` (plan U27): while the closed segments and the current one pass it, deletes the
   * oldest closed segment after the first, which holds the start of the test, from the index and the disk. A `gap`
   * marker in the current segment then says which segments are gone so far, those of earlier server runs included:
   * they are always the ones right after the first. Their total size is in it while this run deleted them all. The
   * marker never starts a segment of its own, so it cannot make the log rotate and trim again. The newest segment, the
   * one being written or after the close the last one, is never deleted.
   */
  async #trim(): Promise<void> {
    const max = this.#options.maxBytes?.();
    if (max === undefined) return;
    // After the close, the current segment is among the finished ones.
    const current = this.#finished.at(-1)?.seq === this.#current.seq ? 0 : this.#current.size;
    let total = this.#finished.reduce((sum, segment) => sum + segment.size, 0) + current;
    let deleted = false;
    // The first segment stays, and so does the newest: the current one, or after the close the last finished one.
    const keep = current === 0 ? 2 : 1;
    while (total > max && this.#finished.length > keep) {
      const victim = this.#finished[1] as { seq: number; path: string; size: number };
      this.#options.index.remove(this.leaseId, this.boardId, victim.seq);
      this.#finished.splice(1, 1);
      await rm(join(this.#options.dataDir, victim.path), { force: true });
      this.#trimmed = {
        from: this.#trimmed?.from ?? victim.seq,
        to: victim.seq,
        bytes:
          this.#trimmed === undefined
            ? victim.size
            : this.#trimmed.bytes === null
              ? null
              : this.#trimmed.bytes + victim.size,
      };
      deleted = true;
      total -= victim.size;
    }
    if (!deleted || this.#closed || this.#current.done || this.#trimmed === undefined) return;
    const { from, to, bytes } = this.#trimmed;
    const which = from === to ? `segment ${from}` : `segments ${from} to ${to}`;
    this.#queue(
      encodeMarker(
        "gap",
        this.now(),
        `log cap of ${max} bytes reached; ${which}${bytes === null ? "" : ` (${bytes} bytes)`} deleted, the first segment kept`,
      ),
    );
  }
}
