import { BoardyardError, LeaseIdSchema, PowerRequestSchema, PowerResultSchema } from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { board, leaseItem, slot } from "../db/schema.ts";
import { capabilitiesOf, powerSlotId } from "./boards.ts";
import { callerOf, defineRoute, json } from "./route.ts";

const route = defineRoute("powerBoard", {
  request: {
    params: z.object({ id: LeaseIdSchema }),
    body: { required: true, content: { "application/json": { schema: PowerRequestSchema } } },
  },
  responses: { 200: json(PowerResultSchema, "The completed power action and the log cursor at its start.") },
});

export function registerPowerRoute(app: OpenAPIHono<AppEnv>, services: () => Services) {
  app.openapi(route, async (c) => {
    const { repo, engine, power, presence, logCursor } = services();
    const leaseId = c.req.valid("param").id;
    const lease = engine.useLease(callerOf(c).owner, leaseId);
    const request = c.req.valid("json");
    const boardId = request.board ?? (lease.items.length === 1 ? lease.items[0]?.boardId : undefined);
    if (!boardId) throw new BoardyardError("board_required");
    if (!lease.items.some((item) => item.boardId === boardId)) throw new BoardyardError("board_not_in_lease");
    if (lease.state !== "active") throw new BoardyardError("board_busy_operation");
    const target = repo.db
      .select()
      .from(board)
      .innerJoin(leaseItem, and(eq(leaseItem.boardId, board.id), eq(leaseItem.leaseId, leaseId)))
      .where(eq(board.id, boardId))
      .get();
    if (!target) throw new BoardyardError("board_unavailable");
    const slotId = powerSlotId(boardId, target.board.lastSlotId, target.lease_item.powerSlotId, presence ?? null);
    const port = slotId && repo.db.select().from(slot).where(eq(slot.id, slotId)).get();
    if (!port) throw new BoardyardError("board_unavailable");
    const { family, fingerprintKind: kind, fingerprintValue: value } = target.board;
    if (!power) throw new BoardyardError("board_unavailable");
    const capability = power.capability(port);
    if (
      capability === "missing" ||
      (capability === "emulated" &&
        (request.action !== "cycle" ||
          capabilitiesOf(family, true, presence?.capabilities(family)).power_cycle !== "emulated"))
    )
      throw new BoardyardError("capability_missing");
    const cursor = logCursor(leaseId, boardId);
    const result = await power.apply(leaseId, boardId, port, request.action, { kind, value });
    return c.json({ ...result, logCursor: cursor }, 200);
  });
}
