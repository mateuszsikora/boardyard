// `GET /api/v1/slots` (plan U25, R26): every hub slot the farm has recorded (plan U5), empty ones included, with its
// power and the board in it now, so the web UI lays its board grid out by slot. Documented in
// docs/features/api-technical.md.

import { type Slot, SlotListSchema } from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { asc, eq } from "drizzle-orm";
import type { AppEnv, Services } from "../app.ts";
import type { BoardPresence } from "../boards/registry.ts";
import type { Queryable } from "../db/repository.ts";
import { board, boardInterface, hub, slot } from "../db/schema.ts";
import { defineRoute, json } from "./route.ts";

const listSlots = defineRoute("listSlots", {
  responses: {
    200: json(SlotListSchema, "Every recorded slot by hub path, then port, with the board present in it now."),
  },
});

/**
 * The board with an interface present in each slot now: from the registry's devices, or without a registry (route
 * tests) from the interface rows of boards that are not `offline`. The first one found wins.
 */
function occupants(q: Queryable, presence: BoardPresence | null): Map<string, string> {
  const rows = q
    .select({
      boardId: boardInterface.boardId,
      type: boardInterface.type,
      slotId: boardInterface.slotId,
      status: board.status,
    })
    .from(boardInterface)
    .innerJoin(board, eq(board.id, boardInterface.boardId))
    .orderBy(asc(boardInterface.boardId), asc(boardInterface.id))
    .all();
  const bySlot = new Map<string, string>();
  for (const row of rows) {
    const slotId =
      presence === null
        ? row.status === "offline"
          ? undefined
          : row.slotId
        : presence.interfaceOf(row.boardId, row.type)?.slot;
    if (slotId !== undefined && !bySlot.has(slotId)) bySlot.set(slotId, row.boardId);
  }
  return bySlot;
}

export function slotViews(q: Queryable, presence: BoardPresence | null): Slot[] {
  const inSlot = occupants(q, presence);
  return q
    .select({ slot, hub })
    .from(slot)
    .innerJoin(hub, eq(hub.path, slot.hubPath))
    .orderBy(asc(slot.hubPath), asc(slot.port))
    .all()
    .map((row) => ({
      id: row.slot.id,
      hub: { vid: row.hub.vid, pid: row.hub.pid, path: row.hub.path },
      port: row.slot.port,
      usb3Twin: row.slot.usb3Twin,
      power: { backend: row.slot.powerBackend, verdict: row.slot.powerVerdict, state: row.slot.powerState },
      boardId: inSlot.get(row.slot.id) ?? null,
    }));
}

export function registerSlotRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.openapi(listSlots, (c) => {
    const { repo, presence = null } = services();
    return c.json({ slots: slotViews(repo.db, presence) }, 200);
  });
}
