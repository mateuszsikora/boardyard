// `GET /leases/:id/log` (plan U13, R14): a board's session log of the lease, as lines with timestamps or as raw
// board bytes, from the start, after a cursor, from a time, or its last lines, read with the session log reader
// (plan U8). And `GET /leases/:id/session-log`, the same read for the owner (plan U25, R14): any lease, ended ones
// included, with no ownership check and no activity (plan KTD10). Documented in docs/features/api-technical.md.

import { BoardyardError, LeaseIdSchema, type LogQuery, LogQuerySchema, LogReadSchema } from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { boardOf, callerOf, defineRoute, json } from "./route.ts";

const route = defineRoute("readLog", {
  request: { params: z.object({ id: LeaseIdSchema }), query: LogQuerySchema },
  responses: {
    200: json(
      LogReadSchema,
      "The log from `since` on, or its last `tail` lines, at most `limit` bytes of data, and the cursor to continue from.",
    ),
  },
});

const sessionLog = defineRoute("readSessionLog", {
  request: { params: z.object({ id: LeaseIdSchema }), query: LogQuerySchema },
  responses: {
    200: json(
      LogReadSchema,
      "The log from `since` on, or its last `tail` lines, at most `limit` bytes of data, and the cursor to continue from. Not activity.",
    ),
  },
});

async function read(services: Services, leaseId: string, boardId: string, query: LogQuery) {
  const { readLog } = services;
  if (!readLog) throw new BoardyardError("board_unavailable", { message: "This server records no session logs." });
  return readLog({
    leaseId,
    boardId,
    format: query.format,
    ...(query.since === undefined ? {} : { since: query.since }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.tail === undefined ? {} : { tail: query.tail }),
  });
}

export function registerLogRoute(app: OpenAPIHono<AppEnv>, services: () => Services) {
  app.openapi(route, async (c) => {
    const leaseId = c.req.valid("param").id;
    const lease = services().engine.useLease(callerOf(c).owner, leaseId);
    const query = c.req.valid("query");
    return c.json(await read(services(), leaseId, boardOf(lease, query.board), query), 200);
  });

  // The owner's read: getLease checks nothing and touches nothing, so neither the owner nor the lease's state matter.
  app.openapi(sessionLog, async (c) => {
    const leaseId = c.req.valid("param").id;
    const lease = services().engine.getLease(leaseId);
    if (lease === undefined) throw new BoardyardError("not_found", { message: `No lease ${leaseId}.` });
    const query = c.req.valid("query");
    return c.json(await read(services(), leaseId, boardOf(lease, query.board), query), 200);
  });
}
