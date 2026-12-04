// The index of session log segments (plan KTD7): which segment files a board's log in a lease has, where they
// are, and their anchors. Writers add a row when they start a segment and finish it when they close it; readers
// list it. Kept in the `log_segment` table, or in memory for tests. Documented in
// docs/features/serial-logs-technical.md.

import { and, asc, eq } from "drizzle-orm";
import type { Queryable } from "../db/repository.ts";
import { logSegment } from "../db/schema.ts";

/** One segment of a board's session log in a lease. */
export type Segment = {
  seq: number;
  /** Relative to the data directory, e.g. `logs/<lease>/<board>/000001.log`. */
  path: string;
  /** The server run that wrote it; a segment of another run means the server restarted in between. */
  runId: string;
  startedAt: Date;
  /** The log's µs timestamp at the segment's start. */
  startUs: number;
  /** Null while the segment is written, or when the server stopped without closing it. */
  endedAt: Date | null;
  /** Bytes in the file when it was closed; 0 while it is written. */
  sizeBytes: number;
  loss?: { bytes: number; us: number };
};

export interface SegmentIndex {
  /** The segments of a board's log in a lease, by `seq`. */
  list(leaseId: string, boardId: string): Segment[];
  add(leaseId: string, boardId: string, segment: Segment): void;
  finish(leaseId: string, boardId: string, seq: number, endedAt: Date, sizeBytes: number, loss?: Segment["loss"]): void;
  /** Drops a segment whose file is deleted: a long lease's log past its cap (plan U27). */
  remove(leaseId: string, boardId: string, seq: number): void;
}

/** The index in SQLite's `log_segment`. The lease must exist: a segment row is deleted with its lease. */
export class SqliteSegmentIndex implements SegmentIndex {
  readonly #db: Queryable;

  constructor(db: Queryable) {
    this.#db = db;
  }

  list(leaseId: string, boardId: string): Segment[] {
    return this.#db
      .select()
      .from(logSegment)
      .where(and(eq(logSegment.leaseId, leaseId), eq(logSegment.boardId, boardId)))
      .orderBy(asc(logSegment.seq))
      .all()
      .map((row) => ({
        seq: row.seq,
        path: row.path,
        runId: row.bootId,
        startedAt: row.startedAt,
        startUs: row.startedMonoUs,
        endedAt: row.endedAt,
        sizeBytes: row.sizeBytes,
        ...(row.gapUs !== null && { loss: { bytes: row.lostBytes, us: row.gapUs } }),
      }));
  }

  add(leaseId: string, boardId: string, segment: Segment): void {
    this.#db
      .insert(logSegment)
      .values({
        leaseId,
        boardId,
        seq: segment.seq,
        path: segment.path,
        bootId: segment.runId,
        startedAt: segment.startedAt,
        startedMonoUs: segment.startUs,
        endedAt: segment.endedAt,
        sizeBytes: segment.sizeBytes,
      })
      .run();
  }

  finish(
    leaseId: string,
    boardId: string,
    seq: number,
    endedAt: Date,
    sizeBytes: number,
    loss?: Segment["loss"],
  ): void {
    this.#db
      .update(logSegment)
      .set({ endedAt, sizeBytes, lostBytes: loss?.bytes ?? 0, gapUs: loss?.us ?? null })
      .where(and(eq(logSegment.leaseId, leaseId), eq(logSegment.boardId, boardId), eq(logSegment.seq, seq)))
      .run();
  }

  remove(leaseId: string, boardId: string, seq: number): void {
    this.#db
      .delete(logSegment)
      .where(and(eq(logSegment.leaseId, leaseId), eq(logSegment.boardId, boardId), eq(logSegment.seq, seq)))
      .run();
  }
}

/** The index in memory, for tests and tools that have no database. */
export class MemorySegmentIndex implements SegmentIndex {
  readonly #segments = new Map<string, Segment[]>();

  list(leaseId: string, boardId: string): Segment[] {
    return (this.#segments.get(JSON.stringify([leaseId, boardId])) ?? []).map((s) => ({ ...s }));
  }

  add(leaseId: string, boardId: string, segment: Segment): void {
    const key = JSON.stringify([leaseId, boardId]);
    const list = this.#segments.get(key) ?? [];
    if (list.some((s) => s.seq === segment.seq)) throw new Error(`segment ${segment.seq} already exists`);
    list.push({ ...segment });
    list.sort((a, b) => a.seq - b.seq);
    this.#segments.set(key, list);
  }

  finish(
    leaseId: string,
    boardId: string,
    seq: number,
    endedAt: Date,
    sizeBytes: number,
    loss?: Segment["loss"],
  ): void {
    const segment = this.#segments.get(JSON.stringify([leaseId, boardId]))?.find((s) => s.seq === seq);
    if (segment !== undefined) Object.assign(segment, { endedAt, sizeBytes, ...(loss && { loss }) });
  }

  remove(leaseId: string, boardId: string, seq: number): void {
    const list = this.#segments.get(JSON.stringify([leaseId, boardId]));
    if (list !== undefined) list.splice(0, list.length, ...list.filter((s) => s.seq !== seq));
  }
}
