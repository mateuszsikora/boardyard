// The event store behind `GET /events?since=` and `WS /events` (plan U11): the `event` table the scheduler writes
// in each command's transaction (docs/decisions/leases.md), read after a cursor, with the rule of who sees which
// event. Documented in docs/features/api-technical.md.

import { BoardyardError, type EventList, type FarmEvent, type Owner } from "@boardyard/shared";
import { and, asc, desc, eq, gt, isNotNull, isNull, max, or, type SQL } from "drizzle-orm";
import type { Queryable, Repository } from "../db/repository.ts";
import { event, lease, ticket } from "../db/schema.ts";
import type { EventColumns } from "../leases/scheduler.ts";

/**
 * Who reads events. `everything`: every event (a principal with owner scope). Otherwise the events of `owner`'s
 * own leases and tickets, and the events that name neither a lease nor a ticket (board status, added, removed).
 */
export type EventViewer = { owner: Owner; everything: boolean };

/**
 * Whom an event is for: `null` for everyone (it names no lease and no ticket), the owner of the lease it names,
 * else the owner of the ticket it names, or `"nobody"` when that lease or ticket is unknown, so only `everything`
 * viewers see it.
 */
export type EventAudience = Owner | null | "nobody";

/** The audience of an event from its row's columns, by the same rule `readEvents` applies in SQL. */
export function eventAudience(q: Queryable, columns: EventColumns): EventAudience {
  if (columns.leaseId !== null) {
    const row = q
      .select({ kind: lease.ownerKind, name: lease.ownerName })
      .from(lease)
      .where(eq(lease.id, columns.leaseId))
      .get();
    return row === undefined ? "nobody" : row;
  }
  if (columns.ticketId !== null) {
    const row = q
      .select({ kind: ticket.ownerKind, name: ticket.ownerName })
      .from(ticket)
      .where(eq(ticket.id, columns.ticketId))
      .get();
    return row === undefined ? "nobody" : row;
  }
  return null;
}

export function canSee(viewer: EventViewer, audience: EventAudience): boolean {
  if (viewer.everything || audience === null) return true;
  return audience !== "nobody" && audience.kind === viewer.owner.kind && audience.name === viewer.owner.name;
}

/** The SQL form of `canSee`, over `event` left-joined with `lease` and `ticket` on the event's columns. */
function visibleTo(viewer: EventViewer): SQL | undefined {
  if (viewer.everything) return undefined;
  const { kind, name } = viewer.owner;
  return or(
    and(isNull(event.leaseId), isNull(event.ticketId)),
    and(isNotNull(event.leaseId), eq(lease.ownerKind, kind), eq(lease.ownerName, name)),
    and(isNull(event.leaseId), isNotNull(event.ticketId), eq(ticket.ownerKind, kind), eq(ticket.ownerName, name)),
  );
}

/** An event row as `GET /events` and subscribers see it. */
export function eventFromRow(row: typeof event.$inferSelect): FarmEvent {
  return {
    id: String(row.id),
    type: row.type,
    at: row.at.toISOString(),
    level: row.level,
    data: row.data,
  } as FarmEvent;
}

/**
 * The `cursor_expired` answer to a `since` after which events may be missing: it is below the highest event ID
 * pruning deleted (events are kept EVENT_RETENTION_MS, 30 days), or it names no event this store ever kept (a
 * cursor from another server's store, or no event ID at all).
 */
export function cursorExpired(since: string): BoardyardError {
  return new BoardyardError("cursor_expired", {
    message: `Event ${since} is no longer kept (events are kept 30 days), or it is not from this server.`,
    details: { since },
  });
}

/**
 * `GET /events`: the events `viewer` may see after `since`, oldest first, at most `limit`. Without `since` it reads
 * after the highest pruned ID (from the oldest stored event while nothing was pruned): below that mark the stream
 * has gaps, and kept notifications there would hand out a cursor the next read refuses. `cursor` is the ID of the
 * last event returned; when none is, it is `since`, or without `since` the newest stored event or the mark,
 * whichever is higher, so a viewer who sees nothing yet still starts from now next time, and a cursor this function
 * answers is never below the mark; null only while no event was ever stored. With `newest` it reads the last `limit`
 * events above the mark instead of the first, still oldest first, so `cursor` is where the stream stands now.
 *
 * `since` is checked against `Repository.eventsPrunedThrough`, the highest ID pruning deleted: below it, events
 * after `since` may be gone, so it is `cursor_expired`; equal to it, nothing after it was deleted (pruning deletes
 * no ID above the mark), so it holds although its own row is gone; above it, it must name a stored event, since
 * IDs above the mark are never deleted, and one that names none is `cursor_expired` too.
 */
export function readEvents(
  repo: Repository,
  viewer: EventViewer,
  query: { since?: string; limit: number; newest?: boolean },
): EventList {
  const q = repo.db;
  const prunedThrough = repo.eventsPrunedThrough(q);
  let after = prunedThrough;
  if (query.since !== undefined) {
    const id = /^[1-9]\d{0,15}$/.test(query.since) ? Number(query.since) : Number.NaN;
    const valid =
      Number.isSafeInteger(id) &&
      (id === prunedThrough ||
        (id > prunedThrough && q.select({ id: event.id }).from(event).where(eq(event.id, id)).get() !== undefined));
    if (!valid) throw cursorExpired(query.since);
    after = id;
  }
  const rows = q
    .select({ event })
    .from(event)
    .leftJoin(lease, eq(lease.id, event.leaseId))
    .leftJoin(ticket, eq(ticket.id, event.ticketId))
    .where(and(gt(event.id, after), visibleTo(viewer)))
    .orderBy(query.newest ? desc(event.id) : asc(event.id))
    .limit(query.limit)
    .all();
  if (query.newest) rows.reverse();
  const events = rows.map((row) => eventFromRow(row.event));
  const last = events.at(-1)?.id ?? query.since;
  if (last !== undefined) return { events, cursor: last };
  const newest = Math.max(newestEventId(q) ?? 0, prunedThrough);
  return { events, cursor: newest > 0 ? String(newest) : null };
}

/** The ID of the newest stored event, or undefined while there is none. */
function newestEventId(q: Queryable): number | undefined {
  const row = q
    .select({ id: max(event.id) })
    .from(event)
    .get();
  return row?.id === null || row?.id === undefined ? undefined : row.id;
}
