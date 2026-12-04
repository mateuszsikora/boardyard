// The owner's notifications (docs/spec.md, "Notifications"; plan U28, R27): a filtered view over the event store,
// the rows a command emitted with `notification: true`, with a read flag. A repeat of the same event for the same
// board or host within an hour of the last one adds to the count of the unread notification instead of adding a
// new one. Documented in docs/features/api-technical.md.

import {
  BoardyardError,
  type EventType,
  type LeaseEndReason,
  type LeaseMode,
  type Notification,
  type NotificationList,
} from "@boardyard/shared";
import { and, count, desc, eq, gte, isNull, sql } from "drizzle-orm";
import type { Queryable, Transaction } from "../db/repository.ts";
import { event } from "../db/schema.ts";

/** A repeat this long after the last occurrence of an unread notification still adds to its count. */
export const NOTIFICATION_REPEAT_WINDOW_MS = 60 * 60 * 1000;

/** What `recordNotification` needs of the event being stored. */
export type NotificationInput = {
  type: EventType;
  data: unknown;
  boardId: string | null;
};

/**
 * What of an event's data its notification's text is built from (notificationText), so two events with the same key
 * always read the same and a repeat counted on the first never hides another cause: the status with the unavailable
 * reason of `board.status` (`flash_worn`, the instruction for the interface), the kind and message of
 * `board.flash_health`, the lease, reason and detail of `lease.ended`, the kind and threshold of `server.host_health`
 * (its text keeps the first reading), the version of `server.new_version`, and the message of any other event.
 */
function discriminator(type: string, data: Record<string, unknown>): unknown {
  switch (type) {
    case "board.status": {
      const reason = data.unavailableReason as { code?: unknown; message?: unknown } | null | undefined;
      return [data.status, reason?.code ?? null, reason?.message ?? null];
    }
    case "board.flash_health":
      return [data.kind, data.message];
    case "server.host_health":
      return [data.kind, data.threshold];
    case "lease.ended": {
      const end = (data.end ?? {}) as { reason?: unknown; detail?: unknown };
      return [data.leaseId, end.reason ?? null, end.detail ?? null];
    }
    case "server.new_version":
      return data.version;
    default:
      return data.message ?? null;
  }
}

/** The key two events share when they are the same notification: type, board, and the discriminator. */
export function notificationKey(input: NotificationInput): string {
  const data = (input.data ?? {}) as Record<string, unknown>;
  return JSON.stringify([input.type, input.boardId, discriminator(input.type, data) ?? null]);
}

/**
 * Called in the transaction that stores a notification event. When an unread notification with the same key last
 * happened within NOTIFICATION_REPEAT_WINDOW_MS, adds one to its count, moves its `lastAt` to `now`, and returns
 * null: the new event row is stored as a plain event. Otherwise returns the key, and the row is a new notification.
 */
export function recordNotification(tx: Transaction, now: Date, input: NotificationInput): string | null {
  const key = notificationKey(input);
  const since = new Date(now.getTime() - NOTIFICATION_REPEAT_WINDOW_MS);
  const repeated = tx
    .select({ id: event.id })
    .from(event)
    .where(
      and(
        eq(event.notification, true),
        eq(event.notificationKey, key),
        isNull(event.readAt),
        gte(sql`coalesce(${event.notificationLastAt}, ${event.at})`, since.getTime()),
      ),
    )
    .orderBy(desc(event.id))
    .limit(1)
    .get();
  if (repeated === undefined) return key;
  tx.update(event)
    .set({ notificationCount: sql`${event.notificationCount} + 1`, notificationLastAt: now })
    .where(eq(event.id, repeated.id))
    .run();
  return null;
}

/**
 * Whether a board's `error`, `tainted` or `unreachable` status is a notification. Not when the status detail says
 * another notification of the same incident already names the cause, so one incident is one item: `flash_worn`
 * (the `board.flash_health` `flash_worn` of the deep test) and POWER_CYCLE_FAILED (the `lease.ended` of the lease
 * whose power cycle failed).
 */
export function boardStatusNotifies(detail: string | null): boolean {
  return detail !== "flash_worn" && detail !== POWER_CYCLE_FAILED;
}

/** Board-caused ends: the board was unplugged, replaced in its slot, or failed (also after a power cycle). */
const BOARD_ENDS: ReadonlySet<LeaseEndReason> = new Set(["board_removed", "board_replaced", "board_error"]);

/**
 * Whether a lease's end is a notification: an end its board caused, and the end of a long lease that nobody chose
 * (it expired), which the owner may have been waiting on. A release or the owner's force release is not.
 */
export function leaseEndNotifies(reason: LeaseEndReason, mode: LeaseMode): boolean {
  if (BOARD_ENDS.has(reason)) return true;
  return mode === "long" && reason !== "released" && reason !== "revoked_by_user";
}

const LONG_END_TEXT: Partial<Record<LeaseEndReason, string>> = {
  expired_until: "its end time passed",
  expired_idle: "it was not claimed in time",
  expired_max: "it reached its longest duration",
  server_restart: "its board did not come back after a server restart",
};

type Row = Pick<typeof event.$inferSelect, "type" | "data" | "boardId" | "leaseId">;

/** The text of a notification, for people, e.g. `c6-a1b2c3: tainted, eFuse changed after a lease`. */
export function notificationText(row: Row): string {
  const data = row.data as Record<string, unknown>;
  const board = row.boardId ?? (typeof data.boardId === "string" ? data.boardId : "A board");
  const message = typeof data.message === "string" ? data.message : undefined;
  switch (row.type) {
    case "board.status": {
      const reason = data.unavailableReason as { code?: string; message?: string } | null | undefined;
      if (data.status === "tainted") return `${board}: tainted, eFuse changed after a lease`;
      if (data.status === "error") return `${board}: error, out of the pool after a failed check`;
      if (data.status === "unreachable") return `${board}: unreachable. ${reason?.message ?? ""}`.trim();
      return `${board}: ${String(data.status)}`;
    }
    case "board.flash_health":
      return `${board}: ${message ?? String(data.kind)}`;
    case "lease.ended": {
      const end = (data.end ?? {}) as { reason?: LeaseEndReason; detail?: string | null; boardId?: string | null };
      const lease = row.leaseId ?? String(data.leaseId);
      const endBoard = end.boardId ?? row.boardId;
      if (end.reason === "board_removed") return `${endBoard}: unplugged during lease ${lease}, which ended`;
      if (end.reason === "board_replaced") {
        return `${endBoard}: another board appeared in its slot during lease ${lease}, which ended`;
      }
      if (end.reason === "board_error" && end.detail === POWER_CYCLE_FAILED) {
        return `${endBoard}: did not come back after a power cycle; lease ${lease} ended`;
      }
      if (end.reason === "board_error") return `${endBoard}: failed during lease ${lease}, which ended`;
      const why = end.reason === undefined ? undefined : LONG_END_TEXT[end.reason];
      return `Long lease ${lease} ended${why === undefined ? ` (${String(end.reason)})` : `: ${why}`}`;
    }
    default:
      return message ?? row.type;
  }
}

/**
 * The `lease.ended` detail of a `board_error` end whose board failed a power cycle under the lease: it did not
 * come back after power returned, or the switch failed (power/service.ts). Also the status detail of the board's
 * `error` then, whose `board.status` is no notification (boardStatusNotifies).
 */
export const POWER_CYCLE_FAILED = "power_cycle_failed";

/** When a notification last happened: its own time, or the last repeat's. */
const lastAt = sql<number>`coalesce(${event.notificationLastAt}, ${event.at})`;

function notificationOf(row: typeof event.$inferSelect): Notification {
  const data = row.data as Record<string, unknown>;
  return {
    id: String(row.id),
    type: row.type,
    level: row.level,
    text: notificationText(row),
    at: row.at.toISOString(),
    lastAt: (row.notificationLastAt ?? row.at).toISOString(),
    count: row.notificationCount,
    read: row.readAt !== null,
    boardId: row.boardId,
    leaseId: row.leaseId,
    url: row.type === "server.new_version" && typeof data.url === "string" ? data.url : null,
  };
}

/** How many notifications are unread: the counter of the UI's icon. */
export function unreadNotifications(q: Queryable): number {
  return (
    q
      .select({ n: count() })
      .from(event)
      .where(and(eq(event.notification, true), isNull(event.readAt)))
      .get()?.n ?? 0
  );
}

/** `GET /notifications`: the newest `limit` notifications by when they last happened, with the totals. */
export function listNotifications(q: Queryable, limit: number): NotificationList {
  const rows = q
    .select()
    .from(event)
    .where(eq(event.notification, true))
    .orderBy(desc(lastAt), desc(event.id))
    .limit(limit)
    .all();
  const total = q.select({ n: count() }).from(event).where(eq(event.notification, true)).get()?.n ?? 0;
  return { notifications: rows.map(notificationOf), total, unread: unreadNotifications(q) };
}

/**
 * Marks notification `id` read at `now` (once: a second call keeps the first time) and answers it, with `marked` true
 * when it was unread; `not_found` for no such one.
 */
export function markNotificationRead(
  q: Queryable,
  id: string,
  now: Date,
): { notification: Notification; marked: boolean } {
  const eventId = /^[1-9]\d{0,15}$/.test(id) ? Number(id) : Number.NaN;
  const missing = () => new BoardyardError("not_found", { message: `No notification ${id}.` });
  if (!Number.isSafeInteger(eventId)) throw missing();
  const where = and(eq(event.id, eventId), eq(event.notification, true));
  const marked = q
    .update(event)
    .set({ readAt: now })
    .where(and(where, isNull(event.readAt)))
    .run().changes;
  const row = q.select().from(event).where(where).get();
  if (row === undefined) throw missing();
  return { notification: notificationOf(row), marked: marked > 0 };
}

/** Marks every unread notification read at `now`; returns how many it marked. */
export function markAllNotificationsRead(q: Queryable, now: Date): number {
  return q
    .update(event)
    .set({ readAt: now })
    .where(and(eq(event.notification, true), isNull(event.readAt)))
    .run().changes;
}
