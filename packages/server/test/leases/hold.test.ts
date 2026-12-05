// Manual holds (plan R9, U26, KTD12): a lease of the owner with no deadline, which follows the board's fingerprint
// across slots, keeps a ticket that names the board waiting, takes a leased board only by force release, and is
// placed only by the owner.

import { BoardyardError, ErrorBodySchema, LeaseSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { BoardRegistry } from "../../src/boards/registry.ts";
import { board, event as eventTable } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { DriverRegistry } from "../../src/drivers/registry.ts";
import { type LeaseRequestOutcome, UNSATISFIABLE_AFTER_MS } from "../../src/leases/engine.ts";
import { HOLD_DETAIL } from "../../src/leases/hold.ts";
import { LEASE_SETTINGS } from "../../src/leases/settings.ts";
import { reservedBoards } from "../../src/leases/store.ts";
import { apiSetup } from "../api/helpers.ts";
import { MemoryLogger } from "../helpers.ts";
import { AGENT, expectValidEvents, flush, OTHER, OWNER, setup, types } from "./helpers.ts";

const DAY = 24 * 60 * 60 * 1000;
const C6 = { selector: { chip: "esp32c6" } };
const C6_MAC = "7c:df:a1:00:00:01";

function leaseOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "lease") throw new Error(`expected a lease, got a ${outcome.kind}`);
  return outcome.lease;
}

function ticketOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "ticket") throw new Error(`expected a ticket, got a ${outcome.kind}`);
  return outcome.ticket;
}

function caught(run: () => unknown): BoardyardError {
  try {
    run();
  } catch (error) {
    if (error instanceof BoardyardError) return error;
    throw error;
  }
  throw new Error("expected a BoardyardError");
}

describe("placing a hold", () => {
  it("holds a free board as a lease of the owner with mode hold, its note, and no deadline", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const hold = t.engine.placeHold(OWNER, "c6-000001", { note: "on my desk", forceRelease: false });
    expect(hold).toMatchObject({
      state: "active",
      mode: "hold",
      owner: OWNER,
      note: "on my desk",
      idleTimeout: null,
      idleExpiresAt: null,
      hardExpiresAt: null,
      items: [{ boardId: "c6-000001", selector: { boardId: "c6-000001" } }],
      ended: null,
    });
    expect(t.boardRow("c6-000001").status).toBe("leased");
    const placed = t.events.filter((e) => e.type === "board.status").at(-1);
    expect(placed?.type === "board.status" && placed.data.unavailableReason).toMatchObject({ code: "held" });

    // A day past the longest deadline any lease has (a long lease's 7 days), with every timer running on the way.
    t.clock.advance(LEASE_SETTINGS.longLeaseMaxDuration.default * 1000 + DAY);
    await flush();
    expect(t.engine.getLease(hold.id)?.ended).toBeNull();
    expect(t.errors).toEqual([]);
    expectValidEvents(t.events);
  });

  it("answers the hold already on a board, with its note replaced only when one is given", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const first = t.engine.placeHold(OWNER, "c6-000001", { note: "on my desk", forceRelease: false });
    const same = t.engine.placeHold(OWNER, "c6-000001", { forceRelease: true });
    expect(same).toMatchObject({ id: first.id, note: "on my desk" });
    const again = t.engine.placeHold(OWNER, "c6-000001", { note: "at the bench", forceRelease: false });
    expect(again).toMatchObject({ id: first.id, note: "at the bench" });
    expect(t.engine.placeHold(OWNER, "c6-000001", { note: "", forceRelease: false }).note).toBeNull();
    expect(t.engine.listLeases(OWNER, { active: true })).toHaveLength(1);
  });

  it("takes a free board reserved for a starving ticket, which then waits for another board", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const agents = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    // The owner's tickets need no heartbeat, so the clock can run past starvationTimeout.
    const multi = ticketOf(
      t.engine.requestLease(OWNER, { items: [{ chip: "esp32c6" }, { chip: "esp32c6" }], idleTimeout: 1800 }),
    );
    t.clock.advance(LEASE_SETTINGS.starvationTimeout.default * 1000);
    await flush();
    expect(t.engine.getTicket(OWNER, multi.id).state).toBe("starving");
    expect(reservedBoards(t.repo.db).get("c6-000002")).toBe(multi.id);

    const hold = t.engine.placeHold(OWNER, "c6-000002", { forceRelease: false });
    expect(t.boardRow("c6-000002").status).toBe("leased");
    expect(reservedBoards(t.repo.db).size).toBe(0);

    t.engine.releaseLease(AGENT, agents.id);
    await flush();
    t.cleanup.finish("c6-000001");
    await flush();
    expect(reservedBoards(t.repo.db).get("c6-000001")).toBe(multi.id);
    t.engine.releaseLease(OWNER, hold.id);
    await flush();
    t.cleanup.finish("c6-000002");
    await flush();
    expect(t.engine.getTicket(OWNER, multi.id).state).toBe("granted");
  });

  it("cleans the board when the hold is released", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const hold = t.engine.placeHold(OWNER, "c6-000001", { forceRelease: false });
    t.engine.releaseLease(OWNER, hold.id);
    expect(t.engine.getLease(hold.id)?.ended?.reason).toBe("released");
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "cleaning", needsCleanup: true });
    await flush();
    t.cleanup.finish("c6-000001");
    await flush();
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "free", needsCleanup: false });
  });

  it("does not let an agent release the owner's hold", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const hold = t.engine.placeHold(OWNER, "c6-000001", { forceRelease: false });
    expect(caught(() => t.engine.releaseLease(AGENT, hold.id)).code).toBe("lease_not_owned");
  });

  it("holds an unplugged board, which stays offline until it comes back", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001", status: "offline" });
    const hold = t.engine.placeHold(OWNER, "c6-000001", { forceRelease: false });
    expect(hold.state).toBe("active");
    expect(t.boardRow("c6-000001").status).toBe("offline");
  });

  it.each([
    ["error", "Retry the board first."],
    ["unreachable", "Retry the board first."],
    ["tainted", "Re-baseline the board first."],
    ["cleaning", "Try again once it has finished."],
    ["probing", "Try again once it has finished."],
  ] as const)("refuses a %s board", async (status, hint) => {
    const t = await setup();
    t.addBoard({ id: "c6-000001", status });
    const error = caught(() => t.engine.placeHold(OWNER, "c6-000001", { forceRelease: false }));
    expect(error).toMatchObject({ code: "board_unavailable", hint });
    expect(t.engine.listLeases(OWNER)).toEqual([]);
  });

  it("holds an excluded board, which is disabled again after the hold and its cleanup", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001", status: "disabled", excluded: true });
    const hold = t.engine.placeHold(OWNER, "c6-000001", { forceRelease: false });
    expect(t.boardRow("c6-000001").status).toBe("leased");
    t.engine.releaseLease(OWNER, hold.id);
    await flush();
    t.cleanup.finish("c6-000001");
    await flush();
    expect(t.boardRow("c6-000001").status).toBe("disabled");
  });
});

describe("a held board and the queue", () => {
  it("keeps a ticket for that specific board waiting while a generic selector gets another board", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const hold = t.engine.placeHold(OWNER, "c6-000001", { forceRelease: false });

    const named = ticketOf(t.engine.requestLease(AGENT, { selector: { boardId: "c6-000001" } }));
    expect(named.state).toBe("waiting");
    const generic = leaseOf(t.engine.requestLease(OTHER, C6));
    expect(generic.items.map((item) => item.boardId)).toEqual(["c6-000002"]);

    // The hold keeps the named ticket matchable: it does not end as unsatisfiable.
    for (let elapsed = 0; elapsed < UNSATISFIABLE_AFTER_MS * 2; elapsed += UNSATISFIABLE_AFTER_MS / 4) {
      t.clock.advance(UNSATISFIABLE_AFTER_MS / 4);
      t.engine.heartbeatTicket(AGENT, named.id);
      await flush();
    }
    expect(t.engine.getTicket(AGENT, named.id).state).toBe("waiting");

    t.engine.releaseLease(OWNER, hold.id);
    await flush();
    t.cleanup.finish("c6-000001");
    await flush();
    const granted = t.engine.getTicket(AGENT, named.id);
    expect(granted.state).toBe("granted");
    expect(t.engine.getLease(granted.leaseId as string)?.items.map((item) => item.boardId)).toEqual(["c6-000001"]);
  });

  it("answers no_matching_board at once to a generic request only a held board could serve", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.engine.placeHold(OWNER, "c6-000001", { forceRelease: false });
    expect(caught(() => t.engine.requestLease(AGENT, C6)).code).toBe("no_matching_board");
  });

  it("refuses a board an agent leases unless the owner force-releases it", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const agents = leaseOf(t.engine.requestLease(AGENT, C6));
    const error = caught(() => t.engine.placeHold(OWNER, "c6-000001", { forceRelease: false }));
    expect(error).toMatchObject({
      code: "board_unavailable",
      message: "Board c6-000001 is leased by token laptop-claude.",
    });
    expect(t.engine.getLease(agents.id)?.ended).toBeNull();
  });

  it("force release and hold ends the agent's lease and hands the board over, with no cleanup until the hold ends", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const agents = leaseOf(t.engine.requestLease(AGENT, C6));
    const waiting = ticketOf(t.engine.requestLease(OTHER, C6));

    const hold = t.engine.placeHold(OWNER, "c6-000001", { forceRelease: true });
    expect(t.engine.getLease(agents.id)?.ended).toMatchObject({
      reason: "revoked_by_user",
      detail: HOLD_DETAIL,
      boardId: "c6-000001",
    });
    expect(hold.mode).toBe("hold");
    await flush();
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "leased", needsCleanup: true });
    expect(t.cleanup.started).toEqual([]);
    expect(t.engine.getTicket(OTHER, waiting.id).state).toBe("waiting");
    expect(types(t.events).filter((type) => type === "board.status")).toHaveLength(1);

    t.engine.releaseLease(OWNER, hold.id);
    await flush();
    expect(t.cleanup.started).toEqual([{ boardId: "c6-000001", leaseId: hold.id }]);
    t.cleanup.finish("c6-000001");
    await flush();
    expect(t.engine.getTicket(OTHER, waiting.id).state).toBe("granted");
    expectValidEvents(t.events);
  });

  it("hands over the owner's own lease, ended released, when its ticket was granted first", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const own = leaseOf(t.engine.requestLease(OWNER, { selector: { boardId: "c6-000001" } }));
    const hold = t.engine.placeHold(OWNER, "c6-000001", { forceRelease: false });
    expect(t.engine.getLease(own.id)?.ended).toMatchObject({ reason: "released", detail: null });
    expect(t.engine.getLease(hold.id)?.mode).toBe("hold");
  });

  it("does not count toward a limit and is restored without deadlines after a restart", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const hold = t.engine.placeHold(OWNER, "c6-000001", { note: "on my desk", forceRelease: false });
    t.engine.stop();
    const again = await setup({ dataDir: t.dataDir, clock: t.clock });
    again.clock.advance(7 * DAY);
    await flush();
    expect(again.engine.getLease(hold.id)).toMatchObject({ state: "active", note: "on my desk", hardExpiresAt: null });
  });
});

describe("a held board that is unplugged", () => {
  it("stays held when it is unplugged and plugged into another slot, with no alarm", async () => {
    const t = await setup();
    const logger = new MemoryLogger();
    const fake = new FakeDriver();
    const registry = new BoardRegistry({
      repo: t.repo,
      engine: t.engine,
      drivers: new DriverRegistry([fake]),
      clock: t.clock,
      logger,
    });
    const source = FakeDeviceSource.uh720();
    await source.start((e) => registry.handle(e));
    registry.reconcile();
    fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC }).answer("1-2.4", { chip: "esp32c6", mac: C6_MAC });
    const cp2102 = { usbPath: "1-2.1.3", vid: "10c4", pid: "ea60", serial: "0001", tty: "ttyUSB0" };
    source.plug(cp2102);
    await registry.settled();
    const id = (t.repo.db.select({ id: board.id }).from(board).get() as { id: string }).id;
    const hold = t.engine.placeHold(OWNER, id, { note: "on my desk", forceRelease: false });
    const from = t.events.length;

    source.unplug("1-2.1.3");
    await registry.settled();
    t.clock.advance(DAY);
    await registry.settled();
    expect(t.boardRow(id).status).toBe("offline");
    expect(t.engine.getLease(hold.id)?.ended).toBeNull();

    source.plug({ ...cp2102, usbPath: "1-2.4", tty: "ttyUSB1" });
    await registry.settled();
    expect(t.boardRow(id)).toMatchObject({ status: "leased", lastSlotId: "1-2:4" });
    // The event says `held`, as GET /boards does, so the web UI's patch from it agrees.
    const back = t.events.filter((e) => e.type === "board.status" && e.data.boardId === id).at(-1);
    expect(back?.type === "board.status" && back.data).toMatchObject({
      status: "leased",
      previous: "offline",
      unavailableReason: { code: "held" },
    });
    expect(t.engine.getLease(hold.id)).toMatchObject({ state: "active", ended: null });

    const after = t.events.slice(from);
    expect(after.filter((e) => e.level !== "info")).toEqual([]);
    expect(types(after)).not.toContain("lease.ended");
    const notifications = t.repo.db
      .select()
      .from(eventTable)
      .all()
      .filter((row) => row.notification);
    expect(notifications).toEqual([]);
    expectValidEvents(t.events);
  });
});

describe("POST /boards/:id/hold", () => {
  it("holds a board for the owner, and refuses an agent token", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    const refused = await t.call("POST", "/boards/c6-aaaaaa/hold", { body: { note: "mine" } });
    expect(refused.status).toBe(403);
    expect(ErrorBodySchema.parse(refused.body).error.code).toBe("forbidden");
    expect(t.boardRow("c6-aaaaaa").status).toBe("free");

    const res = await t.call("POST", "/boards/c6-aaaaaa/hold", { as: "owner", body: { note: "on my desk" } });
    expect(res.status).toBe(200);
    const hold = LeaseSchema.parse(res.body);
    expect(hold).toMatchObject({
      mode: "hold",
      owner: OWNER,
      note: "on my desk",
      idleExpiresAt: null,
      hardExpiresAt: null,
    });
    const board = (await t.call("GET", "/boards/c6-aaaaaa")).body as { holder: unknown; unavailableReason: unknown };
    expect(board.holder).toMatchObject({ mode: "hold", note: "on my desk", owner: OWNER });
    expect(board.unavailableReason).toMatchObject({ code: "held" });

    // An agent token cannot release it either; the owner can, with DELETE /leases/:id.
    expect(ErrorBodySchema.parse((await t.call("DELETE", `/leases/${hold.id}`)).body).error.code).toBe(
      "lease_not_owned",
    );
    expect((await t.call("DELETE", `/leases/${hold.id}`, { as: "owner" })).status).toBe(200);
  });

  it("takes an empty body, and refuses a body that is not a hold request", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    const bad = await t.call("POST", "/boards/c6-aaaaaa/hold", { as: "owner", body: { forceRelease: "yes" } });
    expect(bad.status).toBe(400);
    const res = await t.app.request("/api/v1/boards/c6-aaaaaa/hold", {
      method: "POST",
      headers: { authorization: "Bearer owner" },
    });
    expect(res.status).toBe(200);
  });
});
