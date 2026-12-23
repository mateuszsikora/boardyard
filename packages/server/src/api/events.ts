// `GET /api/v1/events?since=` and `WS /api/v1/events` (docs/spec.md, "API"; plan U11, plan KTD17): the events a
// caller may see, read from the event store after a cursor, or pushed live as they are committed. Both use the
// rule of events/store.ts. Documented in docs/features/api-technical.md.

import { EventListQuerySchema, EventListSchema, type FarmEvent, getOperation } from "@boardyard/shared";
import { upgradeWebSocket } from "@hono/node-server";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv, Services } from "../app.ts";
import type { Principal } from "../auth/principal.ts";
import type { EventViewer } from "../events/store.ts";
import { readEvents } from "../events/store.ts";
import { callerOf, defineRoute, json } from "./route.ts";

/** A subscriber whose socket holds more unsent bytes than this is disconnected (close code 1013). */
export const MAX_BUFFERED_BYTES = 1024 * 1024;

/** Close codes of `WS /events`. */
export const EVENTS_CLOSE = {
  /** The server is shutting down. */
  shutdown: { code: 1001, reason: "The server is shutting down." },
  /** The subscriber did not read its events fast enough. */
  slow: { code: 1013, reason: "Too many unread events; reconnect and read the gap with GET /api/v1/events?since=." },
} as const;

const listEvents = defineRoute("listEvents", {
  request: { query: EventListQuerySchema },
  responses: {
    200: json(
      EventListSchema,
      "The caller's events after since, or the newest, oldest first, and the cursor to continue from.",
    ),
  },
});

/** The parts of a `WS /events` socket that `deliverEvent` uses: hono's WSContext, with `ws`'s socket as `raw`. */
export type EventSocket = {
  readonly readyState: number;
  readonly raw?: unknown;
  send(data: string): void;
  close(code: number, reason: string): void;
};

/**
 * Sends one event to a subscriber's socket. Returns true when the subscriber stays: the event was sent, or the
 * socket is not open and it was skipped. Returns false, after closing the socket with `1013`, when more than
 * `maxBuffered` bytes wait unsent in it, so the caller ends the subscription.
 */
export function deliverEvent(socket: EventSocket, event: FarmEvent, maxBuffered = MAX_BUFFERED_BYTES): boolean {
  if (socket.readyState !== 1) return true;
  const buffered = (socket.raw as { bufferedAmount?: number } | undefined)?.bufferedAmount ?? 0;
  if (buffered > maxBuffered) {
    socket.close(EVENTS_CLOSE.slow.code, EVENTS_CLOSE.slow.reason);
    return false;
  }
  socket.send(JSON.stringify(event));
  return true;
}

/** What `principal` reads: everything with owner scope, else its own leases' and tickets' events and board events. */
export function viewerOf(principal: Principal): EventViewer {
  return { owner: principal.owner, everything: principal.scopes.has("owner") };
}

/**
 * Registers `subscribeEvents` and `listEvents`, which share one path: the WebSocket handler runs first and passes
 * a request on unless the scope check resolved it to `subscribeEvents` (an `Upgrade: websocket` request).
 */
export function registerEventRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.get(getOperation("subscribeEvents").path, async (c, next) => {
    if (c.var.operation?.id !== "subscribeEvents") return next();
    const principal = callerOf(c);
    const viewer = viewerOf(principal);
    const { events, auth } = services();
    let unsubscribe = () => {};
    let untrack = () => {};
    return upgradeWebSocket(c, {
      onOpen: (_open, ws) => {
        // Closed with the auth-ended frame when the token or session that opened it ends (plan KTD13).
        untrack = auth?.sockets.track(principal, ws) ?? untrack;
        // On a bus closed by a shutdown that began during the upgrade, this closes the socket at once.
        unsubscribe = events.subscribe(
          viewer,
          (event) => {
            if (!deliverEvent(ws, event)) unsubscribe();
          },
          () => ws.close(EVENTS_CLOSE.shutdown.code, EVENTS_CLOSE.shutdown.reason),
        );
      },
      onClose: () => {
        unsubscribe();
        untrack();
      },
    });
  });

  app.openapi(listEvents, (c) => {
    const { since, limit, newest = false } = c.req.valid("query");
    const viewer = viewerOf(callerOf(c));
    const query = { limit, newest, ...(since === undefined ? {} : { since }) };
    return c.json(readEvents(services().repo, viewer, query), 200);
  });
}
