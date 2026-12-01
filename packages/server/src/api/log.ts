// `GET /leases/:id/log` (plan U13, R14): a board's session log of the lease, as lines with timestamps or as raw
// board bytes, from the start, after a cursor, or from a time, read with the session log reader (plan U8).
// Documented in docs/features/api-technical.md.

import { BoardyardError, LeaseIdSchema, LogQuerySchema, LogReadSchema } from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { boardOf, callerOf, defineRoute, json } from "./route.ts";

const route = defineRoute("readLog", {
  request: { params: z.object({ id: LeaseIdSchema }), query: LogQuerySchema },
  responses: {
    200: json(
      LogReadSchema,
      "The log from `since` on, at most `limit` bytes of data, and the cursor to continue from.",
    ),
  },
});

export function registerLogRoute(app: OpenAPIHono<AppEnv>, services: () => Services) {
  app.openapi(route, async (c) => {
    const { engine, readLog } = services();
    const leaseId = c.req.valid("param").id;
    const lease = engine.useLease(callerOf(c).owner, leaseId);
    const query = c.req.valid("query");
    const boardId = boardOf(lease, query.board);
    if (!readLog) throw new BoardyardError("board_unavailable", { message: "This server records no session logs." });
    const log = await readLog({
      leaseId,
      boardId,
      format: query.format,
      ...(query.since === undefined ? {} : { since: query.since }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });
    return c.json(log, 200);
  });
}
