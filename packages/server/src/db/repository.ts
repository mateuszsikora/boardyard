// The repository layer the domain core writes through (plan U3, KTD2): synchronous transactions, settings, and
// the retention of events and idempotency keys. Documented in docs/features/server-technical.md.

import { and, eq, isNotNull, lt, max, or } from "drizzle-orm";
import type { Database } from "./client.ts";
import { event, idempotencyKey, setting } from "./schema.ts";

/** Events are kept 30 days, so `GET /events?since=` has a defined horizon. */
export const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The `setting` row holding the highest event ID `pruneEvents` ever deleted: a `GET /events` cursor below it may
 * have lost events after it. An internal value, not a lease setting.
 */
export const EVENTS_PRUNED_THROUGH_KEY = "events.prunedThrough";

/** Idempotency keys of `POST /leases` are remembered 10 minutes (plan KTD11). */
export const IDEMPOTENCY_KEY_TTL_MS = 10 * 60 * 1000;

/** The handle inside a transaction; it has the same query methods as Database. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Anything that can run queries: the database or an open transaction. */
export type Queryable = Database | Transaction;

export class Repository {
  readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /**
   * Runs `work` in one `BEGIN IMMEDIATE` transaction: committed when it returns, rolled back when it throws.
   * `work` must be synchronous, so one transition is applied at a time and nothing else runs on the event loop
   * between its reads and its writes (plan KTD2); a returned promise is refused and rolled back. Only what ran
   * before the first `await` is rolled back: code after it still holds `tx`, and its writes run outside any
   * transaction, in autocommit. The type refuses async `work` for that reason.
   */
  transaction<T>(work: (tx: Transaction) => T extends PromiseLike<unknown> ? never : T): T {
    return this.db.transaction(
      (tx) => {
        const result = work(tx);
        if (typeof (result as { then?: unknown } | null)?.then === "function") {
          // Nobody awaits the promise, so a later rejection would end the process as an unhandled rejection.
          // It is reported as a process warning instead, because its writes may already have been committed.
          Promise.resolve(result).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            process.emitWarning(`Repository.transaction: refused async work failed later: ${message}`);
          });
          throw new TypeError("Repository.transaction: work must be synchronous; it returned a promise.");
        }
        return result;
      },
      { behavior: "immediate" },
    );
  }

  /** The stored value of a setting, or undefined. */
  getSetting(key: string, q: Queryable = this.db): unknown {
    return q.select({ value: setting.value }).from(setting).where(eq(setting.key, key)).get()?.value;
  }

  setSetting(key: string, value: unknown, now: Date, q: Queryable = this.db): void {
    q.insert(setting)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
      .run();
  }

  /**
   * Deletes events older than EVENT_RETENTION_MS. A notification is kept while unread, and until
   * EVENT_RETENTION_MS after it was read. Before deleting, raises EVENTS_PRUNED_THROUGH_KEY to the highest ID it
   * deletes, so a crash in between leaves the mark too high (some cursors refused needlessly) rather than too low.
   * Returns how many rows were deleted.
   */
  pruneEvents(now: Date, q: Queryable = this.db): number {
    const horizon = new Date(now.getTime() - EVENT_RETENTION_MS);
    const expired = and(
      lt(event.at, horizon),
      or(eq(event.notification, false), and(isNotNull(event.readAt), lt(event.readAt, horizon))),
    );
    const highest = q
      .select({ id: max(event.id) })
      .from(event)
      .where(expired)
      .get()?.id;
    if (highest === null || highest === undefined) return 0;
    if (highest > this.eventsPrunedThrough(q)) this.setSetting(EVENTS_PRUNED_THROUGH_KEY, highest, now, q);
    return q.delete(event).where(expired).run().changes;
  }

  /** The highest event ID `pruneEvents` deleted, 0 before it deleted any. */
  eventsPrunedThrough(q: Queryable = this.db): number {
    const value = this.getSetting(EVENTS_PRUNED_THROUGH_KEY, q);
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
  }

  /** Deletes idempotency keys older than IDEMPOTENCY_KEY_TTL_MS. Returns how many rows were deleted. */
  pruneIdempotencyKeys(now: Date, q: Queryable = this.db): number {
    const horizon = new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS);
    return q.delete(idempotencyKey).where(lt(idempotencyKey.createdAt, horizon)).run().changes;
  }
}
