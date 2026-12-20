import {
  BoardDetailSchema,
  BoardListSchema,
  ErrorBodySchema,
  getOperation,
  type Hardware,
  IDEMPOTENCY_KEY_HEADER,
  isDoneAnswer,
  type Lease,
  LeaseListSchema,
  LeaseRequestResultSchema,
  LeaseSchema,
  NoMatchingBoardDetailsSchema,
  SESSION_HEADER,
  type Ticket,
  TicketSchema,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { EMPTY_LOG_CURSOR } from "../../src/api/leases.ts";
import { IDEMPOTENCY_KEY_TTL_MS } from "../../src/db/repository.ts";
import { board, idempotencyKey } from "../../src/db/schema.ts";
import { insertBoard, startTestServer } from "../helpers.ts";
import { expectValidEvents, flush, types } from "../leases/helpers.ts";
import { ALICE, agent, apiSetup, BOB } from "./helpers.ts";

const C6 = { selector: { chip: "esp32c6" } };

function asLease(body: unknown): Lease {
  const result = LeaseRequestResultSchema.parse(body);
  if (result.kind !== "lease") throw new Error(`expected a lease, got ${JSON.stringify(body)}`);
  return result.lease;
}

function asTicket(body: unknown): Ticket {
  const result = LeaseRequestResultSchema.parse(body);
  if (result.kind !== "ticket") throw new Error(`expected a ticket, got ${JSON.stringify(body)}`);
  return result.ticket;
}

const errorOf = (body: unknown) => ErrorBodySchema.parse(body).error;

describe("POST /leases", () => {
  it("answers 201 with a lease when a board is free, 202 with a ticket when none is, both in the shared schemas", async () => {
    const { call, addBoard, repo } = await apiSetup();
    addBoard({ id: "c6-aaaaaa", tags: ["psram"] });
    const hardware: Hardware = {
      description: "ESP32-C6FH4 (QFN32) (revision v0.2)",
      model: "ESP32-C6FH4",
      package: "QFN32",
      revision: "v0.2",
      features: ["Wi-Fi 6", "BT 5 (LE)"],
      crystal: "40MHz",
      usbMode: null,
      mac: "40:4c:ca:5a:7b:2c",
      eui64: null,
      flash: { manufacturer: "46", device: "4016", size: 4194304, type: null, voltage: null },
      esptool: "5.7.0",
      probedAt: "2026-11-27T09:00:00.000Z",
    };
    repo.db.update(board).set({ hardware }).where(eq(board.id, "c6-aaaaaa")).run();
    const listed = await call("GET", "/boards");
    expect(BoardListSchema.parse(listed.body).boards[0]?.hardware).toEqual(hardware);

    const granted = await call("POST", "/leases", { body: { ...C6, label: "blink test" } });
    expect(granted.status).toBe(201);
    const lease = asLease(granted.body);
    expect(lease).toMatchObject({
      state: "active",
      mode: "normal",
      owner: ALICE,
      label: "blink test",
      idleTimeout: 300,
      operation: null,
      ended: null,
      items: [
        {
          board: {
            id: "c6-aaaaaa",
            family: "esp",
            chip: "esp32c6",
            slot: "1-2:1",
            tags: ["psram"],
            interfaces: [{ type: "uart", present: true }],
            capabilities: { flash: true, power_cycle: "emulated" },
            hardware,
          },
          selector: { chip: "esp32c6" },
          interface: "uart",
          tunnelConnected: false,
          logCursor: EMPTY_LOG_CURSOR,
        },
      ],
    });
    // A lease granted at once is claimed by its request, and its deadlines are absolute (plan R22).
    expect(lease.claimedAt).toBe(lease.createdAt);
    expect(Date.parse(lease.idleExpiresAt ?? "") - Date.parse(lease.createdAt)).toBe(300_000);
    expect(lease.hardExpiresAt).not.toBeNull();

    const queued = await call("POST", "/leases", { as: "bob", body: { ...C6, idleTimeout: 60 } });
    expect(queued.status).toBe(202);
    const ticket = asTicket(queued.body);
    expect(ticket).toMatchObject({ state: "waiting", owner: BOB, position: 1, idleTimeout: 60, leaseId: null });
    expect(ticket.heartbeatExpiresAt).not.toBeNull();
  });

  it("refuses a selector no board can serve with no_matching_board and the chips that can be leased", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const res = await call("POST", "/leases", { body: { selector: { chip: "esp32h2" } } });
    expect(res.status).toBe(409);
    expect(errorOf(res.body)).toMatchObject({
      code: "no_matching_board",
      details: { available: { chips: ["esp32c6"] } },
    });
  });

  it("names an offline board that a boardId selector asks for, in the message and details.unavailable", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-8e97f7", status: "offline" });
    addBoard({ id: "s3-aaaaaa", chip: "esp32s3" });
    const res = await call("POST", "/leases", { body: { selector: { boardId: "c6-8e97f7" } } });
    expect(res.status).toBe(409);
    const error = errorOf(res.body);
    expect(error).toMatchObject({
      code: "no_matching_board",
      retryable: false,
      details: {
        available: { chips: ["esp32s3"] },
        unavailable: [{ boardId: "c6-8e97f7", status: "offline", unavailableReason: { code: "offline" } }],
      },
    });
    expect(error.message).toMatch(
      /^Board c6-8e97f7 is offline \(last seen \S+Z\); a request does not wait for an offline board\.$/,
    );
    expect(NoMatchingBoardDetailsSchema.parse(error.details).unavailable?.[0]?.lastSeenAt).toMatch(/Z$/);
  });

  it("refuses a body that does not match the schema, naming the field", async () => {
    const { call } = await apiSetup();
    const res = await call("POST", "/leases", { body: { selector: { chip: "esp32c6" }, idleTimeout: 5 } });
    expect(res.status).toBe(400);
    expect(errorOf(res.body)).toMatchObject({
      code: "invalid_request",
      details: { target: "json", issues: [{ path: ["idleTimeout"] }] },
    });
  });

  it("refuses a label with a newline, with the message the documentation quotes", async () => {
    const { call } = await apiSetup();
    const res = await call("POST", "/leases", { body: { selector: { chip: "esp32c6" }, label: "a\nb" } });
    expect(res.status).toBe(400);
    expect(errorOf(res.body)).toMatchObject({
      code: "invalid_request",
      message: "label: must not contain control characters, line separators or text direction marks.",
    });
  });
});

describe("POST /leases with Idempotency-Key", () => {
  it("returns the same lease, then the same ticket, for the same key within 10 minutes", async () => {
    const { call, addBoard, engine } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const headers = { [IDEMPOTENCY_KEY_HEADER]: "key-1" };

    const first = await call("POST", "/leases", { body: C6, headers });
    const again = await call("POST", "/leases", { body: { ...C6, idleTimeout: 300 }, headers });
    expect(again.status).toBe(201);
    expect(asLease(again.body).id).toBe(asLease(first.body).id);
    expect(engine.listLeases(ALICE)).toHaveLength(1);

    const ticketHeaders = { [IDEMPOTENCY_KEY_HEADER]: "key-2" };
    const queued = await call("POST", "/leases", { as: "bob", body: C6, headers: ticketHeaders });
    const repeated = await call("POST", "/leases", { as: "bob", body: C6, headers: ticketHeaders });
    expect(repeated.status).toBe(202);
    expect(asTicket(repeated.body).id).toBe(asTicket(queued.body).id);
    expect(asTicket(repeated.body).position).toBe(1);
  });

  it("returns a granted ticket with its leaseId, and keeps keys per token", async () => {
    const { call, addBoard, cleanup } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const held = asLease((await call("POST", "/leases", { body: C6 })).body);
    const headers = { [IDEMPOTENCY_KEY_HEADER]: "shared-key" };
    const ticket = asTicket((await call("POST", "/leases", { as: "bob", body: C6, headers })).body);

    await call("DELETE", `/leases/${held.id}`);
    cleanup.finish("c6-aaaaaa");
    await flush();
    const replay = await call("POST", "/leases", { as: "bob", body: C6, headers });
    expect(replay.status).toBe(202);
    expect(asTicket(replay.body)).toMatchObject({ id: ticket.id, state: "granted", position: null });
    expect(asTicket(replay.body).leaseId).not.toBeNull();

    // The same key from another token is that token's own request.
    const carol = await call("POST", "/leases", { as: "carol", body: C6, headers });
    expect(carol.status).toBe(202);
    expect(asTicket(carol.body).id).not.toBe(ticket.id);
  });

  it("forgets a key after 10 minutes and refuses a key reused with another body", async () => {
    const { call, addBoard, clock, repo } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    addBoard({ id: "c6-bbbbbb" });
    const headers = { [IDEMPOTENCY_KEY_HEADER]: "key-1" };
    const first = asLease((await call("POST", "/leases", { body: C6, headers })).body);

    const other = await call("POST", "/leases", { body: { selector: { boardId: "c6-bbbbbb" } }, headers });
    expect(other.status).toBe(400);
    expect(errorOf(other.body)).toMatchObject({ code: "invalid_request", details: { header: "Idempotency-Key" } });

    clock.advance(IDEMPOTENCY_KEY_TTL_MS);
    const later = await call("POST", "/leases", { body: C6, headers });
    expect(later.status).toBe(201);
    expect(asLease(later.body).id).not.toBe(first.id);
    // The expired row was replaced, not duplicated.
    expect(repo.db.select().from(idempotencyKey).all()).toHaveLength(1);
  });

  it("refuses a key that is not 1 to 255 visible ASCII characters", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    for (const key of ["x".repeat(256), "with space"]) {
      const res = await call("POST", "/leases", { body: C6, headers: { [IDEMPOTENCY_KEY_HEADER]: key } });
      expect(res.status, key).toBe(400);
      expect(errorOf(res.body)).toMatchObject({ code: "invalid_request", details: { target: "header" } });
    }
  });

  it("is the only resend rule that needs the key", () => {
    expect(getOperation("createLease").resend).toBe("with-idempotency-key");
  });
});

describe("GET /leases", () => {
  it("with owner=me&active=true lists only the caller's active leases", async () => {
    const { call, addBoard, clock } = await apiSetup();
    for (const id of ["c6-aaaaaa", "c6-bbbbbb", "c6-cccccc"]) addBoard({ id });
    const released = asLease((await call("POST", "/leases", { body: C6 })).body);
    await call("DELETE", `/leases/${released.id}`);
    clock.advance(1000);
    const active = asLease((await call("POST", "/leases", { body: C6 })).body);
    await call("POST", "/leases", { as: "bob", body: C6 });

    const mine = await call("GET", "/leases?owner=me&active=true");
    expect(mine.status).toBe(200);
    expect(LeaseListSchema.parse(mine.body).leases.map((lease) => lease.id)).toEqual([active.id]);
    const all = LeaseListSchema.parse((await call("GET", "/leases")).body).leases;
    expect(all.map((lease) => [lease.id, lease.state])).toEqual([
      [released.id, "ended"],
      [active.id, "active"],
    ]);
    const ended = LeaseListSchema.parse((await call("GET", "/leases?active=false")).body).leases;
    expect(ended.map((lease) => lease.ended?.reason)).toEqual(["released"]);
    expect((await call("GET", "/leases?active=yes")).status).toBe(400);
  });

  it("returns the newest limit leases, oldest first, 100 by default", async () => {
    const { call, addBoard, clock, cleanup } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const lease = asLease((await call("POST", "/leases", { body: { selector: { boardId: "c6-aaaaaa" } } })).body);
      ids.push(lease.id);
      await call("DELETE", `/leases/${lease.id}`);
      cleanup.finish("c6-aaaaaa");
      await flush();
      clock.advance(1000);
    }
    const newest = LeaseListSchema.parse((await call("GET", "/leases?limit=2")).body).leases;
    expect(newest.map((lease) => lease.id)).toEqual(ids.slice(1));
    expect(LeaseListSchema.parse((await call("GET", "/leases")).body).leases).toHaveLength(3);
    for (const limit of ["0", "1001", "x"]) expect((await call("GET", `/leases?limit=${limit}`)).status).toBe(400);
  });

  it("is not activity: listing leaves the idle deadline where it was", async () => {
    const { call, addBoard, clock } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const lease = asLease((await call("POST", "/leases", { body: C6 })).body);
    clock.advance(60_000);
    const [listed] = LeaseListSchema.parse((await call("GET", "/leases?owner=me")).body).leases;
    expect(listed?.idleExpiresAt).toBe(lease.idleExpiresAt);
  });
});

describe("POST /leases with Boardyard-Session", () => {
  it("stores each session on its lease, so two sessions of one token tell their leases apart", async () => {
    const { call, addBoard, cleanup, clock } = await apiSetup();
    for (const id of ["c6-aaaaaa", "c6-bbbbbb"]) addBoard({ id });
    const first = asLease(
      (await call("POST", "/leases", { body: C6, headers: { [SESSION_HEADER]: "session-1" } })).body,
    );
    clock.advance(1000);
    const second = asLease(
      (await call("POST", "/leases", { body: C6, headers: { [SESSION_HEADER]: "session-2" } })).body,
    );
    expect([first.session, second.session]).toEqual(["session-1", "session-2"]);

    // A ticket keeps its session until it is granted, and its lease carries it.
    const ticket = asTicket(
      (await call("POST", "/leases", { body: C6, headers: { [SESSION_HEADER]: "session-3" } })).body,
    );
    // Listing does not depend on the caller's session: the token's leases are listed, each with its own.
    const listed = await call("GET", "/leases?owner=me&active=true", { headers: { [SESSION_HEADER]: "session-1" } });
    expect(LeaseListSchema.parse(listed.body).leases.map((lease) => [lease.id, lease.session])).toEqual([
      [first.id, "session-1"],
      [second.id, "session-2"],
    ]);
    await call("DELETE", `/leases/${first.id}`);
    cleanup.finish("c6-aaaaaa");
    await flush();
    const granted = TicketSchema.parse((await call("GET", `/tickets/${ticket.id}`)).body);
    expect(granted.state).toBe("granted");
    const lease = LeaseSchema.parse((await call("GET", `/leases/${granted.leaseId}`)).body);
    expect(lease.session).toBe("session-3");

    // Without the header, the lease names no session.
    await call("DELETE", `/leases/${second.id}`);
    cleanup.finish("c6-bbbbbb");
    await flush();
    expect(asLease((await call("POST", "/leases", { body: C6 })).body).session).toBeNull();
  });

  it("refuses a session that is not 1 to 128 visible ASCII characters", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    for (const session of ["x".repeat(129), "with space"]) {
      const res = await call("POST", "/leases", { body: C6, headers: { [SESSION_HEADER]: session } });
      expect(res.status, session).toBe(400);
      expect(errorOf(res.body)).toMatchObject({ code: "invalid_request", details: { target: "header" } });
    }
  });
});

describe("GET, renew and DELETE /leases/:id", () => {
  it("reads and renews a lease, each moving its idle deadline, then releases it", async () => {
    const { call, addBoard, clock, events } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const lease = asLease((await call("POST", "/leases", { body: C6 })).body);

    clock.advance(100_000);
    const read = LeaseSchema.parse((await call("GET", `/leases/${lease.id}`)).body);
    expect(Date.parse(read.idleExpiresAt ?? "")).toBe(Date.parse(lease.idleExpiresAt ?? "") + 100_000);

    clock.advance(100_000);
    const renewed = await call("POST", `/leases/${lease.id}/renew`);
    expect(renewed.status).toBe(200);
    expect(Date.parse(LeaseSchema.parse(renewed.body).idleExpiresAt ?? "")).toBe(
      Date.parse(lease.idleExpiresAt ?? "") + 200_000,
    );
    expect((await call("POST", `/leases/${lease.id}/renew`, { body: {} })).status).toBe(200);
    const until = await call("POST", `/leases/${lease.id}/renew`, { body: { until: "2026-12-01T00:00:00Z" } });
    expect(errorOf(until.body)).toMatchObject({ code: "invalid_request", details: { field: "until" } });

    const released = await call("DELETE", `/leases/${lease.id}`);
    expect(released.status).toBe(200);
    expect(LeaseSchema.parse(released.body)).toMatchObject({
      state: "ended",
      ended: { reason: "released", boardId: null },
      items: [{ logCursor: EMPTY_LOG_CURSOR }],
    });
    expectValidEvents(events);
    expect(types(events).filter((type) => type.startsWith("lease."))).toEqual([
      "lease.renewed",
      "lease.renewed",
      "lease.ended",
    ]);
  });

  it("answers lease_ended with the reason on an ended lease, and a repeated release with the done answer", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const lease = asLease((await call("POST", "/leases", { body: C6 })).body);
    await call("DELETE", `/leases/${lease.id}`);
    for (const [method, path] of [
      ["GET", `/leases/${lease.id}`],
      ["POST", `/leases/${lease.id}/renew`],
      ["DELETE", `/leases/${lease.id}`],
    ] as const) {
      const res = await call(method, path);
      expect(res.status, `${method} ${path}`).toBe(410);
      const error = errorOf(res.body);
      expect(error).toMatchObject({
        code: "lease_ended",
        reason: "released",
        details: { end: { reason: "released" } },
      });
      if (method === "DELETE") expect(isDoneAnswer(getOperation("releaseLease"), error)).toBe(true);
    }
  });

  it("answers lease_not_owned to another token, and not_found for an unknown lease", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const lease = asLease((await call("POST", "/leases", { body: C6 })).body);
    for (const [method, path] of [
      ["GET", `/leases/${lease.id}`],
      ["POST", `/leases/${lease.id}/renew`],
      ["DELETE", `/leases/${lease.id}`],
    ] as const) {
      const res = await call(method, path, { as: "bob" });
      expect(res.status).toBe(403);
      expect(errorOf(res.body).code).toBe("lease_not_owned");
    }
    expect(errorOf((await call("GET", "/leases/lease_nope")).body).code).toBe("not_found");
    expect(errorOf((await call("GET", "/leases/not%20an%20id")).body).code).toBe("invalid_request");
  });
});

describe("tickets", () => {
  it("GET /tickets/:id on a granted ticket returns the leaseId, and the lease is claimed by its first call", async () => {
    const { call, addBoard, cleanup } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const held = asLease((await call("POST", "/leases", { body: C6 })).body);
    const ticket = asTicket((await call("POST", "/leases", { as: "bob", body: C6 })).body);

    await call("DELETE", `/leases/${held.id}`);
    expect(TicketSchema.parse((await call("GET", `/tickets/${ticket.id}`, { as: "bob" })).body).state).toBe("waiting");
    cleanup.finish("c6-aaaaaa");
    await flush();

    const granted = TicketSchema.parse((await call("GET", `/tickets/${ticket.id}`, { as: "bob" })).body);
    expect(granted).toMatchObject({ state: "granted", position: null, heartbeatExpiresAt: null });
    expect(granted.leaseId).not.toBeNull();
    const heartbeat = TicketSchema.parse((await call("POST", `/tickets/${ticket.id}/heartbeat`, { as: "bob" })).body);
    expect(heartbeat.leaseId).toBe(granted.leaseId);

    const lease = LeaseSchema.parse((await call("GET", `/leases/${granted.leaseId}`, { as: "bob" })).body);
    expect(lease.claimedAt).not.toBeNull();
    expect(lease.items[0]?.board.id).toBe("c6-aaaaaa");
  });

  it("heartbeats a waiting ticket, cancels it, and answers a repeated cancel with the done answer", async () => {
    const { call, addBoard, clock } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    await call("POST", "/leases", { body: C6 });
    const ticket = asTicket((await call("POST", "/leases", { as: "bob", body: C6 })).body);

    clock.advance(10_000);
    const beat = TicketSchema.parse((await call("POST", `/tickets/${ticket.id}/heartbeat`, { as: "bob" })).body);
    expect(Date.parse(beat.heartbeatExpiresAt ?? "")).toBe(Date.parse(ticket.heartbeatExpiresAt ?? "") + 10_000);
    expect(errorOf((await call("GET", `/tickets/${ticket.id}`)).body).code).toBe("ticket_not_owned");

    const cancelled = TicketSchema.parse((await call("DELETE", `/tickets/${ticket.id}`, { as: "bob" })).body);
    expect(cancelled).toMatchObject({
      state: "cancelled",
      position: null,
      ended: { error: { code: "ticket_cancelled" } },
    });
    const again = await call("DELETE", `/tickets/${ticket.id}`, { as: "bob" });
    expect(again.status).toBe(410);
    expect(isDoneAnswer(getOperation("cancelTicket"), errorOf(again.body))).toBe(true);
    expect(errorOf((await call("POST", `/tickets/${ticket.id}/heartbeat`, { as: "bob" })).body)).toMatchObject({
      code: "ticket_cancelled",
      reason: "client",
    });
    expect(errorOf((await call("GET", "/tickets/ticket_nope")).body).code).toBe("not_found");
  });
});

describe("GET /boards/:id", () => {
  it("returns the board with its recent leases, newest first", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    const first = asLease((await call("POST", "/leases", { body: C6 })).body);
    await call("DELETE", `/leases/${first.id}`);
    const res = await call("GET", "/boards/c6-aaaaaa");
    expect(res.status).toBe(200);
    const detail = BoardDetailSchema.parse(res.body);
    expect(detail).toMatchObject({ id: "c6-aaaaaa", status: "cleaning", holder: null });
    expect(detail.recentLeases).toEqual([
      {
        leaseId: first.id,
        owner: ALICE,
        mode: "normal",
        createdAt: first.createdAt,
        endedAt: expect.any(String),
        endReason: "released",
      },
    ]);
    expect(errorOf((await call("GET", "/boards/c6-ffffff")).body)).toMatchObject({
      code: "not_found",
      message: "No board c6-ffffff.",
    });
    expect((await call("GET", "/boards/NOPE")).status).toBe(400);
  });
});

describe("over HTTP against a running server", () => {
  it("completes acquire, renew and release with the default cleanup", async () => {
    const owner = agent("laptop-claude");
    const { server } = await startTestServer({ resolve: () => owner });
    insertBoard(server.repo, { id: "c6-a1b2c3", port: 1 });
    const api = `${server.url}/api/v1`;
    const json = { "content-type": "application/json" };

    const acquired = await fetch(`${api}/leases`, {
      method: "POST",
      headers: { ...json, [IDEMPOTENCY_KEY_HEADER]: "acquire-1" },
      body: JSON.stringify({ selector: { chip: "esp32c6", tags: ["psram"] } }),
    });
    expect(acquired.status).toBe(201);
    const lease = asLease(await acquired.json());

    const renewed = await fetch(`${api}/leases/${lease.id}/renew`, { method: "POST" });
    expect(renewed.status).toBe(200);
    expect(LeaseSchema.parse(await renewed.json()).state).toBe("active");

    const released = await fetch(`${api}/leases/${lease.id}`, { method: "DELETE" });
    expect(LeaseSchema.parse(await released.json()).ended?.reason).toBe("released");
    const mine = LeaseListSchema.parse(await (await fetch(`${api}/leases?owner=me&active=true`)).json());
    expect(mine.leases).toEqual([]);
  });
});
