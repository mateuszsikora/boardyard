// `GET /api/v1/slots` (plan U25, R26): every slot the farm has recorded (plan U5) that is a slot now, empty ones
// included, with its power and the board in it now, so the web UI lays its board grid out by slot.
// `POST /api/v1/slots/:id/power/verify` (plan U29): the owner's "check again" of a slot's power. Documented in
// docs/features/api-technical.md.

import { BoardyardError, type Slot, SlotIdSchema, SlotListSchema, SlotSchema } from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import type { BoardPresence } from "../boards/registry.ts";
import type { Queryable } from "../db/repository.ts";
import { board, boardInterface, hub, slot } from "../db/schema.ts";
import { defineRoute, json } from "./route.ts";

const listSlots = defineRoute("listSlots", {
  responses: {
    200: json(
      SlotListSchema,
      "Every recorded slot that is a slot now, by hub path, then port, with the board present in it now.",
    ),
  },
});

const verifySlotPower = defineRoute("verifySlotPower", {
  request: { params: z.object({ id: SlotIdSchema }) },
  responses: {
    202: json(
      SlotSchema,
      "The slot, back to verdict unverified; the test runs now, and slot.power carries its verdict when it ends.",
    ),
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

/**
 * The recorded slots that are slots now. Slot and hub rows are never deleted (recordHub), so a hub moved to another
 * socket leaves its old path behind, and a port that leads to a hub keeps the row it got while it was a slot; without
 * `presence.hasSlot` every recorded slot is listed.
 */
export function slotViews(q: Queryable, presence: BoardPresence | null): Slot[] {
  const inSlot = occupants(q, presence);
  const current = (id: string) => presence?.hasSlot?.(id) ?? true;
  return q
    .select({ slot, hub })
    .from(slot)
    .innerJoin(hub, eq(hub.path, slot.hubPath))
    .orderBy(asc(slot.hubPath), asc(slot.port))
    .all()
    .filter((row) => current(row.slot.id))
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
  app.openapi(verifySlotPower, (c) => {
    const { repo, presence = null, powerVerifier } = services();
    const slotId = c.req.valid("param").id;
    if (!slotViews(repo.db, presence).some((view) => view.id === slotId))
      throw new BoardyardError("not_found", { message: `No slot ${slotId}.` });
    if (powerVerifier === undefined)
      throw new BoardyardError("capability_missing", {
        message: "This server cannot switch hub ports (uhubctl is not available).",
        details: { capability: "power" },
      });
    powerVerifier.recheck(slotId);
    const view = slotViews(repo.db, presence).find((each) => each.id === slotId);
    if (view === undefined) throw new BoardyardError("not_found", { message: `No slot ${slotId}.` });
    return c.json(view, 202);
  });
}
