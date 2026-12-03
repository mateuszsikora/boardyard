import { BoardyardError, getOperation, LeaseIdSchema, TunnelQuerySchema } from "@boardyard/shared";
import { upgradeWebSocket } from "@hono/node-server";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import { invalidRequest } from "../api/errors.ts";
import { MAX_BUFFERED_BYTES, viewerOf } from "../api/events.ts";
import { callerOf } from "../api/route.ts";
import type { AppEnv, Services } from "../app.ts";
import { board, leaseItem } from "../db/schema.ts";
import { ESP_FAMILY } from "../drivers/esp/driver.ts";
import { SerialQueueFull } from "../serial/logical-port.ts";
import type { SerialEndpoint } from "./endpoint.ts";
import { lineControl } from "./esp-reset-detector.ts";
import { escapeData, Rfc2217 } from "./rfc2217.ts";

/** Match complete SLIP requests. Keep only the header, even for an unterminated stream. */
export class FlashObserver {
  #size = -1;
  #header = new Uint8Array(4);
  #escaped = false;
  receive(bytes: Uint8Array): boolean {
    for (let byte of bytes) {
      if (byte === 0xc0) {
        const [direction, command, lo, hi] = this.#header;
        const length = (lo ?? 0) + 256 * (hi ?? 0);
        const match =
          !this.#escaped &&
          direction === 0 &&
          this.#size === length + 8 &&
          (((command === 2 || command === 16) && (length === 16 || length === 20)) ||
            (command === 0xd0 && length === 0) ||
            (command === 0xd1 && length === 8));
        this.#size = 0;
        this.#escaped = false;
        if (match) return true;
      } else if (this.#size >= 0) {
        if (this.#escaped) {
          this.#escaped = false;
          if (byte !== 0xdc && byte !== 0xdd) {
            this.#size = -1;
            continue;
          }
          byte = byte === 0xdc ? 0xc0 : 0xdb;
        } else if (byte === 0xdb) {
          this.#escaped = true;
          continue;
        }
        if (this.#size < 4) this.#header[this.#size] = byte;
        this.#size++;
      }
    }
    return false;
  }
}

export function registerTunnel(app: OpenAPIHono<AppEnv>, services: () => Services) {
  // LeaseRecordings creates one logical port per lease item and retains it across reconnects.
  const sessions = new WeakMap<
    SerialEndpoint,
    { observer: FlashObserver; control: ReturnType<typeof lineControl>; failed?: () => void }
  >();
  app.get(getOperation("openTunnel").path, async (c) => {
    const { repo, engine, tunnel, events } = services();
    const principal = callerOf(c);
    const param = LeaseIdSchema.safeParse(c.req.param("id"));
    if (!param.success) throw invalidRequest("param", param.error);
    const id = param.data;
    const lease = engine.useLease(principal.owner, id);
    const query = TunnelQuerySchema.safeParse(c.req.query());
    if (!query.success) throw invalidRequest("query", query.error);
    const boardId = query.data.board ?? (lease.items.length === 1 ? lease.items[0]?.boardId : undefined);
    if (!boardId) throw new BoardyardError("board_required");
    if (!lease.items.some((item) => item.boardId === boardId)) throw new BoardyardError("board_not_in_lease");
    const port = await tunnel?.port(id, boardId);
    engine.useLease(principal.owner, id);
    const lifetime = tunnel?.leaseSignal(id, boardId);
    if (!port || !tunnel || !lifetime) throw new BoardyardError("board_unavailable");
    const { activity } = engine;
    if (activity.isConnected(id, boardId)) throw new BoardyardError("tunnel_in_use");
    const where = and(eq(leaseItem.leaseId, id), eq(leaseItem.boardId, boardId));
    const item = repo.db.select().from(leaseItem).where(where).get();
    if (!item) throw new BoardyardError("board_not_in_lease");
    const family = repo.db.select({ family: board.family }).from(board).where(eq(board.id, boardId)).get()?.family;
    let protocol: Rfc2217 | undefined;
    let dispose = () => {};
    return upgradeWebSocket(c, {
      onOpen: (_, ws) => {
        if (activity.isConnected(id, boardId)) return ws.close(1008, "tunnel_in_use");
        if (!activity.connected(id, boardId)) return ws.close(1008, "lease_ended");
        let session = sessions.get(port);
        if (!session) {
          session = {
            observer: new FlashObserver(),
            control: lineControl(
              port,
              { dtr: item.dtr ?? false, rts: item.rts ?? false },
              {
                esp: family === ESP_FAMILY,
                active: () => engine.acceptsTunnelInput(id),
                signal: lifetime,
                reset: (kind) => tunnel.reset(id, boardId, kind),
                failed: () => sessions.get(port)?.failed?.(),
              },
            ),
          };
          sessions.set(port, session);
        }
        session.failed = () => ws.close(1011, "Board reset failed.");
        const { observer } = session;
        let flashed = item.tunnelFlashed;
        const send = (bytes: Uint8Array) => {
          if (ws.readyState !== 1) return;
          if ((ws.raw as unknown as { bufferedAmount: number }).bufferedAmount > MAX_BUFFERED_BYTES) {
            ws.close(1013, "Too many unread tunnel bytes.");
          } else ws.send(Buffer.from(bytes));
        };
        protocol = new Rfc2217({
          endpoint: port,
          send,
          acceptsInput: () => engine.acceptsTunnelInput(id),
          saved: item.telnetState,
          save: (telnetState) => repo.db.update(leaseItem).set({ telnetState }).where(where).run(),
          control: session.control,
          onData: (bytes) => {
            if (!flashed && observer.receive(bytes)) {
              repo.db.update(leaseItem).set({ tunnelFlashed: true }).where(where).run();
              flashed = true;
            }
          },
        });
        const unsubscribe = port.subscribe((bytes) => {
          activity.bytes(id, boardId, bytes.length);
          send(escapeData(bytes));
        });
        const unlisten = engine.onLeaseEnded(({ leaseId, end }) => {
          if (id !== leaseId) return;
          dispose();
          ws.send(JSON.stringify({ type: "lease.ended", leaseId, end }));
          ws.close(1000, end.reason);
        });
        const unwatch = events.subscribe(
          viewerOf(principal),
          (event) => {
            if (
              (event.type === "board.interface_changed" ||
                event.type === "lease.power" ||
                event.type === "lease.power_restored") &&
              event.data.boardId === boardId
            )
              ws.send(JSON.stringify(event));
          },
          () => ws.close(1001, "Server shutdown."),
        );
        // Closed with the auth-ended frame when the token or session that opened it ends (plan KTD13).
        const untrack = services().auth?.sockets.track(principal, ws) ?? (() => {});
        dispose = () => {
          protocol = undefined;
          delete session.failed;
          unsubscribe();
          unlisten();
          unwatch();
          untrack();
          activity.disconnected(id, boardId);
          dispose = () => {};
        };
      },
      onMessage: ({ data }, ws) => {
        if (ws.readyState !== 1 || !protocol) return;
        if (!(data instanceof ArrayBuffer)) return ws.close(1003, "Expected a binary RFC2217 stream.");
        activity.bytes(id, boardId, data.byteLength);
        try {
          protocol.receive(new Uint8Array(data));
        } catch (error) {
          if (!(error instanceof SerialQueueFull)) throw error;
          ws.close(1013, error.message);
        }
      },
      onClose: () => dispose(),
    });
  });
}
