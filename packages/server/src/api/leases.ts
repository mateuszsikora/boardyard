// The agent's lease routes (docs/spec.md, "API"; plan U11, plan R5, plan R22, plan KTD11): request a lease
// (idempotent with `Idempotency-Key`), list the caller's leases (every owner's for the farm owner, plan U25), read,
// renew and release one. The routes validate
// with the shared schemas and call the lease engine, whose errors are already the shared ones; each answer is the
// whole `Lease`, with a log cursor per board. Documented in docs/features/api-technical.md.

import {
  BoardyardError,
  ClientSessionSchema,
  IdempotencyKeySchema,
  type Lease,
  LeaseIdSchema,
  LeaseListQuerySchema,
  LeaseListSchema,
  LeaseRequestResultSchema,
  LeaseRequestSchema,
  LeaseSchema,
  type LogCursor,
  type Operation,
  RenewRequestSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import type { BoardPresence } from "../boards/registry.ts";
import type { Queryable } from "../db/repository.ts";
import { operation } from "../db/schema.ts";
import type { LeaseView } from "../leases/engine.ts";
import { leaseBoards } from "./boards.ts";
import { callerOf, defineRoute, json } from "./route.ts";

/** The current end of a board's session log in a lease (plan R22), as `logCursor` of a lease item reports it. */
export type LogCursorSource = (leaseId: string, boardId: string) => LogCursor;

/**
 * The start of a session log. Tests without a recorder use this cursor for every lease item.
 */
export const EMPTY_LOG_CURSOR: LogCursor = "c_0";

export const emptyLogCursors: LogCursorSource = () => EMPTY_LOG_CURSOR;

const leaseParams = z.object({ id: LeaseIdSchema });

const createLease = defineRoute("createLease", {
  request: {
    headers: z.object({
      "idempotency-key": IdempotencyKeySchema.optional(),
      "boardyard-session": ClientSessionSchema.optional(),
    }),
    body: { required: true, content: { "application/json": { schema: LeaseRequestSchema } } },
  },
  responses: {
    201: json(LeaseRequestResultSchema, "Free boards matched every item: a lease (kind lease), already claimed."),
    202: json(
      LeaseRequestResultSchema,
      "No free boards yet: a ticket in the queue (kind ticket); heartbeat it until it is granted.",
    ),
  },
});

const listLeases = defineRoute("listLeases", {
  request: { query: LeaseListQuerySchema },
  responses: {
    200: json(
      LeaseListSchema,
      "The caller's newest leases (limit), or every owner's with owner=all, oldest first. Not activity on any of them.",
    ),
  },
});

const getLease = defineRoute("getLease", {
  request: { params: leaseParams },
  responses: { 200: json(LeaseSchema, "The lease. The call claims it and counts as activity.") },
});

const renewLease = defineRoute("renewLease", {
  request: {
    params: leaseParams,
    body: { required: false, content: { "application/json": { schema: RenewRequestSchema } } },
  },
  responses: { 200: json(LeaseSchema, "The lease with its new idle deadline.") },
});

const releaseLease = defineRoute("releaseLease", {
  request: { params: leaseParams },
  responses: { 200: json(LeaseSchema, "The lease, ended with reason released.") },
});

/** Operation kinds a lease's `operation` reports; a `capture` row belongs to the flash or reset it is part of. */
const REPORTED_KINDS = ["flash", "reset", "power"] as const;

const isReported = (kind: string): kind is Operation["kind"] => (REPORTED_KINDS as readonly string[]).includes(kind);

/** The operation running on each of `leaseIds` now (plan U13 records them): the newest one per lease. */
function runningOperations(q: Queryable, leaseIds: readonly string[]): Map<string, Operation> {
  const running = new Map<string, Operation>();
  if (leaseIds.length === 0) return running;
  const rows = q
    .select()
    .from(operation)
    .where(
      and(
        inArray(operation.leaseId, [...leaseIds]),
        eq(operation.state, "running"),
        inArray(operation.kind, [...REPORTED_KINDS]),
      ),
    )
    .orderBy(desc(operation.startedAt))
    .all();
  for (const row of rows) {
    if (running.has(row.leaseId) || !isReported(row.kind)) continue;
    running.set(row.leaseId, {
      id: row.id,
      kind: row.kind,
      boardId: row.boardId,
      startedAt: row.startedAt.toISOString(),
    });
  }
  return running;
}

/**
 * The `Lease` answers for engine views, with one query for all their boards and one for their operations: each
 * item with its board, tunnel interface and log cursor. `presence` is the board registry's (see `boardViews`).
 */
export function leaseResponses(
  q: Queryable,
  views: readonly LeaseView[],
  logCursor: LogCursorSource,
  presence: BoardPresence | null = null,
): Lease[] {
  const boards = leaseBoards(
    q,
    [...new Set(views.flatMap((view) => view.items.map((item) => item.boardId)))],
    presence,
  );
  const operations = runningOperations(
    q,
    views.map((view) => view.id),
  );
  return views.map((view) => ({
    id: view.id,
    state: view.state,
    mode: view.mode,
    owner: view.owner,
    label: view.label,
    session: view.session,
    note: view.note,
    createdAt: view.createdAt,
    claimedAt: view.claimedAt,
    idleTimeout: view.idleTimeout,
    idleExpiresAt: view.idleExpiresAt,
    hardExpiresAt: view.hardExpiresAt,
    until: view.until,
    items: view.items.map((item) => {
      const basics = boards.get(item.boardId);
      // Every item the engine creates names a board, and boards are never deleted. TODO(M4 network resources):
      // items that name a `wifi-ap` or `ble` resource instead need their own shape here.
      if (basics === undefined) throw new Error(`lease ${view.id}: no board ${item.boardId}`);
      return {
        board: basics.board,
        selector: item.selector,
        interface: basics.tunnelInterface,
        tunnelConnected: item.tunnelConnected,
        logCursor: logCursor(view.id, item.boardId),
      };
    }),
    operation: operations.get(view.id) ?? null,
    ended: view.ended,
  }));
}

/** The `Lease` answer for one engine view. */
export function leaseResponse(
  q: Queryable,
  view: LeaseView,
  logCursor: LogCursorSource,
  presence: BoardPresence | null = null,
): Lease {
  return leaseResponses(q, [view], logCursor, presence)[0] as Lease;
}

export function registerLeaseRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.openapi(createLease, (c) => {
    const { repo, engine, logCursor, presence = null } = services();
    const headers = c.req.valid("header");
    const key = headers["idempotency-key"];
    const session = headers["boardyard-session"];
    const outcome = engine.requestLease(callerOf(c).owner, c.req.valid("json"), {
      ...(key === undefined ? {} : { idempotencyKey: key }),
      ...(session === undefined ? {} : { session }),
    });
    if (outcome.kind === "lease") {
      return c.json({ kind: "lease" as const, lease: leaseResponse(repo.db, outcome.lease, logCursor, presence) }, 201);
    }
    return c.json({ kind: "ticket" as const, ticket: outcome.ticket }, 202);
  });

  app.openapi(listLeases, (c) => {
    const { repo, engine, logCursor, presence = null } = services();
    const { owner, active, limit } = c.req.valid("query");
    const caller = callerOf(c);
    // Every owner's leases are the farm owner's view (the Sessions page, plan U25); an agent sees its own only.
    if (owner === "all" && !caller.scopes.has("owner")) {
      throw new BoardyardError("forbidden", {
        message: "Only the farm owner can list every owner's leases (owner=all).",
        hint: "Leave owner out, or send owner=me, to list this token's own leases.",
      });
    }
    const leases = engine.listLeases(
      owner === "all" ? undefined : caller.owner,
      active === undefined ? { limit } : { active, limit },
    );
    return c.json({ leases: leaseResponses(repo.db, leases, logCursor, presence) }, 200);
  });

  app.openapi(getLease, (c) => {
    const { repo, engine, logCursor, presence = null } = services();
    const view = engine.useLease(callerOf(c).owner, c.req.valid("param").id);
    return c.json(leaseResponse(repo.db, view, logCursor, presence), 200);
  });

  app.openapi(renewLease, (c) => {
    const { repo, engine, logCursor, presence = null } = services();
    const { until } = c.req.valid("json");
    const view = engine.renewLease(callerOf(c).owner, c.req.valid("param").id, until === undefined ? {} : { until });
    return c.json(leaseResponse(repo.db, view, logCursor, presence), 200);
  });

  app.openapi(releaseLease, (c) => {
    const { repo, engine, logCursor, presence = null } = services();
    const view = engine.releaseLease(callerOf(c).owner, c.req.valid("param").id);
    return c.json(leaseResponse(repo.db, view, logCursor, presence), 200);
  });
}
