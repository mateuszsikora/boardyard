// `POST /leases/:id/reset` (plan U13): resets a leased board normally or into its ROM bootloader, as a lease
// operation, optionally with a capture that starts before the reset. Documented in docs/features/api-technical.md.

import {
  BoardyardError,
  captureSettings,
  LeaseIdSchema,
  ResetRequestSchema,
  ResetResultSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { boardCapabilities } from "./flash.ts";
import { boardOf, callerOf, defineRoute, json } from "./route.ts";

const route = defineRoute("resetBoard", {
  request: {
    params: z.object({ id: LeaseIdSchema }),
    body: { required: true, content: { "application/json": { schema: ResetRequestSchema } } },
  },
  responses: {
    200: json(
      ResetResultSchema,
      "The reset is done: the log cursor at the reset, and the capture when one was asked for.",
    ),
  },
});

export function registerResetRoute(app: OpenAPIHono<AppEnv>, services: () => Services) {
  app.openapi(route, async (c) => {
    const { engine, operations } = services();
    const leaseId = c.req.valid("param").id;
    const lease = engine.useLease(callerOf(c).owner, leaseId);
    const request = c.req.valid("json");
    const boardId = boardOf(lease, request.board);
    const capability = request.mode === "bootloader" ? "bootloader" : "reset";
    if (!boardCapabilities(services(), boardId)[capability]) {
      throw new BoardyardError("capability_missing", { details: { capability } });
    }
    if (!operations) throw new BoardyardError("board_unavailable");
    return c.json(await operations.reset(leaseId, boardId, request.mode, captureSettings(request)), 200);
  });
}
