// The owner routes the web UI's views read (plan U25): the slots, the queue and removing a ticket, every owner's
// leases, a lease's session log for the owner, and the bounds of the lease settings.

import {
  ErrorBodySchema,
  getOperation,
  isDoneAnswer,
  LEASE_SETTING_MAX,
  LeaseListSchema,
  LeaseRequestResultSchema,
  LeaseSettingsSchema,
  type LogRead,
  LogReadSchema,
  SlotListSchema,
  SlotSchema,
  TicketListSchema,
  TicketSchema,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { emptyLogCursors } from "../../src/api/leases.ts";
import { createApp } from "../../src/app.ts";
import { hub, slot } from "../../src/db/schema.ts";
import { EventBus } from "../../src/events/bus.ts";
import { LONG_LEASE_LIMIT_KEY } from "../../src/leases/settings.ts";
import type { PowerVerifier } from "../../src/power/verification.ts";
import { LogRetention } from "../../src/serial/retention.ts";
import { MemoryLogger } from "../helpers.ts";
import { flush, setup, types } from "../leases/helpers.ts";
import { ALICE, apiSetup, bearerResolver } from "./helpers.ts";

const C6 = { selector: { chip: "esp32c6" } };
const errorOf = (body: unknown) => ErrorBodySchema.parse(body).error;

function idOf(body: unknown): string {
  const result = LeaseRequestResultSchema.parse(body);
  return result.kind === "lease" ? result.lease.id : result.ticket.id;
}

describe("GET /slots", () => {
  it("lists every recorded slot by hub and port, with the board present in it and its power", async () => {
    const { call, addBoard, repo, clock } = await apiSetup();
    addBoard({ id: "c6-aaaaaa", port: 2 });
    addBoard({ id: "c6-bbbbbb", port: 1, status: "offline" });
    repo.db.insert(slot).values({ id: "1-2:3", hubPath: "1-2", port: 3, firstSeenAt: clock.now() }).run();
    repo.db.insert(hub).values({ path: "1-1", vid: "05e3", pid: "0610", firstSeenAt: clock.now() }).run();
    repo.db.insert(slot).values({ id: "1-1:4", hubPath: "1-1", port: 4, firstSeenAt: clock.now() }).run();

    const res = await call("GET", "/slots", { as: "owner" });
    expect(res.status).toBe(200);
    const { slots } = SlotListSchema.parse(res.body);
    expect(slots.map((each) => [each.id, each.boardId])).toEqual([
      ["1-1:4", null],
      ["1-2:1", null],
      ["1-2:2", "c6-aaaaaa"],
      ["1-2:3", null],
    ]);
    expect(slots[2]).toMatchObject({
      hub: { vid: "0bda", pid: "5411", path: "1-2" },
      port: 2,
      usb3Twin: null,
      power: { backend: "none", verdict: "unverified", state: "unknown" },
    });
    expect(errorOf((await call("GET", "/slots")).body).code).toBe("forbidden");
  });
});

describe("POST /slots/:id/power/verify", () => {
  it("starts the owner's check again of a slot and answers the slot back at unverified", async () => {
    const base = await apiSetup();
    base.addBoard({ id: "c6-aaaaaa", port: 2 });
    const recheck = vi.fn((slotId: string) => {
      base.repo.db.update(slot).set({ powerVerdict: "unverified" }).where(eq(slot.id, slotId)).run();
      return { backend: "none" as const, verdict: "unverified" as const, state: "unknown" as const };
    });
    base.repo.db.update(slot).set({ powerVerdict: "none" }).where(eq(slot.id, "1-2:2")).run();
    const app = createApp({
      resolve: bearerResolver,
      services: {
        dataDir: base.dataDir,
        repo: base.repo,
        engine: base.engine,
        events: base.bus,
        retention: new LogRetention(base.repo, base.dataDir, base.logger),
        logCursor: emptyLogCursors,
        powerVerifier: { recheck } as unknown as PowerVerifier,
      },
      logger: base.logger,
    });
    const post = (path: string, as = "owner") =>
      app.request(`/api/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${as}` } });

    const res = await post("/slots/1-2:2/power/verify");
    expect(res.status).toBe(202);
    expect(SlotSchema.parse(await res.json())).toMatchObject({ id: "1-2:2", power: { verdict: "unverified" } });
    expect(recheck).toHaveBeenCalledExactlyOnceWith("1-2:2");
    expect(errorOf(await (await post("/slots/9-9:9/power/verify")).json()).code).toBe("not_found");
    expect(errorOf(await (await post("/slots/1-2:2/power/verify", "alice")).json()).code).toBe("forbidden");
  });

  it("answers capability_missing on a server that cannot switch hub ports", async () => {
    const { call, addBoard } = await apiSetup();
    addBoard({ id: "c6-aaaaaa", port: 2 });
    const res = await call("POST", "/slots/1-2:2/power/verify", { as: "owner" });
    expect(res.status).toBe(409);
    expect(errorOf(res.body)).toMatchObject({ code: "capability_missing", details: { capability: "power" } });
  });
});

describe("the queue", () => {
  it("lists the waiting tickets in queue order, every owner's for the owner only, and lets the owner remove any", async () => {
    const { call, addBoard, events } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    await call("POST", "/leases", { body: C6 });
    const bob = idOf((await call("POST", "/leases", { as: "bob", body: C6 })).body);
    const carol = idOf((await call("POST", "/leases", { as: "carol", body: C6 })).body);
    expect(types(events).filter((type) => type === "ticket.queued")).toHaveLength(2);

    const listed = TicketListSchema.parse((await call("GET", "/tickets?owner=all", { as: "owner" })).body).tickets;
    expect(listed.map((ticket) => [ticket.id, ticket.owner.name, ticket.position])).toEqual([
      [bob, "bob", 1],
      [carol, "carol", 2],
    ]);
    // Without owner=all, every caller gets its own tickets only, the owner too; owner=all is the owner's alone.
    expect(TicketListSchema.parse((await call("GET", "/tickets", { as: "owner" })).body).tickets).toEqual([]);
    const own = TicketListSchema.parse((await call("GET", "/tickets?owner=me", { as: "carol" })).body).tickets;
    expect(own.map((ticket) => [ticket.id, ticket.position])).toEqual([[carol, 2]]);
    expect(TicketListSchema.parse((await call("GET", "/tickets")).body).tickets).toEqual([]);
    expect(errorOf((await call("GET", "/tickets?owner=all", { as: "carol" })).body)).toMatchObject({
      code: "forbidden",
      message: "Only the farm owner can list every owner's tickets (owner=all).",
    });
    expect(errorOf((await call("GET", "/tickets?owner=bob", { as: "carol" })).body).code).toBe("invalid_request");
    expect(errorOf((await call("POST", `/tickets/${bob}/remove`)).body).code).toBe("forbidden");

    const removed = TicketSchema.parse((await call("POST", `/tickets/${bob}/remove`, { as: "owner" })).body);
    expect(removed).toMatchObject({ state: "cancelled", position: null });
    const again = await call("POST", `/tickets/${bob}/remove`, { as: "owner" });
    expect(isDoneAnswer(getOperation("removeTicket"), errorOf(again.body))).toBe(true);
    expect(errorOf((await call("POST", `/tickets/${bob}/heartbeat`, { as: "bob" })).body)).toMatchObject({
      code: "ticket_cancelled",
      reason: "owner",
    });
    const left = TicketListSchema.parse((await call("GET", "/tickets?owner=all", { as: "owner" })).body).tickets;
    expect(left.map((ticket) => [ticket.id, ticket.position])).toEqual([[carol, 1]]);
    expect(errorOf((await call("POST", "/tickets/ticket_nope/remove", { as: "owner" })).body).code).toBe("not_found");
  });
});

describe("GET /leases?owner=all", () => {
  it("lists every owner's leases to the farm owner, and refuses agent tokens", async () => {
    const { call, addBoard, clock } = await apiSetup();
    addBoard({ id: "c6-aaaaaa" });
    addBoard({ id: "c6-bbbbbb" });
    const alice = idOf((await call("POST", "/leases", { body: C6 })).body);
    clock.advance(1000);
    const bob = idOf((await call("POST", "/leases", { as: "bob", body: C6 })).body);
    await call("DELETE", `/leases/${alice}`);

    const all = LeaseListSchema.parse((await call("GET", "/leases?owner=all", { as: "owner" })).body).leases;
    expect(all.map((lease) => [lease.id, lease.owner.name, lease.state])).toEqual([
      [alice, "alice", "ended"],
      [bob, "bob", "active"],
    ]);
    const active = LeaseListSchema.parse((await call("GET", "/leases?owner=all&active=true", { as: "owner" })).body);
    expect(active.leases.map((lease) => lease.id)).toEqual([bob]);
    expect(LeaseListSchema.parse((await call("GET", "/leases", { as: "owner" })).body).leases).toEqual([]);
    const refused = await call("GET", "/leases?owner=all");
    expect(refused.status).toBe(403);
    expect(errorOf(refused.body)).toMatchObject({
      code: "forbidden",
      message: "Only the farm owner can list every owner's leases (owner=all).",
    });
  });
});

describe("GET /leases/:id/session-log", () => {
  async function logSetup() {
    const base = await setup();
    const reads: { leaseId: string; boardId: string; format: string; since?: string }[] = [];
    const answer = (boardId: string): LogRead => ({
      format: "lines",
      boardId,
      entries: [{ kind: "line", us: 5, at: "2026-12-03T10:00:00.000Z", dir: "rx", text: "I (31) boot" }],
      cursor: "c_1",
      truncated: false,
    });
    const logger = new MemoryLogger();
    const app = createApp({
      resolve: bearerResolver,
      services: {
        dataDir: base.dataDir,
        repo: base.repo,
        engine: base.engine,
        events: new EventBus(base.engine.scheduler, base.repo.db, () => {}),
        retention: new LogRetention(base.repo, base.dataDir, logger),
        logCursor: emptyLogCursors,
        readLog: async (read) => {
          reads.push(read);
          return answer(read.boardId);
        },
      },
      logger,
    });
    const call = async (path: string, as = "owner") => {
      const res = await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${as}` } });
      return { status: res.status, body: (await res.json()) as unknown };
    };
    return { ...base, reads, call };
  }

  it("reads any lease's log for the owner, ended ones included, without counting as activity", async () => {
    const { engine, addBoard, clock, reads, call } = await logSetup();
    addBoard({ id: "c6-aaaaaa" });
    addBoard({ id: "c6-bbbbbb" });
    const ended = engine.requestLease(ALICE, C6);
    const active = engine.requestLease(ALICE, C6);
    if (ended.kind !== "lease" || active.kind !== "lease") throw new Error("expected leases");
    engine.releaseLease(ALICE, ended.lease.id);

    const old = await call(`/leases/${ended.lease.id}/session-log?since=c_0`);
    expect(old.status).toBe(200);
    expect(LogReadSchema.parse(old.body)).toMatchObject({ boardId: "c6-aaaaaa", cursor: "c_1" });
    expect(reads.at(-1)).toMatchObject({ leaseId: ended.lease.id, boardId: "c6-aaaaaa", since: "c_0" });

    const before = engine.getLease(active.lease.id)?.idleExpiresAt;
    clock.advance(60_000);
    expect((await call(`/leases/${active.lease.id}/session-log`)).status).toBe(200);
    expect(engine.getLease(active.lease.id)?.idleExpiresAt).toBe(before);

    expect(errorOf((await call(`/leases/${active.lease.id}/session-log`, "alice")).body).code).toBe("forbidden");
    expect(errorOf((await call("/leases/lease_nope/session-log")).body).code).toBe("not_found");
    expect(errorOf((await call(`/leases/${active.lease.id}/session-log?board=c6-aaaaaa`)).body).code).toBe(
      "board_not_in_lease",
    );
  });
});

describe("PATCH /settings", () => {
  it("accepts each setting up to its maximum and refuses more", async () => {
    const { call } = await apiSetup();
    const top = await call("PATCH", "/settings", { as: "owner", body: LEASE_SETTING_MAX });
    expect(top.status).toBe(200);
    expect(LeaseSettingsSchema.parse(top.body)).toEqual(LEASE_SETTING_MAX);
    for (const [name, max] of Object.entries(LEASE_SETTING_MAX)) {
      const over = await call("PATCH", "/settings", { as: "owner", body: { [name]: max + 1 } });
      expect(over.status, name).toBe(400);
      expect(errorOf(over.body).code).toBe("invalid_request");
    }
  });

  it("sets and removes the long-lease cap, and a removed cap grants the long ticket it kept waiting", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const until = new Date(t.clock.now().getTime() + 86_400_000).toISOString();
    const long = { selector: { chip: "esp32c6" }, mode: "long", until };
    const request = async (body: object) =>
      LeaseRequestResultSchema.parse((await t.call("POST", "/leases", { as: "owner", body })).body);
    await request(long);
    const normal = await request({ ...C6, idleTimeout: 1800 });
    // Queued while no cap is set; the owner's tickets need no heartbeat.
    const waiting = await request(long);
    if (normal.kind !== "lease" || waiting.kind !== "ticket") throw new Error("expected a lease and a ticket");

    const capped = await t.call("PATCH", "/settings", { as: "owner", body: { longLeaseLimitPerChip: 1 } });
    expect(LeaseSettingsSchema.parse(capped.body).longLeaseLimitPerChip).toBe(1);
    expect((await t.call("DELETE", `/leases/${normal.lease.id}`, { as: "owner" })).status).toBe(200);
    t.cleanup.finish(normal.lease.items[0]?.board.id as string);
    await flush();
    const ticketState = async () =>
      TicketSchema.parse((await t.call("GET", `/tickets/${waiting.ticket.id}`, { as: "owner" })).body).state;
    expect(await ticketState()).toBe("waiting");

    const removed = await t.call("PATCH", "/settings", { as: "owner", body: { longLeaseLimitPerChip: null } });
    expect(LeaseSettingsSchema.parse(removed.body).longLeaseLimitPerChip).toBeNull();
    expect(t.repo.getSetting(LONG_LEASE_LIMIT_KEY)).toBeUndefined();
    expect(await ticketState()).toBe("granted");
  });
});
