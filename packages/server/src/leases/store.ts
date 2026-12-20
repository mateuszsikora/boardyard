// The lease engine's reads and writes of boards, leases and tickets (plan U9). Every function takes the
// transaction or database to query, so the engine's commands read and write in one transaction. Documented in
// docs/features/leases-technical.md.

import { type BoardStatus, type Owner, type Selector, SIM_FAMILY, type TicketState } from "@boardyard/shared";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, max, sql } from "drizzle-orm";
import { IDEMPOTENCY_KEY_TTL_MS, type Queryable } from "../db/repository.ts";
import {
  board,
  boardInterface,
  boardSettings,
  idempotencyKey,
  lease,
  leaseItem,
  ticket,
  ticketItem,
} from "../db/schema.ts";
import type { CandidateBoard } from "./allocator.ts";

export type LeaseRow = typeof lease.$inferSelect;
export type TicketRow = typeof ticket.$inferSelect;
export type LeaseItemRow = { position: number; boardId: string; selector: Selector };

/** Ticket states that hold a place in the queue. */
export const QUEUED_STATES = ["waiting", "starving", "allocating"] as const satisfies readonly TicketState[];

/**
 * Every board with its settings, interfaces, current lease, last lease end and the ticket it is reserved for, as the
 * allocator reads them.
 */
export function loadBoards(q: Queryable): CandidateBoard[] {
  const rows = q
    .select({
      id: board.id,
      family: board.family,
      chip: board.chip,
      status: board.status,
      statusDetail: board.statusDetail,
      lastSeenAt: board.lastSeenAt,
      recoverable: board.recoverable,
      needsCleanup: board.needsCleanup,
      tags: boardSettings.tags,
      efuseProtection: boardSettings.efuseProtection,
      excluded: boardSettings.excluded,
    })
    .from(board)
    .leftJoin(boardSettings, eq(boardSettings.boardId, board.id))
    .orderBy(asc(board.id))
    .all();
  const interfaces = new Map<string, { type: CandidateBoard["interfaces"][number]["type"] }[]>();
  for (const row of q
    .select({ boardId: boardInterface.boardId, type: boardInterface.type })
    .from(boardInterface)
    .all()) {
    const list = interfaces.get(row.boardId) ?? [];
    list.push({ type: row.type });
    interfaces.set(row.boardId, list);
  }
  const leases = new Map<string, { id: string; mode: LeaseRow["mode"] }>();
  for (const row of q
    .select({ boardId: leaseItem.boardId, id: lease.id, mode: lease.mode })
    .from(leaseItem)
    .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
    .where(isNull(lease.endedAt))
    .all()) {
    if (row.boardId !== null) leases.set(row.boardId, { id: row.id, mode: row.mode });
  }
  const lastEnded = new Map<string, number>();
  for (const row of q
    .select({ boardId: leaseItem.boardId, endedAt: max(lease.endedAt) })
    .from(leaseItem)
    .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
    .groupBy(leaseItem.boardId)
    .all()) {
    // max() over a timestamp column comes back as the raw integer.
    if (row.boardId !== null && row.endedAt !== null) lastEnded.set(row.boardId, Number(row.endedAt));
  }
  const reserved = reservedBoards(q);
  return rows.map((row) => ({
    id: row.id,
    family: row.family,
    chip: row.chip,
    status: row.status,
    statusDetail: row.statusDetail,
    lastSeenAt: row.lastSeenAt.getTime(),
    recoverable: row.recoverable,
    needsCleanup: row.needsCleanup,
    tags: row.tags ?? [],
    interfaces: row.family === SIM_FAMILY ? [{ type: "uart" as const }] : (interfaces.get(row.id) ?? []),
    capabilities: { efuse_writable: row.efuseProtection === false },
    excluded: row.excluded ?? false,
    lease: leases.get(row.id) ?? null,
    lastLeaseEndedAt: lastEnded.get(row.id) ?? null,
    reservedFor: reserved.get(row.id) ?? null,
  }));
}

/** The boards reserved for a starving ticket (plan U32): the ticket ID by board ID. */
export function reservedBoards(q: Queryable): Map<string, string> {
  const reserved = new Map<string, string>();
  for (const row of q
    .select({ boardId: ticketItem.reservedBoardId, ticketId: ticketItem.ticketId })
    .from(ticketItem)
    .where(isNotNull(ticketItem.reservedBoardId))
    .all()) {
    if (row.boardId !== null) reserved.set(row.boardId, row.ticketId);
  }
  return reserved;
}

/** The board reserved for each item of a ticket, by position; null for an item without one. */
export function ticketReservations(q: Queryable, ticketId: string): (string | null)[] {
  return q
    .select({ boardId: ticketItem.reservedBoardId })
    .from(ticketItem)
    .where(eq(ticketItem.ticketId, ticketId))
    .orderBy(asc(ticketItem.position))
    .all()
    .map((row) => row.boardId);
}

export function getBoardStatus(q: Queryable, boardId: string): BoardStatus | undefined {
  return q.select({ status: board.status }).from(board).where(eq(board.id, boardId)).get()?.status;
}

export function getLease(q: Queryable, leaseId: string): LeaseRow | undefined {
  return q.select().from(lease).where(eq(lease.id, leaseId)).get();
}

export function activeLeases(q: Queryable): LeaseRow[] {
  return q.select().from(lease).where(isNull(lease.endedAt)).orderBy(asc(lease.createdAt), asc(lease.id)).all();
}

/**
 * The leases of `owner` (every owner when undefined), oldest first; `active` filters on whether they ended, and
 * `limit` keeps the newest that many.
 */
export function listLeases(
  q: Queryable,
  owner: Owner | undefined,
  active: boolean | undefined,
  limit?: number,
): LeaseRow[] {
  const conditions = [
    owner === undefined ? undefined : and(eq(lease.ownerKind, owner.kind), eq(lease.ownerName, owner.name)),
    active === undefined ? undefined : active ? isNull(lease.endedAt) : sql`${lease.endedAt} IS NOT NULL`,
  ].filter((c) => c !== undefined);
  if (limit === undefined) {
    return q
      .select()
      .from(lease)
      .where(and(...conditions))
      .orderBy(asc(lease.createdAt), asc(lease.id))
      .all();
  }
  return q
    .select()
    .from(lease)
    .where(and(...conditions))
    .orderBy(desc(lease.createdAt), desc(lease.id))
    .limit(limit)
    .all()
    .reverse();
}

export function leaseItems(q: Queryable, leaseId: string): LeaseItemRow[] {
  return q
    .select({ position: leaseItem.position, boardId: leaseItem.boardId, selector: leaseItem.selector })
    .from(leaseItem)
    .where(eq(leaseItem.leaseId, leaseId))
    .orderBy(asc(leaseItem.position))
    .all()
    .flatMap((row) =>
      row.boardId === null ? [] : [{ position: row.position, boardId: row.boardId, selector: row.selector }],
    );
}

export function getTicket(q: Queryable, ticketId: string): TicketRow | undefined {
  return q.select().from(ticket).where(eq(ticket.id, ticketId)).get();
}

export function ticketSelectors(q: Queryable, ticketId: string): Selector[] {
  return q
    .select({ selector: ticketItem.selector })
    .from(ticketItem)
    .where(eq(ticketItem.ticketId, ticketId))
    .orderBy(asc(ticketItem.position))
    .all()
    .map((row) => row.selector);
}

/** Tickets that hold a place in the queue, oldest first; only those of `owner` when given. */
export function queuedTickets(q: Queryable, owner?: Owner): TicketRow[] {
  return q
    .select()
    .from(ticket)
    .where(
      and(
        inArray(ticket.state, [...QUEUED_STATES]),
        owner === undefined ? undefined : and(eq(ticket.ownerKind, owner.kind), eq(ticket.ownerName, owner.name)),
      ),
    )
    .orderBy(asc(ticket.queueOrder))
    .all();
}

/** 1 for the oldest ticket in the queue; null for a ticket that is not in it. */
export function queuePosition(q: Queryable, row: TicketRow): number | null {
  if (!(QUEUED_STATES as readonly string[]).includes(row.state)) return null;
  const ahead = q
    .select({ n: sql<number>`count(*)` })
    .from(ticket)
    .where(and(inArray(ticket.state, [...QUEUED_STATES]), sql`${ticket.queueOrder} < ${row.queueOrder}`))
    .get();
  return (ahead?.n ?? 0) + 1;
}

/** The queue order a new ticket gets: one more than any ticket ever had. */
export function nextQueueOrder(q: Queryable): number {
  const row = q
    .select({ n: max(ticket.queueOrder) })
    .from(ticket)
    .get();
  return (row?.n ?? 0) + 1;
}

/** Active leases (holds left out) plus queued tickets of `owner`, for the per-token limit. */
export function countHeld(q: Queryable, owner: Owner): { leases: number; tickets: number } {
  const leases = q
    .select({ n: sql<number>`count(*)` })
    .from(lease)
    .where(
      and(
        eq(lease.ownerKind, owner.kind),
        eq(lease.ownerName, owner.name),
        isNull(lease.endedAt),
        sql`${lease.mode} <> 'hold'`,
      ),
    )
    .get();
  const tickets = q
    .select({ n: sql<number>`count(*)` })
    .from(ticket)
    .where(
      and(
        eq(ticket.ownerKind, owner.kind),
        eq(ticket.ownerName, owner.name),
        inArray(ticket.state, [...QUEUED_STATES]),
      ),
    )
    .get();
  return { leases: leases?.n ?? 0, tickets: tickets?.n ?? 0 };
}

/**
 * Boards to clean at startup: `needs_cleanup` set and `cleaning` (a restart cut the cleanup short), or `free`,
 * `powered_off` or `unidentified` (the board came back while its cleanup was pending). Unplugged boards and boards
 * out of the pool (`error`, `tainted`, `unreachable`, `disabled`) wait.
 */
export function boardsNeedingCleanup(q: Queryable): string[] {
  return q
    .select({ id: board.id })
    .from(board)
    .where(
      and(eq(board.needsCleanup, true), inArray(board.status, ["cleaning", "free", "powered_off", "unidentified"])),
    )
    .orderBy(asc(board.id))
    .all()
    .map((row) => row.id);
}

export type IdempotencyKeyRow = typeof idempotencyKey.$inferSelect;

/** The `POST /leases` idempotency key `key` of `owner`, unless it is older than IDEMPOTENCY_KEY_TTL_MS at `now`. */
export function findIdempotencyKey(q: Queryable, owner: Owner, key: string, now: Date): IdempotencyKeyRow | undefined {
  return q
    .select()
    .from(idempotencyKey)
    .where(
      and(
        eq(idempotencyKey.ownerKind, owner.kind),
        eq(idempotencyKey.ownerName, owner.name),
        eq(idempotencyKey.key, key),
        gt(idempotencyKey.createdAt, new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS)),
      ),
    )
    .get();
}

/** Remembers what the request with `key` produced, replacing an expired row of the same key not yet pruned. */
export function rememberIdempotencyKey(
  q: Queryable,
  row: Omit<IdempotencyKeyRow, "ownerKind" | "ownerName"> & { owner: Owner },
): void {
  const { owner, ...values } = row;
  const set = {
    requestHash: values.requestHash,
    leaseId: values.leaseId,
    ticketId: values.ticketId,
    createdAt: values.createdAt,
  };
  q.insert(idempotencyKey)
    .values({ ownerKind: owner.kind, ownerName: owner.name, ...values })
    .onConflictDoUpdate({ target: [idempotencyKey.ownerKind, idempotencyKey.ownerName, idempotencyKey.key], set })
    .run();
}
