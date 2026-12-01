import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  BoardIdSchema,
  BoardyardError,
  SIM_FAMILY,
  SimBoardDefinitionSchema,
  SimBoardRequestSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { boardIdFor } from "../boards/identity.ts";
import { activeLeaseOf } from "../boards/registry.ts";
import { board, simBoard } from "../db/schema.ts";
import { boardViews } from "./boards.ts";
import { defineRoute, json } from "./route.ts";

const list = defineRoute("listSimBoards", {
  responses: { 200: json(z.array(SimBoardDefinitionSchema), "Simulated boards.") },
});
const define = defineRoute("defineSimBoard", {
  request: { body: { required: true, content: { "application/json": { schema: SimBoardRequestSchema } } } },
  responses: { 201: json(SimBoardDefinitionSchema, "Board defined.") },
});
const remove = defineRoute("removeSimBoard", {
  request: { params: z.object({ id: BoardIdSchema }) },
  responses: { 200: json(SimBoardDefinitionSchema, "Removed definition.") },
});

export function registerSimBoards(app: OpenAPIHono<AppEnv>, services: () => Services) {
  app.openapi(list, (c) => c.json(services().repo.db.select().from(simBoard).orderBy(simBoard.id).all(), 200));
  app.openapi(define, async (c) => {
    const { engine } = services();
    const { chip, image, mac: input } = c.req.valid("json");
    const file = await stat(join(services().dataDir, "sim-images", image)).catch(() => undefined);
    if (!file?.isFile())
      throw new BoardyardError("invalid_request", { message: "The simulator image file is missing." });
    const mac = input.toLowerCase();
    const fingerprint = { kind: "sim-mac" as const, value: mac };
    const row = engine.scheduler.run("defineSimBoard", (ctx) => {
      if (ctx.tx.select().from(simBoard).where(eq(simBoard.mac, mac)).get())
        throw new BoardyardError("board_unavailable", { message: "This simulated MAC is already defined." });
      let attempt = 0;
      let id = boardIdFor(SIM_FAMILY, chip, fingerprint);
      for (;;) {
        const previous = ctx.tx.select().from(board).where(eq(board.id, id)).get();
        if (!previous || (previous.fingerprintKind === fingerprint.kind && previous.fingerprintValue === mac)) break;
        id = boardIdFor(SIM_FAMILY, chip, fingerprint, ++attempt);
      }
      const existing = ctx.tx
        .select()
        .from(board)
        .where(and(eq(board.fingerprintKind, "sim-mac"), eq(board.fingerprintValue, mac)))
        .get();
      if (existing && existing.chip !== chip)
        throw new BoardyardError("board_unavailable", { message: "The simulated MAC belongs to a different chip." });
      ctx.tx
        .insert(board)
        .values({
          id,
          chip,
          family: SIM_FAMILY,
          recoverable: true,
          fingerprintKind: fingerprint.kind,
          fingerprintValue: mac,
          status: "free",
          firstSeenAt: ctx.now,
          lastSeenAt: ctx.now,
        })
        .onConflictDoUpdate({ target: board.id, set: { lastSeenAt: ctx.now } })
        .run();
      const entry = { id, mac, image, chip };
      ctx.tx.insert(simBoard).values(entry).run();
      if (existing && existing.status !== "tainted") engine.transitionBoard(ctx, id, "free");
      const view = boardViews(ctx.tx, engine, [id])[0];
      if (view) ctx.emit({ type: "board.added", boardId: id, data: { board: view } });
      return entry;
    });
    engine.boardsChanged();
    return c.json(row, 201);
  });
  app.openapi(remove, (c) => {
    const { engine } = services();
    const { id } = c.req.valid("param");
    const removed = engine.scheduler.run("removeSimBoard", (ctx) => {
      const row = ctx.tx.select().from(simBoard).where(eq(simBoard.id, id)).get();
      if (!row) throw new BoardyardError("not_found");
      const state = ctx.tx.select().from(board).where(eq(board.id, id)).get();
      if (activeLeaseOf(ctx.tx, id) || state?.status === "cleaning")
        throw new BoardyardError("board_unavailable", { message: "The simulated board is in use." });
      ctx.tx.delete(simBoard).where(eq(simBoard.id, id)).run();
      if (state?.status !== "tainted") engine.transitionBoard(ctx, id, "offline");
      ctx.emit({ type: "board.removed", boardId: id, data: { boardId: id } });
      return row;
    });
    engine.boardsChanged();
    return c.json(removed, 200);
  });
}
