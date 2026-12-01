// The owner's board routes of plan U15 (KTD23): retry, rebaseline, enable, disable, clean, flash-test and identify.
// `boardyard admin board …` calls them over the admin socket. Documented in docs/features/api-technical.md.

import {
  BoardIdSchema,
  BoardSchema,
  BoardyardError,
  CleanRequestSchema,
  FlashTestResultSchema,
  IdentifyRequestSchema,
  IdentifyResultSchema,
  type RouteId,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import type { BoardActions } from "../cleanup/board-actions.ts";
import { boardViews } from "./boards.ts";
import { defineRoute, json } from "./route.ts";

const params = z.object({ id: BoardIdSchema });
const body = <S extends z.ZodType>(schema: S) => ({
  required: false,
  content: { "application/json": { schema } },
});

const boardAction = (id: RouteId, description: string) =>
  defineRoute(id, { request: { params }, responses: { 200: json(BoardSchema, description) } });

function actionsOf(services: Services): BoardActions {
  if (services.boardActions === undefined) {
    throw new BoardyardError("internal_error", { message: "Board actions are not available on this server." });
  }
  return services.boardActions;
}

export function registerBoardActionRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  const view = (id: string) => {
    const { repo, engine, presence = null } = services();
    const [board] = boardViews(repo.db, engine, [id], presence);
    if (board === undefined) throw new BoardyardError("not_found", { message: `No board ${id}.` });
    return board;
  };
  /** Starts a cleanup and answers the board as it is now, `cleaning`; the cleanup's end comes as `board.status`. */
  const started = (done: Promise<unknown>, id: string) => {
    done.catch(() => {});
    return view(id);
  };

  app.openapi(boardAction("retryBoard", "The board, cleaning: probed again and cleaned."), (c) => {
    const { id } = c.req.valid("param");
    return c.json(started(actionsOf(services()).retry(id), id), 200);
  });

  app.openapi(
    boardAction("rebaselineBoard", "The board, cleaning: its eFuses as they are now are the new baseline."),
    (c) => {
      const { id } = c.req.valid("param");
      return c.json(started(actionsOf(services()).rebaseline(id), id), 200);
    },
  );

  app.openapi(boardAction("enableBoard", "The board, back in the pool."), (c) => {
    const { id } = c.req.valid("param");
    actionsOf(services()).enable(id);
    return c.json(view(id), 200);
  });

  app.openapi(boardAction("disableBoard", "The board, excluded from the pool."), (c) => {
    const { id } = c.req.valid("param");
    actionsOf(services()).disable(id);
    return c.json(view(id), 200);
  });

  app.openapi(
    defineRoute("cleanBoard", {
      request: { params, body: body(CleanRequestSchema) },
      responses: { 200: json(BoardSchema, "The board, cleaning.") },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      // The body is optional, so it is read here: an empty body is `{}`, anything else must be a CleanRequest.
      const text = await c.req.text();
      let input: unknown = {};
      if (text.trim() !== "") {
        try {
          input = JSON.parse(text);
        } catch {
          throw new BoardyardError("invalid_request", { message: "The body is not JSON." });
        }
      }
      const parsed = CleanRequestSchema.safeParse(input);
      if (!parsed.success) {
        throw new BoardyardError("invalid_request", {
          message: 'The body must be {} or {"mode": "full" | "reset" | "idle"}.',
        });
      }
      return c.json(started(actionsOf(services()).clean(id, parsed.data.mode), id), 200);
    },
  );

  app.openapi(
    defineRoute("flashTestBoard", {
      request: { params },
      responses: { 200: json(FlashTestResultSchema, "The deep test's result, and the board after it.") },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const result = await actionsOf(services()).flashTest(id);
      if (result.interrupted) {
        throw new BoardyardError("operation_failed", {
          message: `Board ${id} left cleaning before the flash test ended (unplugged); the test runs when it comes back.`,
        });
      }
      if (result.deepTest === null) {
        const detail = "detail" in result.outcome ? ` (${result.outcome.detail})` : "";
        throw new BoardyardError("operation_failed", {
          message: `The deep test did not run: the board ended ${result.outcome.status}${detail} first.`,
        });
      }
      return c.json({ boardId: id, ok: result.deepTest.ok, bytes: result.deepTest.bytes, board: view(id) }, 200);
    },
  );

  app.openapi(
    defineRoute("identifyBoard", {
      request: { params, body: { required: true, content: { "application/json": { schema: IdentifyRequestSchema } } } },
      responses: { 200: json(IdentifyResultSchema, "The identify state the board's next heartbeat reported.") },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await actionsOf(services()).identify(id, c.req.valid("json")), 200);
    },
  );
}
