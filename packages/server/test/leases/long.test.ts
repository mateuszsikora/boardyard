import type { BoardyardError } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { setting, ticketItem } from "../../src/db/schema.ts";
import { LeaseEngine, type LeaseRequestOutcome } from "../../src/leases/engine.ts";
import { LEASE_SETTINGS, LONG_LEASE_LIMIT_KEY } from "../../src/leases/settings.ts";
import { AGENT, expectValidEvents, flush, OTHER, OWNER, setup, types } from "./helpers.ts";

const SECOND = 1000;
const HOUR = 3600 * SECOND;
const DAY = 24 * HOUR;
const THIRD = { kind: "token", name: "nightly-soak" } as const;

type Farm = Awaited<ReturnType<typeof setup>>;

/** A long request for one C6 board ending `ms` from the farm's clock now. */
function longC6(t: Farm, ms: number, chip = "esp32c6") {
  return { selector: { chip }, mode: "long" as const, until: new Date(t.clock.now().getTime() + ms).toISOString() };
}

function leaseOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "lease") throw new Error(`expected a lease, got a ${outcome.kind}`);
  return outcome.lease;
}

function ticketOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "ticket") throw new Error(`expected a ticket, got a ${outcome.kind}`);
  return outcome.ticket;
}

function refusal(run: () => unknown): BoardyardError {
  try {
    run();
  } catch (error) {
    return error as BoardyardError;
  }
  throw new Error("expected a refusal");
}

function setCap(t: Farm, cap: number | null) {
  if (cap === null) t.repo.db.delete(setting).where(eq(setting.key, LONG_LEASE_LIMIT_KEY)).run();
  else t.repo.setSetting(LONG_LEASE_LIMIT_KEY, cap, t.clock.now());
}

describe("long leases", () => {
  it("survives an hour without activity and ends at until with expired_until", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, longC6(t, 3 * HOUR)));
    expect(lease).toMatchObject({ mode: "long", idleTimeout: null, idleExpiresAt: null, hardExpiresAt: null });
    expect(lease.until).toBe("2026-11-27T13:00:00.000Z");

    t.clock.advance(HOUR);
    expect(t.engine.getLease(lease.id)?.state).toBe("active");
    t.clock.advance(2 * HOUR - 1);
    expect(t.engine.getLease(lease.id)?.ended).toBeNull();
    t.clock.advance(1);
    expect(t.engine.getLease(lease.id)?.ended?.reason).toBe("expired_until");
    expect(t.boardRow("c6-000001").status).toBe("cleaning");
    expect(t.events.find((event) => event.type === "lease.ended")?.data).toMatchObject({
      end: { reason: "expired_until" },
    });
    expectValidEvents(t.events);
  });

  it("gets the only C6 board with the default settings", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, longC6(t, DAY)));
    expect(lease.items.map((item) => item.boardId)).toEqual(["c6-000001"]);
  });

  it("gives two agents a long lease each and queues a third long request as an ordinary ticket", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    leaseOf(t.engine.requestLease(AGENT, longC6(t, DAY)));
    leaseOf(t.engine.requestLease(OTHER, longC6(t, DAY)));
    const waiting = ticketOf(t.engine.requestLease(THIRD, longC6(t, DAY)));
    expect(waiting).toMatchObject({ state: "waiting", mode: "long", until: "2026-11-28T10:00:00.000Z", position: 1 });
  });

  it("refuses a long request over the owner-set cap per chip with long_lease_limit instead of queueing", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    t.addBoard({ id: "c3-000001", chip: "esp32c3" });
    setCap(t, 1);
    leaseOf(t.engine.requestLease(AGENT, longC6(t, DAY)));
    const error = refusal(() => t.engine.requestLease(OTHER, longC6(t, DAY)));
    expect(error.code).toBe("long_lease_limit");
    expect(error.details).toMatchObject({ limit: 1, chips: ["esp32c6"] });
    // Other chips have their own room, and normal requests are not capped.
    leaseOf(t.engine.requestLease(OTHER, longC6(t, DAY, "esp32c3")));
    leaseOf(t.engine.requestLease(OTHER, { selector: { chip: "esp32c6" } }));
    expect(t.engine.listQueuedTickets()).toEqual([]);

    // Without the cap the request waits like any other.
    setCap(t, null);
    expect(ticketOf(t.engine.requestLease(THIRD, longC6(t, DAY))).state).toBe("waiting");
  });

  it("grants a waiting long ticket only while its chip has room under the cap", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    setCap(t, 1);
    const first = leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" } }));
    const second = leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" } }));
    // No long lease holds a C6 yet, so both wait instead of being refused.
    const a = ticketOf(t.engine.requestLease(AGENT, longC6(t, DAY)));
    const b = ticketOf(t.engine.requestLease(OTHER, longC6(t, DAY)));
    const normal = ticketOf(t.engine.requestLease(THIRD, { selector: { chip: "esp32c6" } }));

    for (const lease of [first, second]) {
      t.engine.releaseLease(OWNER, lease.id);
      t.cleanup.finish(lease.items[0]?.boardId as string);
    }
    await flush();
    expect(t.engine.getTicket(AGENT, a.id).state).toBe("granted");
    // The second long ticket would pass the cap: the younger normal ticket gets the other board.
    expect(t.engine.getTicket(OTHER, b.id).state).toBe("waiting");
    expect(t.engine.getTicket(THIRD, normal.id).state).toBe("granted");
    expectValidEvents(t.events);
  });

  it("checks until at the request: in the future, within longLeaseMaxDuration, not after the token expires", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    expect(refusal(() => t.engine.requestLease(AGENT, longC6(t, 0))).message).toMatch(/must be in the future/);
    expect(refusal(() => t.engine.requestLease(AGENT, longC6(t, 7 * DAY + SECOND))).message).toMatch(
      /at most 604800 s/,
    );
    t.engine.setOwnerExpiry((_, owner) => (owner.name === AGENT.name ? new Date("2026-11-28T10:00:00Z") : null));
    const error = refusal(() => t.engine.requestLease(AGENT, longC6(t, 2 * DAY)));
    expect(error).toMatchObject({ code: "invalid_request", details: { field: "until" } });
    expect(error.message).toMatch(/token expires/);
    leaseOf(t.engine.requestLease(AGENT, longC6(t, DAY)));
  });

  it("extends until within the limit and refuses beyond it", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const lease = leaseOf(t.engine.requestLease(AGENT, longC6(t, DAY)));
    t.clock.advance(HOUR);
    const later = new Date(Date.parse("2026-11-27T10:00:00Z") + 3 * DAY).toISOString();
    expect(t.engine.renewLease(AGENT, lease.id, { until: later }).until).toBe(later);
    expect(t.events.find((event) => event.type === "lease.renewed")?.data).toMatchObject({ until: later });

    // At most 7 days after the grant, counted from the grant, not from now.
    const beyond = new Date(Date.parse("2026-11-27T10:00:00Z") + 7 * DAY + SECOND).toISOString();
    expect(refusal(() => t.engine.renewLease(AGENT, lease.id, { until: beyond })).code).toBe("invalid_request");

    // The old until passes without ending the lease; the new one ends it.
    t.clock.advance(DAY);
    expect(t.engine.getLease(lease.id)?.ended).toBeNull();
    t.clock.advance(2 * DAY - HOUR);
    expect(t.engine.getLease(lease.id)?.ended?.reason).toBe("expired_until");

    const normal = leaseOf(t.engine.requestLease(OTHER, { selector: { chip: "esp32c6" } }));
    expect(refusal(() => t.engine.renewLease(OTHER, normal.id, { until: later })).message).toMatch(
      /only be renewed on a long lease/,
    );
  });

  it("keeps the claim window of a granted long lease until it is claimed, then no idle deadline", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const busy = leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" } }));
    const waiting = ticketOf(t.engine.requestLease(AGENT, { ...longC6(t, DAY), idleTimeout: 60 }));
    t.engine.releaseLease(OWNER, busy.id);
    t.cleanup.finish("c6-000001");
    await flush();
    const leaseId = t.engine.getTicket(AGENT, waiting.id).leaseId as string;
    expect(t.engine.getLease(leaseId)).toMatchObject({ idleTimeout: 60, claimedAt: null });

    const claimed = t.engine.useLease(AGENT, leaseId);
    expect(claimed).toMatchObject({ idleTimeout: null, idleExpiresAt: null });
    t.clock.advance(2 * HOUR);
    expect(t.engine.getLease(leaseId)?.ended).toBeNull();
  });

  it("ends an unclaimed granted long lease at the end of its claim window", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const busy = leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" } }));
    const waiting = ticketOf(t.engine.requestLease(OWNER, { ...longC6(t, DAY), idleTimeout: 60 }));
    t.engine.releaseLease(OWNER, busy.id);
    t.cleanup.finish("c6-000001");
    await flush();
    const leaseId = t.engine.getTicket(OWNER, waiting.id).leaseId as string;
    t.clock.advance(60 * SECOND);
    expect(t.engine.getLease(leaseId)?.ended?.reason).toBe("expired_idle");
  });

  it("expires a long ticket still waiting at its until", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" } }));
    // The owner's tickets need no heartbeat.
    const waiting = ticketOf(t.engine.requestLease(OWNER, longC6(t, HOUR)));
    t.clock.advance(HOUR);
    // The same message a heartbeat or a cancel of the ticket answers.
    expect(t.engine.getTicket(OWNER, waiting.id)).toMatchObject({
      state: "expired",
      ended: {
        error: {
          code: "ticket_expired",
          reason: "until",
          message: "The ticket expired: its until passed before a board was free.",
        },
      },
    });
    expect(types(t.events)).toContain("ticket.expired");
  });

  it("is restored after a restart and still ends at until, after the clock is trusted when deferred", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, longC6(t, 2 * HOUR)));
    t.engine.stop();
    t.clock.advance(HOUR);

    const engine = new LeaseEngine({ repo: t.repo, clock: t.clock, cleanup: t.cleanup });
    engine.start({ deferAbsoluteDeadlines: true });
    expect(engine.deferredDeadlineCount).toBe(1);
    expect(engine.getLease(lease.id)).toMatchObject({ mode: "long", until: lease.until, idleExpiresAt: null });
    t.clock.advance(2 * HOUR);
    expect(engine.getLease(lease.id)?.ended).toBeNull();
    expect(engine.enforceAbsoluteDeadlines()).toBe(1);
    t.clock.advance(0);
    expect(engine.getLease(lease.id)?.ended?.reason).toBe("expired_until");
    engine.stop();
  });

  it("refuses two C6 items under a cap of one C6 with long_lease_limit, whether the boards are free or busy", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    setCap(t, 1);
    const twoC6 = { ...longC6(t, DAY), selector: undefined, items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] };
    const free = refusal(() => t.engine.requestLease(AGENT, twoC6));
    expect(free).toMatchObject({ code: "long_lease_limit", details: { limit: 1, chips: [] } });
    expect(free.message).toBe(
      "Long leases may hold at most 1 boards of each chip at once; the request needs more boards of one chip than the limit leaves.",
    );
    leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" } }));
    leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" } }));
    expect(refusal(() => t.engine.requestLease(AGENT, twoC6)).code).toBe("long_lease_limit");
    expect(t.engine.listQueuedTickets()).toEqual([]);
  });

  it("serves two items under the cap with boards of two chips when the preferred boards are both of one", async () => {
    const t = await setup();
    // Recoverable boards come first in preference: both C6 boards before the C3 one.
    t.addBoard({ id: "c6-000001", recoverable: true });
    t.addBoard({ id: "c6-000002", recoverable: true });
    t.addBoard({ id: "c3-000001", chip: "esp32c3" });
    setCap(t, 1);
    const lease = leaseOf(
      t.engine.requestLease(AGENT, {
        ...longC6(t, DAY),
        selector: undefined,
        items: [{ family: "esp" }, { family: "esp" }],
      }),
    );
    expect(lease.items.map((item) => item.boardId).sort()).toEqual(["c3-000001", "c6-000001"]);
  });

  it("does not let a long ticket the cap can never serve reserve a free board", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const first = leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" }, idleTimeout: 1800 }));
    leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" }, idleTimeout: 1800 }));
    // Queued before the cap, which then leaves it no assignment; the owner's tickets need no heartbeat.
    const pair = ticketOf(
      t.engine.requestLease(OWNER, {
        ...longC6(t, 2 * DAY),
        selector: undefined,
        items: [{ chip: "esp32c6" }, { chip: "esp32c6" }],
      }),
    );
    setCap(t, 1);
    t.clock.advance(LEASE_SETTINGS.starvationTimeout.default * SECOND);
    t.engine.releaseLease(OWNER, first.id);
    t.cleanup.finish(first.items[0]?.boardId as string);
    await flush();
    const reserved = t.repo.db.select({ boardId: ticketItem.reservedBoardId }).from(ticketItem).all();
    expect(reserved.every((row) => row.boardId === null)).toBe(true);
    expect(t.engine.getTicket(OWNER, pair.id).state).toBe("starving");
    // A normal request gets the free board at once.
    leaseOf(t.engine.requestLease(OTHER, { selector: { chip: "esp32c6" } }));
  });

  it("expires a long ticket whose until passed while the server was down instead of granting it", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const busy = leaseOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" }, idleTimeout: 1800 }));
    const waiting = ticketOf(t.engine.requestLease(OWNER, longC6(t, HOUR)));
    t.engine.stop();
    t.clock.advance(3 * HOUR);

    const engine = new LeaseEngine({ repo: t.repo, clock: t.clock, cleanup: t.cleanup });
    engine.start({ graceMs: 2 * 60 * SECOND, holdGrants: true });
    engine.releaseLease(OWNER, busy.id);
    t.cleanup.finish("c6-000001");
    await flush();
    engine.releaseGrants();
    expect(engine.getTicket(OWNER, waiting.id)).toMatchObject({
      state: "expired",
      leaseId: null,
      ended: { error: { code: "ticket_expired", reason: "until" } },
    });
    expect(t.boardRow("c6-000001").status).toBe("free");
    engine.stop();
  });

  it("ends a long lease and expires a long ticket at their real until once the lagging clock synchronizes", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    // The real time is 10:00, the clock shows 09:00; the agent's until is real: 12:00.
    t.clock.setWall("2026-11-27T09:00:00Z");
    const until = "2026-11-27T12:00:00.000Z";
    const lease = leaseOf(t.engine.requestLease(AGENT, { selector: { chip: "esp32c6" }, mode: "long", until }));
    const ticket = ticketOf(
      t.engine.requestLease(OWNER, { selector: { chip: "esp32c6" }, mode: "long", until: "2026-11-27T11:00:00Z" }),
    );
    t.clock.setWall("2026-11-27T10:00:00Z");
    t.engine.clockSynchronized();
    t.clock.advance(HOUR);
    expect(t.engine.getTicket(OWNER, ticket.id).state).toBe("expired");
    t.clock.advance(HOUR - 1);
    expect(t.engine.getLease(lease.id)?.ended).toBeNull();
    t.clock.advance(1);
    expect(t.engine.getLease(lease.id)?.ended).toMatchObject({ reason: "expired_until", at: until });
  });

  it("moves a deferred until after a restart, and ends the lease at the new one once the clock is trusted", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, longC6(t, 2 * HOUR)));
    t.engine.stop();

    const engine = new LeaseEngine({ repo: t.repo, clock: t.clock, cleanup: t.cleanup });
    engine.start({ deferAbsoluteDeadlines: true });
    const later = "2026-11-27T15:00:00.000Z";
    expect(engine.renewLease(AGENT, lease.id, { until: later }).until).toBe(later);
    engine.enforceAbsoluteDeadlines();
    t.clock.advance(3 * HOUR);
    expect(engine.getLease(lease.id)?.ended).toBeNull();
    t.clock.advance(2 * HOUR);
    expect(engine.getLease(lease.id)?.ended).toMatchObject({ reason: "expired_until", at: later });
    engine.stop();
  });
});
