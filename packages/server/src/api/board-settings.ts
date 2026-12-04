// The owner's board settings and manual hold routes (plan U26, R9, R15): read and change a board's settings, and put
// a manual hold on a board. All three are owner operations (plan KTD13): an agent token gets `forbidden`. A hold is
// released with `DELETE /leases/:id` by its owner. Documented in docs/features/api-technical.md.

import {
  BoardIdSchema,
  BoardSettingsSchema,
  BoardSettingsUpdateSchema,
  BoardyardError,
  HoldRequestSchema,
  LeaseSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { readBoardSettings, updateBoardSettings } from "../boards/settings.ts";
import { leaseResponse } from "./leases.ts";
import { callerOf, defineRoute, json } from "./route.ts";

const params = z.object({ id: BoardIdSchema });

const getBoardSettings = defineRoute("getBoardSettings", {
  request: { params },
  responses: { 200: json(BoardSettingsSchema, "The board's settings.") },
});

const updateSettings = defineRoute("updateBoardSettings", {
  request: {
    params,
    body: { required: true, content: { "application/json": { schema: BoardSettingsUpdateSchema } } },
  },
  responses: { 200: json(BoardSettingsSchema, "The board's settings after the change.") },
});

const holdBoard = defineRoute("holdBoard", {
  request: { params, body: { required: false, content: { "application/json": { schema: HoldRequestSchema } } } },
  responses: {
    200: json(LeaseSchema, "The hold: a lease of the owner with mode hold and no deadline, new or already there."),
  },
});

export function registerBoardSettingsRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.openapi(getBoardSettings, (c) => {
    return c.json(readBoardSettings(services().repo.db, c.req.valid("param").id), 200);
  });

  app.openapi(updateSettings, (c) => {
    const { engine } = services();
    return c.json(updateBoardSettings(engine, c.req.valid("param").id, c.req.valid("json")), 200);
  });

  app.openapi(holdBoard, async (c) => {
    const { repo, engine, logCursor, presence = null } = services();
    // The body is optional, so it is read here: an empty body is `{}`, anything else must be a HoldRequest.
    const text = await c.req.text();
    let input: unknown = {};
    if (text.trim() !== "") {
      try {
        input = JSON.parse(text);
      } catch {
        throw new BoardyardError("invalid_request", { message: "The body is not JSON." });
      }
    }
    const parsed = HoldRequestSchema.safeParse(input);
    if (!parsed.success) {
      throw new BoardyardError("invalid_request", {
        message: parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join(" "),
        details: {
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
        },
      });
    }
    const view = engine.placeHold(callerOf(c).owner, c.req.valid("param").id, parsed.data);
    return c.json(leaseResponse(repo.db, view, logCursor, presence), 200);
  });
}
