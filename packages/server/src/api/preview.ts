// `WS /api/v1/boards/:id/preview` (plan U25, R26, KTD10): the owner's read-only serial preview of a board, as JSON
// `PreviewFrame` text frames from the SerialPreview service (serial/preview.ts). The socket never writes to the
// board and never counts as activity on its lease; what the browser sends is ignored. Documented in
// docs/features/api-technical.md.

import { BoardIdSchema, BoardyardError, getOperation, type PreviewFrame } from "@boardyard/shared";
import { upgradeWebSocket } from "@hono/node-server";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { AppEnv, Services } from "../app.ts";
import { board } from "../db/schema.ts";
import { invalidRequest } from "./errors.ts";
import { MAX_BUFFERED_BYTES } from "./events.ts";
import { callerOf } from "./route.ts";

/** Close codes of `WS /boards/:id/preview`; a socket whose session ends gets `4401` as every WebSocket does. */
export const PREVIEW_CLOSE = {
  shutdown: { code: 1001, reason: "The server is shutting down." },
  slow: { code: 1013, reason: "Too many unread preview frames; open the preview again." },
} as const;

export function registerPreviewRoute(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.get(getOperation("previewBoard").path, async (c) => {
    const principal = callerOf(c);
    const param = BoardIdSchema.safeParse(c.req.param("id"));
    if (!param.success) throw invalidRequest("param", param.error);
    const boardId = param.data;
    const { repo, preview, auth } = services();
    if (repo.db.select({ id: board.id }).from(board).where(eq(board.id, boardId)).get() === undefined) {
      throw new BoardyardError("not_found", {
        message: `No board ${boardId}.`,
        hint: "GET /api/v1/boards lists the boards of this farm.",
      });
    }
    if (preview === undefined) {
      throw new BoardyardError("board_unavailable", { message: "This server has no serial preview." });
    }
    let dispose = () => {};
    return upgradeWebSocket(c, {
      onOpen: (_open, ws) => {
        // Closed with the auth-ended frame when the session that opened it ends (plan KTD13).
        const untrack = auth?.sockets.track(principal, ws) ?? (() => {});
        const send = (frame: PreviewFrame) => {
          if (ws.readyState !== 1) return;
          if (((ws.raw as { bufferedAmount?: number } | undefined)?.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) {
            ws.close(PREVIEW_CLOSE.slow.code, PREVIEW_CLOSE.slow.reason);
            dispose();
            return;
          }
          ws.send(JSON.stringify(frame));
        };
        const unwatch = preview.watch(boardId, {
          frame: send,
          end: () => ws.close(PREVIEW_CLOSE.shutdown.code, PREVIEW_CLOSE.shutdown.reason),
        });
        dispose = () => {
          unwatch();
          untrack();
          dispose = () => {};
        };
      },
      onClose: () => dispose(),
    });
  });
}
