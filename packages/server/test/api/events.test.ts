import {
  ErrorBodySchema,
  EventListSchema,
  type FarmEvent,
  IDLE_TIMEOUT,
  LeaseRequestResultSchema,
  parseEvent,
  TicketSchema,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { deliverEvent, EVENTS_CLOSE, type EventSocket, MAX_BUFFERED_BYTES } from "../../src/api/events.ts";
import type { FakeClock } from "../../src/clock.ts";
import { EVENT_RETENTION_MS } from "../../src/db/repository.ts";
import { event as eventTable } from "../../src/db/schema.ts";
import { WEBSOCKET_CLOSE_GRACE_MS } from "../../src/main.ts";
import { eventually, insertBoard, startTestServer } from "../helpers.ts";
import { expectValidEvents } from "../leases/helpers.ts";
import { agent, apiSetup, bearerResolver } from "./helpers.ts";

const C6 = { selector: { chip: "esp32c6" } };

/** Age the opening events, then let the lease expire and emit fresh events. */
function expireLeaseAfterEventRetention(clock: FakeClock) {
  clock.setWall(new Date(clock.now().getTime() + EVENT_RETENTION_MS + 1));
  clock.advance(IDLE_TIMEOUT.default * 1000);
}

/** A `WS /api/v1/events` client of the token `name`, with every event it received. */
async function subscribe(url: string, name: string) {
  const socket = new WebSocket(`${url.replace(/^http/, "ws")}/api/v1/events`, {
    headers: { authorization: `Bearer ${name}` },
  });
  const received: FarmEvent[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  socket.on("message", (data) => {
    const event = parseEvent(JSON.parse(data.toString()));
    if (event !== undefined) received.push(event);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return { socket, received, closed };
}

async function post(url: string, path: string, name: string, body?: unknown) {
  const res = await fetch(`${url}/api/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${name}`, "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

async function send(url: string, method: string, path: string, name: string) {
  const res = await fetch(`${url}/api/v1${path}`, { method, headers: { authorization: `Bearer ${name}` } });
  return { status: res.status, body: (await res.json()) as unknown };
}

describe("WS /events", () => {
  it("sends a client ticket.granted then lease.ended for its lease, and board events, but not other tokens' events", async () => {
    const { server } = await startTestServer({ resolve: bearerResolver });
    insertBoard(server.repo, { id: "c6-a1b2c3", port: 1 });
    const held = LeaseRequestResultSchema.parse((await post(server.url, "/leases", "alice", C6)).body);
    if (held.kind !== "lease") throw new Error("expected a lease");
    const queued = LeaseRequestResultSchema.parse((await post(server.url, "/leases", "bob", C6)).body);
    if (queued.kind !== "ticket") throw new Error("expected a ticket");
    const bob = await subscribe(server.url, "bob");

    await send(server.url, "DELETE", `/leases/${held.lease.id}`, "alice");
    await eventually(() => bob.received.some((event) => event.type === "ticket.granted"));
    const ticket = TicketSchema.parse((await send(server.url, "GET", `/tickets/${queued.ticket.id}`, "bob")).body);
    await send(server.url, "DELETE", `/leases/${ticket.leaseId}`, "bob");
    await eventually(() => bob.received.some((event) => event.type === "lease.ended"));

    expectValidEvents(bob.received);
    const own = bob.received.filter((event) => !event.type.startsWith("board."));
    expect(own.map((event) => [event.type, event.data])).toEqual([
      ["ticket.granted", { ticketId: queued.ticket.id, leaseId: ticket.leaseId }],
      ["lease.ended", { leaseId: ticket.leaseId, end: expect.objectContaining({ reason: "released" }) }],
    ]);
    // alice's lease.ended is not bob's; the board's status changes are everyone's.
    expect(bob.received.some((event) => event.type === "board.status")).toBe(true);
    const ids = bob.received.map((event) => Number(event.id));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    bob.socket.close();
  });

  it("refuses an upgrade without credentials, and closes subscribers with 1001 when the server stops", async () => {
    const { server } = await startTestServer({ resolve: bearerResolver });
    const anonymous = new WebSocket(`${server.url.replace(/^http/, "ws")}/api/v1/events`);
    const status = await new Promise<number | undefined>((resolve) =>
      anonymous.once("unexpected-response", (_request, response) => resolve(response.statusCode)),
    );
    expect(status).toBe(401);

    const alice = await subscribe(server.url, "alice");
    await eventually(() => server.events.size === 1);
    await server.close();
    expect(await alice.closed).toEqual(EVENTS_CLOSE.shutdown);
  });

  it("still serves GET /events on the same path", async () => {
    const { server } = await startTestServer({ resolve: () => agent("alice") });
    const res = await fetch(`${server.url}/api/v1/events`);
    expect(EventListSchema.parse(await res.json())).toEqual({ events: [], cursor: null });
  });
});

describe("GET /events", () => {
  it("lists the caller's events and board events after a cursor, and every event to the owner", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const empty = await call("GET", "/events");
    expect(EventListSchema.parse(empty.body)).toEqual({ events: [], cursor: null });

    const lease = LeaseRequestResultSchema.parse((await call("POST", "/leases", { body: C6 })).body);
    if (lease.kind !== "lease") throw new Error("expected a lease");
    const ticket = LeaseRequestResultSchema.parse((await call("POST", "/leases", { as: "bob", body: C6 })).body);
    if (ticket.kind !== "ticket") throw new Error("expected a ticket");
    await call("DELETE", `/tickets/${ticket.ticket.id}`, { as: "bob" });
    await call("POST", `/leases/${lease.lease.id}/renew`);

    const alice = EventListSchema.parse((await call("GET", "/events")).body);
    expectValidEvents(alice.events);
    expect(alice.events.map((event) => event.type)).toEqual(["board.status", "lease.renewed"]);
    expect(alice.cursor).toBe(alice.events.at(-1)?.id);
    const bob = EventListSchema.parse((await call("GET", "/events", { as: "bob" })).body);
    expect(bob.events.map((event) => event.type)).toEqual(["board.status", "ticket.queued", "ticket.cancelled"]);
    const owner = EventListSchema.parse((await call("GET", "/events", { as: "owner" })).body);
    expect(owner.events.map((event) => event.type)).toEqual([
      "board.status",
      "ticket.queued",
      "ticket.cancelled",
      "lease.renewed",
    ]);

    const first = EventListSchema.parse((await call("GET", "/events?limit=1")).body);
    expect(first.events.map((event) => event.type)).toEqual(["board.status"]);
    const next = EventListSchema.parse((await call("GET", `/events?since=${first.cursor}`)).body);
    expect(next.events.map((event) => event.type)).toEqual(["lease.renewed"]);
    // Nothing new: the cursor stays where it was.
    expect(EventListSchema.parse((await call("GET", `/events?since=${next.cursor}`)).body)).toEqual({
      events: [],
      cursor: next.cursor,
    });
    // A token that sees none of the stored events still gets the newest ID, so it starts from now next time.
    const carol = EventListSchema.parse((await call("GET", "/events", { as: "carol" })).body);
    expect(carol.events.map((event) => event.type)).toEqual(["board.status"]);
    expect((await call("GET", "/events?limit=0")).status).toBe(400);
  });

  it("lists the newest events with newest=true, oldest first, and a cursor to follow the farm from", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const list = async (query: string, as = "alice") =>
      EventListSchema.parse((await call("GET", `/events${query}`, { as })).body);
    expect(await list("?newest=true")).toEqual({ events: [], cursor: null });

    const lease = LeaseRequestResultSchema.parse((await call("POST", "/leases", { body: C6 })).body);
    if (lease.kind !== "lease") throw new Error("expected a lease");
    for (let i = 0; i < 3; i++) await call("POST", `/leases/${lease.lease.id}/renew`);
    const all = await list("");
    expect(all.events).toHaveLength(4);
    expect(await list("?newest=true&limit=2")).toEqual({ events: all.events.slice(-2), cursor: all.cursor });
    expect(await list("?newest=true")).toEqual(all);
    expect((await list("?newest=false&limit=2")).events).toEqual(all.events.slice(0, 2));
    // The newest event bob may see, not alice's newer ones.
    expect((await list("?newest=true&limit=1", "bob")).events.map((event) => event.type)).toEqual(["board.status"]);
    expect((await call("GET", `/events?newest=true&since=${all.cursor}`)).status).toBe(400);
  });

  it("answers cursor_expired for a cursor this store never gave, and the read without it works", async () => {
    const { call, addBoard, clock, repo } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    await call("POST", "/leases", { body: C6 });
    const before = EventListSchema.parse((await call("GET", "/events")).body);
    expect(before.cursor).not.toBeNull();

    expireLeaseAfterEventRetention(clock);
    expect(repo.pruneEvents(clock.now())).toBeGreaterThan(0);
    // The cursor's own event was pruned, but it is the highest pruned ID: nothing after it is missing.
    const kept = EventListSchema.parse((await call("GET", `/events?since=${before.cursor}`)).body);
    expect(kept.events.map((event) => event.type)).toEqual(["lease.ended", "board.status"]);
    for (const since of ["999999", "abc"]) {
      const res = await call("GET", `/events?since=${since}`);
      expect(res.status, String(since)).toBe(410);
      expect(ErrorBodySchema.parse(res.body).error).toMatchObject({
        code: "cursor_expired",
        retryable: false,
        details: { since },
      });
    }
    const again = EventListSchema.parse((await call("GET", "/events")).body);
    // The events emitted at idle expiry survive the prune.
    expect(again.events.map((event) => event.type)).toEqual(["lease.ended", "board.status"]);
  });
});

describe("the event bus", () => {
  it("keeps sending to the other subscribers when one throws, and calls close on each when it closes", async () => {
    const { bus, busErrors, engine, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const seen: string[] = [];
    const closed: string[] = [];
    const everything = { owner: { kind: "owner" as const, name: "owner" }, everything: true };
    bus.subscribe(
      everything,
      () => {
        throw new Error("subscriber failed");
      },
      () => closed.push("first"),
    );
    const stop = bus.subscribe(
      everything,
      (event) => seen.push(event.type),
      () => closed.push("second"),
    );
    engine.requestLease({ kind: "token", name: "alice" }, C6);
    expect(seen).toEqual(["board.status"]);
    expect(busErrors).toEqual([new Error("subscriber failed")]);

    stop();
    expect(bus.size).toBe(1);
    bus.close();
    expect(closed).toEqual(["first"]);
    expect(bus.size).toBe(0);
  });
});

describe("cursors after pruning", () => {
  it("refuses a cursor below the highest pruned ID although its row is a kept notification, and keeps one equal to it", async () => {
    const { call, addBoard, clock, repo } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const granted = LeaseRequestResultSchema.parse((await call("POST", "/leases", { body: C6 })).body);
    if (granted.kind !== "lease") throw new Error("expected a lease");
    await call("POST", `/leases/${granted.lease.id}/renew`);
    await call("POST", `/leases/${granted.lease.id}/renew`);
    const [notification, second, third] = EventListSchema.parse((await call("GET", "/events")).body).events.map(
      (event) => event.id,
    );
    // An unread notification is kept past the retention; the events after it are not.
    repo.db
      .update(eventTable)
      .set({ notification: true })
      .where(eq(eventTable.id, Number(notification)))
      .run();

    expireLeaseAfterEventRetention(clock);
    expect(repo.pruneEvents(clock.now())).toBe(2);
    expect(repo.eventsPrunedThrough()).toBe(Number(third));
    for (const since of [notification, second]) {
      const res = await call("GET", `/events?since=${since}`);
      expect(res.status, String(since)).toBe(410);
      expect(ErrorBodySchema.parse(res.body).error.code).toBe("cursor_expired");
    }
    // Nothing after the highest pruned ID was deleted: a client whose last event aged out missed nothing.
    const after = EventListSchema.parse((await call("GET", `/events?since=${third}`)).body);
    expect(after.events.map((event) => event.type)).toEqual(["lease.ended", "board.status"]);
    // A read without since starts after the mark, so its cursor is one the next read accepts.
    const fresh = EventListSchema.parse((await call("GET", "/events?limit=1")).body);
    expect(fresh.events.map((event) => event.type)).toEqual(["lease.ended"]);
    expect((await call("GET", `/events?since=${fresh.cursor}`)).status).toBe(200);
  });

  it("answers a read without since on an idle farm with a cursor at the mark, not at a kept notification below it", async () => {
    const { call, clock, repo } = await apiSetup();
    const old = new Date(clock.now().getTime() - EVENT_RETENTION_MS - 1);
    const ids = repo.db
      .insert(eventTable)
      .values(
        [true, false, false].map((notification) => ({
          type: "board.removed",
          level: "info" as const,
          at: old,
          data: { boardId: "c6-aaaaaa" },
          notification,
        })),
      )
      .returning({ id: eventTable.id })
      .all()
      .map((row) => row.id);
    expect(repo.pruneEvents(clock.now())).toBe(2);

    for (const as of ["alice", "owner"]) {
      const read = EventListSchema.parse((await call("GET", "/events", { as })).body);
      expect(read).toEqual({ events: [], cursor: String(ids[2]) });
      expect((await call("GET", "/events?newest=true", { as })).body).toEqual(read);
      const next = await call("GET", `/events?since=${read.cursor}`, { as });
      expect(next.status, as).toBe(200);
    }
  });
});

describe("deliverEvent", () => {
  const event = parseEvent({
    id: "7",
    type: "board.removed",
    at: "2026-11-27T10:00:00.000Z",
    level: "info",
    data: { boardId: "c6-aaaaaa" },
  }) as FarmEvent;

  function stub(readyState: number, bufferedAmount: number) {
    const sent: string[] = [];
    const closed: { code: number; reason: string }[] = [];
    const socket: EventSocket = {
      readyState,
      raw: { bufferedAmount },
      send: (data) => sent.push(data),
      close: (code, reason) => closed.push({ code, reason }),
    };
    return { socket, sent, closed };
  }

  it("sends the event as one JSON frame, and skips a socket that is not open", () => {
    const open = stub(1, MAX_BUFFERED_BYTES);
    expect(deliverEvent(open.socket, event)).toBe(true);
    expect(open.sent.map((frame) => JSON.parse(frame))).toEqual([event]);
    const closing = stub(2, 0);
    expect(deliverEvent(closing.socket, event)).toBe(true);
    expect(closing.sent).toEqual([]);
  });

  it("closes a subscriber with more than MAX_BUFFERED_BYTES unsent with 1013, and tells the caller to unsubscribe", () => {
    const slow = stub(1, MAX_BUFFERED_BYTES + 1);
    expect(deliverEvent(slow.socket, event)).toBe(false);
    expect(slow.sent).toEqual([]);
    expect(slow.closed).toEqual([EVENTS_CLOSE.slow]);
  });
});

describe("shutdown with WebSocket clients", () => {
  it("terminates a client that does not answer the close frame after the grace period", async () => {
    const { server } = await startTestServer({ resolve: bearerResolver });
    const stuck = await subscribe(server.url, "alice");
    await eventually(() => server.events.size === 1);
    // A client that stops reading never sees the close frame, so it never answers it.
    const raw = (stuck.socket as unknown as { _socket: { pause(): void; resume(): void } })._socket;
    raw.pause();
    const started = Date.now();
    await server.close();
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(WEBSOCKET_CLOSE_GRACE_MS - 50);
    expect(took).toBeLessThan(WEBSOCKET_CLOSE_GRACE_MS + 2000);
    // The 1001 frame may still be read from the kernel's buffer before the connection's end.
    raw.resume();
    expect([1001, 1006]).toContain((await stuck.closed).code);
  });

  it("closes a subscription made after the bus closed at once", async () => {
    const { bus } = await apiSetup();
    bus.close();
    const closed: string[] = [];
    const stop = bus.subscribe(
      { owner: { kind: "token", name: "alice" }, everything: false },
      () => {},
      () => closed.push("closed"),
    );
    expect(closed).toEqual(["closed"]);
    expect(bus.size).toBe(0);
    stop();
    bus.close();
  });
});
