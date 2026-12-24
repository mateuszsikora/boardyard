import { BoardyardError, type FarmEvent, NoMatchingBoardDetailsSchema, TicketSchema } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { EVENT_RETENTION_MS } from "../../src/db/repository.ts";
import {
  board,
  boardSettings,
  event as eventTable,
  idempotencyKey,
  lease,
  setting,
  ticket,
} from "../../src/db/schema.ts";
import { UNAVAILABLE_HINT } from "../../src/leases/allocator.ts";
import {
  ACTIVITY_WRITE_INTERVAL_MS,
  LeaseEngine,
  type LeaseRequestOutcome,
  MAINTENANCE_INTERVAL_MS,
  UNSATISFIABLE_AFTER_MS,
} from "../../src/leases/engine.ts";
import { AGENT, expectValidEvents, flush, OTHER, OWNER, setup, types } from "./helpers.ts";

const C6 = { selector: { chip: "esp32c6" } };
const SECOND = 1000;
const MINUTE = 60 * SECOND;

function leaseOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "lease") throw new Error(`expected a lease, got a ${outcome.kind}`);
  return outcome.lease;
}

function ticketOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "ticket") throw new Error(`expected a ticket, got a ${outcome.kind}`);
  return outcome.ticket;
}

/** The BoardyardError `run` throws. */
function caught(run: () => unknown): BoardyardError {
  try {
    run();
  } catch (error) {
    if (error instanceof BoardyardError) return error;
    throw error;
  }
  throw new Error("expected a BoardyardError");
}

describe("requesting a lease", () => {
  it("grants a free matching board at once (201 semantics)", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 120, label: "soak" }));
    expect(lease).toMatchObject({
      state: "active",
      mode: "normal",
      owner: AGENT,
      label: "soak",
      idleTimeout: 120,
      claimedAt: lease.createdAt,
      idleExpiresAt: "2026-11-27T10:02:00.000Z",
      hardExpiresAt: "2026-11-27T12:00:00.000Z",
      items: [{ position: 0, boardId: "c6-000001", selector: { chip: "esp32c6" }, tunnelConnected: false }],
      ended: null,
    });
    expect(t.boardRow("c6-000001").status).toBe("leased");
    expect(types(t.events)).toEqual(["board.status"]);
    expectValidEvents(t.events);
  });

  it("queues a ticket at position 1 when matching boards are busy, and grants it after cleanup", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const first = leaseOf(t.engine.requestLease(AGENT, C6));
    const queued = ticketOf(t.engine.requestLease(OTHER, C6));
    expect(TicketSchema.parse(queued)).toEqual(queued);
    expect(queued).toMatchObject({ state: "waiting", position: 1, leaseId: null, ended: null });
    expect(queued.waitingFor).toEqual([
      {
        boardId: "c6-000001",
        status: "leased",
        unavailableReason: { code: "leased", message: "The board is leased." },
      },
    ]);
    expect(queued.heartbeatExpiresAt).toBe("2026-11-27T10:01:00.000Z");

    t.engine.releaseLease(AGENT, first.id);
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "cleaning", needsCleanup: true });
    expect(t.engine.getTicket(OTHER, queued.id)).toMatchObject({
      state: "waiting",
      waitingFor: [{ boardId: "c6-000001", status: "cleaning", unavailableReason: { code: "cleaning" } }],
    });
    expect(t.engine.listQueuedTickets(OTHER)).toEqual([t.engine.getTicket(OTHER, queued.id)]);

    t.cleanup.finish("c6-000001");
    await t.engine.settled();
    const granted = t.engine.getTicket(OTHER, queued.id);
    expect(granted).toMatchObject({ state: "granted", position: null, heartbeatExpiresAt: null });
    expect(granted.leaseId).not.toBeNull();
    const second = t.engine.getLease(granted.leaseId as string);
    expect(second).toMatchObject({ owner: OTHER, claimedAt: null, ticketId: queued.id });
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "leased", needsCleanup: false });
    expect(types(t.events)).toEqual([
      "board.status", // free → leased
      "ticket.queued",
      "lease.ended",
      "board.status", // leased → cleaning
      "board.status", // cleaning → free
      "board.status", // free → leased
      "ticket.granted",
    ]);
    expectValidEvents(t.events);
  });

  it("gives a freed board to the older of two matching tickets, though the newer one is more specific (AE2)", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001", tags: ["psram"] });
    const holder = leaseOf(t.engine.requestLease(AGENT, C6));
    const older = ticketOf(t.engine.requestLease(OTHER, C6));
    const newer = ticketOf(t.engine.requestLease(OWNER, { selector: { chip: "esp32c6", tags: ["psram"] } }));
    expect(newer.position).toBe(2);

    t.engine.releaseLease(AGENT, holder.id);
    t.cleanup.finish("c6-000001");
    await t.engine.settled();
    expect(t.engine.getTicket(OTHER, older.id).state).toBe("granted");
    expect(t.engine.getTicket(OWNER, newer.id)).toMatchObject({ state: "waiting", position: 1 });
  });

  it("refuses a selector no matchable board serves with no_matching_board, listing what can be leased (AE3)", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001", tags: ["psram"] });
    t.addBoard({ id: "s3-000002", chip: "esp32s3", tags: ["bme280@i2c"] });
    t.addBoard({ id: "c3-000003", chip: "esp32c3", status: "error" });
    const error = caught(() => t.engine.requestLease(AGENT, { selector: { chip: "esp32h2" } }));
    expect(error.code).toBe("no_matching_board");
    expect(error.exitCode).toBe(3);
    expect(error.details).toMatchObject({
      available: { families: ["esp"], chips: ["esp32c6", "esp32s3"], tags: ["bme280@i2c", "psram"] },
      item: 0,
    });
    expect(t.repo.db.select().from(ticket).all()).toEqual([]);
  });

  it("refuses items that exist only one at a time", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const error = caught(() => t.engine.requestLease(AGENT, { items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] }));
    expect(error.code).toBe("no_matching_board");
    expect(error.message).toBe("The farm has too few boards to serve all 2 items at once.");
  });

  it("allocates several items all at once, or queues all of them", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const pair = leaseOf(t.engine.requestLease(AGENT, { items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] }));
    expect(pair.items.map((item) => item.boardId).sort()).toEqual(["c6-000001", "c6-000002"]);

    const waiting = ticketOf(t.engine.requestLease(OTHER, { items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] }));
    t.cleanup.auto = { status: "free" };
    t.engine.releaseLease(AGENT, pair.id);
    await t.engine.settled();
    const granted = t.engine.getTicket(OTHER, waiting.id);
    expect(granted.state).toBe("granted");
    expect(t.engine.getLease(granted.leaseId as string)?.items).toHaveLength(2);
  });

  it("refuses a token at its concurrent lease limit with lease_limit; tickets count, holds and the owner do not", async () => {
    const t = await setup();
    t.repo.setSetting("leaseLimitPerToken", 2, t.clock.now());
    t.addBoard({ id: "c6-000001" });
    leaseOf(t.engine.requestLease(AGENT, C6));
    ticketOf(t.engine.requestLease(AGENT, C6));
    const error = caught(() => t.engine.requestLease(AGENT, C6));
    expect(error.code).toBe("lease_limit");
    expect(error.details).toEqual({ limit: 2, leases: 1, tickets: 1 });
    expect(error.status).toBe(429);
    // Another token and the owner are not affected.
    ticketOf(t.engine.requestLease(OTHER, C6));
    for (let i = 0; i < 3; i++) ticketOf(t.engine.requestLease(OWNER, C6));
  });

  it("lets a token hold 16 leases and tickets by default, and keeps a limit the owner saved", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    leaseOf(t.engine.requestLease(AGENT, C6));
    for (let i = 0; i < 15; i++) ticketOf(t.engine.requestLease(AGENT, C6));
    const error = caught(() => t.engine.requestLease(AGENT, C6));
    expect(error.code).toBe("lease_limit");
    expect(error.details).toEqual({ limit: 16, leases: 1, tickets: 15 });
    // The leases may belong to other sessions of the token, so the hint must not invite releasing any of them.
    expect(error.hint).toContain("release only leases you took");
    t.repo.setSetting("leaseLimitPerToken", 4, t.clock.now());
    expect(caught(() => t.engine.requestLease(AGENT, C6)).details).toMatchObject({ limit: 4 });
  });

  it("refuses an invalid request with invalid_request", async () => {
    const t = await setup();
    const error = caught(() => t.engine.requestLease(AGENT, { selector: { chip: "esp32c6" }, idleTimeout: 1 }));
    expect(error.code).toBe("invalid_request");
  });
});

describe("tickets", () => {
  it("removes a ticket with no heartbeat for ticketTtl and emits ticket.expired", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    leaseOf(t.engine.requestLease(AGENT, C6));
    const kept = ticketOf(t.engine.requestLease(OTHER, C6));
    const dropped = ticketOf(t.engine.requestLease(OTHER, C6));

    t.clock.advance(45 * SECOND);
    t.engine.heartbeatTicket(OTHER, kept.id);
    t.clock.advance(15 * SECOND - 1);
    expect(t.engine.getTicket(OTHER, dropped.id).state).toBe("waiting");
    t.clock.advance(1);
    expect(t.engine.getTicket(OTHER, dropped.id)).toMatchObject({
      state: "expired",
      position: null,
      ended: { at: "2026-11-27T10:01:00.000Z", error: { code: "ticket_expired" } },
    });
    expect(t.engine.getTicket(OTHER, kept.id)).toMatchObject({ state: "waiting", position: 1 });
    expect(t.events.filter((e) => e.type === "ticket.expired")).toEqual([
      expect.objectContaining({ data: { ticketId: dropped.id } }),
    ]);
    expect(caught(() => t.engine.heartbeatTicket(OTHER, dropped.id)).code).toBe("ticket_expired");

    t.clock.advance(45 * SECOND);
    expect(t.engine.getTicket(OTHER, kept.id).state).toBe("expired");
    expectValidEvents(t.events);
  });

  it("keeps owner tickets without heartbeats", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    leaseOf(t.engine.requestLease(AGENT, C6));
    const mine = ticketOf(t.engine.requestLease(OWNER, C6));
    expect(mine.heartbeatExpiresAt).toBeNull();
    t.clock.advance(10 * MINUTE);
    expect(t.engine.getTicket(OWNER, mine.id).state).toBe("waiting");
  });

  it("ends a waiting ticket as unsatisfiable 60 s after its last matchable board went offline", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "s3-000002", chip: "esp32s3" });
    const holder = leaseOf(t.engine.requestLease(AGENT, C6));
    const waiting = ticketOf(t.engine.requestLease(OWNER, C6));

    t.engine.endLease(holder.id, "board_removed", { boardId: "c6-000001" });
    t.engine.setBoardStatus("c6-000001", "offline");
    t.clock.advance(UNSATISFIABLE_AFTER_MS - 1);
    expect(t.engine.getTicket(OWNER, waiting.id).state).toBe("waiting");
    t.clock.advance(1);
    const ended = t.engine.getTicket(OWNER, waiting.id);
    expect(ended).toMatchObject({
      state: "unsatisfiable",
      ended: {
        error: {
          code: "no_matching_board",
          message: "The ticket ended: no board could serve it for 60 s.",
          hint: UNAVAILABLE_HINT,
          details: { unavailable: [{ boardId: "c6-000001", status: "offline" }] },
        },
      },
    });
    const event = t.events.find((e) => e.type === "ticket.ended");
    expect(event).toMatchObject({
      data: {
        ticketId: waiting.id,
        error: {
          code: "no_matching_board",
          message: "No board that can be leased matches the selector; 1 matching board is offline.",
          details: {
            available: { chips: ["esp32s3"] },
            unavailable: [{ boardId: "c6-000001", status: "offline", unavailableReason: { code: "offline" } }],
          },
        },
      },
    });
    const details = NoMatchingBoardDetailsSchema.parse(
      (event?.data as { error: { details: unknown } } | undefined)?.error.details,
    );
    expect(details.unavailable?.[0]?.lastSeenAt).toMatch(/Z$/);
    expect(caught(() => t.engine.heartbeatTicket(OWNER, waiting.id)).code).toBe("no_matching_board");
    // ended.error describes the boards as they are now: once the board is back, it no longer lists it, while the
    // ticket.ended event keeps what was true when the ticket ended.
    t.engine.setBoardStatus("c6-000001", "free");
    const later = t.engine.getTicket(OWNER, waiting.id).ended?.error;
    expect(later).toMatchObject({
      code: "no_matching_board",
      message: "The ticket ended: no board could serve it for 60 s.",
      details: { unavailable: [] },
    });
    expect(later?.hint).not.toBe(UNAVAILABLE_HINT);
    expectValidEvents(t.events);
  });

  it("keeps a waiting ticket whose board comes back within 60 s", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const holder = leaseOf(t.engine.requestLease(AGENT, C6));
    const waiting = ticketOf(t.engine.requestLease(OWNER, C6));
    t.engine.endLease(holder.id, "board_removed", { boardId: "c6-000001" });
    t.engine.setBoardStatus("c6-000001", "offline");
    t.clock.advance(30 * SECOND);
    t.engine.setBoardStatus("c6-000001", "probing");
    t.clock.advance(5 * MINUTE);
    expect(t.engine.getTicket(OWNER, waiting.id).state).toBe("waiting");
  });

  it("cancels a waiting ticket; a granted one is returned with its leaseId", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const holder = leaseOf(t.engine.requestLease(AGENT, C6));
    const a = ticketOf(t.engine.requestLease(OTHER, C6));
    const b = ticketOf(t.engine.requestLease(OTHER, C6));

    expect(t.engine.cancelTicket(OTHER, b.id)).toMatchObject({
      state: "cancelled",
      ended: { error: { code: "ticket_cancelled", reason: "client" } },
    });
    const again = caught(() => t.engine.cancelTicket(OTHER, b.id));
    expect(again).toMatchObject({ code: "ticket_cancelled", reason: "client" });

    t.cleanup.auto = { status: "free" };
    t.engine.releaseLease(AGENT, holder.id);
    await t.engine.settled();
    const granted = t.engine.cancelTicket(OTHER, a.id);
    expect(granted.state).toBe("granted");
    expect(granted.leaseId).not.toBeNull();
    expect(t.events.filter((e) => e.type === "ticket.cancelled")).toEqual([
      expect.objectContaining({ data: { ticketId: b.id, by: "client" } }),
    ]);
  });

  it("lets the owner remove anyone's ticket", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    leaseOf(t.engine.requestLease(AGENT, C6));
    const waiting = ticketOf(t.engine.requestLease(OTHER, C6));
    expect(t.engine.removeTicket(waiting.id).ended?.error).toMatchObject({ reason: "owner" });
  });

  it("refuses another principal's ticket with ticket_not_owned", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    leaseOf(t.engine.requestLease(AGENT, C6));
    const waiting = ticketOf(t.engine.requestLease(OTHER, C6));
    for (const call of [
      () => t.engine.getTicket(AGENT, waiting.id),
      () => t.engine.heartbeatTicket(AGENT, waiting.id),
      () => t.engine.cancelTicket(AGENT, waiting.id),
    ]) {
      expect(caught(call).code).toBe("ticket_not_owned");
    }
    expect(caught(() => t.engine.getTicket(AGENT, "ticket_missing")).code).toBe("not_found");
  });
});

describe("granted leases and the claim", () => {
  async function granted(idleTimeout = 60) {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const holder = leaseOf(t.engine.requestLease(AGENT, C6));
    const waiting = ticketOf(t.engine.requestLease(OTHER, { ...C6, idleTimeout }));
    t.cleanup.auto = { status: "free" };
    t.engine.releaseLease(AGENT, holder.id);
    await t.engine.settled();
    const leaseId = t.engine.getTicket(OTHER, waiting.id).leaseId as string;
    return { ...t, ticketId: waiting.id, leaseId };
  }

  it("ends a granted lease that is never claimed and gets no heartbeat after its idleTimeout (KTD11)", async () => {
    const t = await granted(60);
    t.clock.advance(60 * SECOND - 1);
    expect(t.engine.getLease(t.leaseId)?.state).toBe("active");
    t.clock.advance(1);
    expect(t.engine.getLease(t.leaseId)?.ended?.reason).toBe("expired_idle");
  });

  it("keeps an unclaimed granted lease while its ticket gets heartbeats", async () => {
    const t = await granted(60);
    for (let i = 0; i < 5; i++) {
      t.clock.advance(50 * SECOND);
      t.engine.heartbeatTicket(OTHER, t.ticketId);
    }
    expect(t.engine.getLease(t.leaseId)?.state).toBe("active");
  });

  it("ignores ticket heartbeats for the idle deadline once the lease is claimed", async () => {
    const t = await granted(60);
    t.clock.advance(10 * SECOND);
    const claimed = t.engine.useLease(OTHER, t.leaseId);
    expect(claimed.claimedAt).toBe("2026-11-27T10:00:10.000Z");
    expect(claimed.idleExpiresAt).toBe("2026-11-27T10:01:10.000Z");
    t.clock.advance(40 * SECOND);
    t.engine.heartbeatTicket(OTHER, t.ticketId);
    expect(t.engine.getLease(t.leaseId)?.idleExpiresAt).toBe("2026-11-27T10:01:10.000Z");
    t.clock.advance(20 * SECOND);
    expect(t.engine.getLease(t.leaseId)?.ended?.reason).toBe("expired_idle");
  });
});

describe("activity and expiry", () => {
  it("resets the idle deadline on activity; tunnel bytes with no connected client do not (KTD10)", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 60 }));

    t.clock.advance(50 * SECOND);
    t.engine.useLease(AGENT, lease.id);
    t.clock.advance(50 * SECOND);
    t.engine.activity.bytes(lease.id, "c6-000001", 100); // recording only, no client
    t.clock.advance(10 * SECOND);
    expect(t.engine.getLease(lease.id)?.ended?.reason).toBe("expired_idle");
  });

  it("counts tunnel bytes in either direction while a client is connected", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 60 }));
    t.engine.activity.connected(lease.id, "c6-000001");
    expect(t.engine.getLease(lease.id)?.items[0]?.tunnelConnected).toBe(true);
    for (let i = 0; i < 10; i++) {
      t.clock.advance(50 * SECOND);
      t.engine.activity.bytes(lease.id, "c6-000001", 1);
    }
    expect(t.engine.getLease(lease.id)?.state).toBe("active");
    t.engine.activity.disconnected(lease.id, "c6-000001");
    t.clock.advance(50 * SECOND);
    t.engine.activity.bytes(lease.id, "c6-000001", 1);
    t.clock.advance(10 * SECOND);
    expect(t.engine.getLease(lease.id)?.ended?.reason).toBe("expired_idle");
  });

  it("writes activity to SQLite at most once per 30 s", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease0 = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 600 }));
    const stored = () => t.repo.db.select().from(lease).where(eq(lease.id, lease0.id)).get()?.lastActivityAt;
    t.engine.activity.connected(lease0.id, "c6-000001");
    t.clock.advance(10 * SECOND);
    t.engine.activity.bytes(lease0.id, "c6-000001", 1);
    expect(stored()?.toISOString()).toBe("2026-11-27T10:00:00.000Z");
    t.clock.advance(ACTIVITY_WRITE_INTERVAL_MS - 10 * SECOND);
    t.engine.activity.bytes(lease0.id, "c6-000001", 1);
    expect(stored()?.toISOString()).toBe("2026-11-27T10:00:30.000Z");
  });

  it("ends a continuously active lease at maxDuration with expired_max", async () => {
    const t = await setup();
    t.repo.setSetting("maxDuration", 600, t.clock.now());
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 60 }));
    expect(lease.hardExpiresAt).toBe("2026-11-27T10:10:00.000Z");
    for (let i = 0; i < 19; i++) {
      t.clock.advance(30 * SECOND);
      t.engine.renewLease(AGENT, lease.id);
    }
    expect(t.engine.getLease(lease.id)?.state).toBe("active");
    t.clock.advance(30 * SECOND);
    expect(t.engine.getLease(lease.id)?.ended).toMatchObject({ reason: "expired_max", at: "2026-11-27T10:10:00.000Z" });
  });

  it("freezes the idle deadline while power cycling and restarts it afterwards", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 60 }));
    t.engine.setLeaseState(lease.id, "power_cycling");
    expect(t.engine.getLease(lease.id)).toMatchObject({ state: "power_cycling", idleExpiresAt: null });
    t.clock.advance(5 * MINUTE);
    expect(t.engine.getLease(lease.id)?.state).toBe("power_cycling");
    t.engine.setLeaseState(lease.id, "active");
    t.clock.advance(60 * SECOND - 1);
    expect(t.engine.getLease(lease.id)?.state).toBe("active");
    t.clock.advance(1);
    expect(t.engine.getLease(lease.id)?.ended?.reason).toBe("expired_idle");
  });

  it("emits lease.renewed on an explicit renew", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 60 }));
    t.clock.advance(20 * SECOND);
    t.engine.renewLease(AGENT, lease.id);
    expect(t.events.at(-1)).toMatchObject({
      type: "lease.renewed",
      data: { leaseId: lease.id, idleExpiresAt: "2026-11-27T10:01:20.000Z", until: null },
    });
    expectValidEvents(t.events);
  });
});

describe("ownership and ended leases", () => {
  it("refuses a second principal on every lease operation with lease_not_owned", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    for (const call of [
      () => t.engine.useLease(OTHER, lease.id),
      () => t.engine.renewLease(OTHER, lease.id),
      () => t.engine.releaseLease(OTHER, lease.id),
      () => t.engine.useLease(OWNER, lease.id),
    ]) {
      expect(caught(call).code).toBe("lease_not_owned");
    }
    expect(t.engine.getLease(lease.id)?.state).toBe("active");
    expect(caught(() => t.engine.useLease(AGENT, "lease_missing")).code).toBe("not_found");
  });

  it("refuses every operation on an ended lease with lease_ended and the end reason", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.endLease(lease.id, "revoked_by_user", { detail: "token_revoked" });
    for (const call of [
      () => t.engine.useLease(AGENT, lease.id),
      () => t.engine.renewLease(AGENT, lease.id),
      () => t.engine.releaseLease(AGENT, lease.id),
    ]) {
      const error = caught(call);
      expect(error).toMatchObject({ code: "lease_ended", reason: "revoked_by_user", status: 410 });
      expect(error.details).toMatchObject({ end: { reason: "revoked_by_user", detail: "token_revoked" } });
    }
    expect(t.engine.endLease(lease.id, "board_error")).toBe(false);
  });

  it("answers a repeated release with lease_ended, reason released", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    expect(t.engine.releaseLease(AGENT, lease.id).ended?.reason).toBe("released");
    expect(caught(() => t.engine.releaseLease(AGENT, lease.id))).toMatchObject({
      code: "lease_ended",
      reason: "released",
    });
  });

  it("lists a principal's own leases, optionally only the active ones", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const mine = leaseOf(t.engine.requestLease(AGENT, C6));
    leaseOf(t.engine.requestLease(OTHER, C6));
    t.engine.releaseLease(AGENT, mine.id);
    expect(t.engine.listLeases(AGENT).map((l) => l.id)).toEqual([mine.id]);
    expect(t.engine.listLeases(AGENT, { active: true })).toEqual([]);
    expect(t.engine.listLeases(undefined, { active: true }).map((l) => l.owner)).toEqual([OTHER]);
  });
});

describe("the post-end sequence", () => {
  it("closes tunnels before the board enters cleaning and before any ticket is granted", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const holder = leaseOf(t.engine.requestLease(AGENT, C6));
    const waiting = ticketOf(t.engine.requestLease(OTHER, C6));
    const order: string[] = [];
    t.engine.onLeaseEnded((ended) => order.push(`tunnels closed ${ended.leaseId} ${ended.boardIds.join(",")}`));
    t.engine.scheduler.subscribe((event: FarmEvent) => {
      if (event.type === "board.status") order.push(`board ${event.data.status}`);
      else order.push(event.type);
    });
    t.cleanup.onStart = (request) => order.push(`cleanup ${request.boardId}`);
    t.cleanup.auto = { status: "free" };

    t.engine.releaseLease(AGENT, holder.id);
    await t.engine.settled();
    expect(order).toEqual([
      `tunnels closed ${holder.id} c6-000001`,
      "lease.ended",
      "board cleaning",
      "cleanup c6-000001",
      "board free",
      "board leased",
      "ticket.granted",
    ]);
    expect(t.engine.getTicket(OTHER, waiting.id).state).toBe("granted");
  });

  it("takes a board whose cleanup fails out of the pool and keeps needs_cleanup", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    const waiting = ticketOf(t.engine.requestLease(OWNER, C6));
    t.engine.releaseLease(AGENT, lease.id);
    t.cleanup.finish("c6-000001", { status: "tainted", detail: "efuse_changed" });
    await t.engine.settled();
    expect(t.boardRow("c6-000001")).toMatchObject({
      status: "tainted",
      statusDetail: "efuse_changed",
      needsCleanup: true,
    });
    expect(t.engine.getTicket(OWNER, waiting.id).state).toBe("waiting");
    t.clock.advance(UNSATISFIABLE_AFTER_MS);
    expect(t.engine.getTicket(OWNER, waiting.id).state).toBe("unsatisfiable");
  });

  it("treats a cleanup that throws as error cleanup_failed", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.engine.setCleanupHandler({ clean: () => Promise.reject(new Error("esptool died")) });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.releaseLease(AGENT, lease.id);
    await t.engine.settled();
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "error", statusDetail: "cleanup_failed" });
    expect(t.errors).toHaveLength(1);
  });

  it("leaves a board unplugged during its lease out of cleaning, with needs_cleanup set", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.setBoardStatus("c6-000001", "offline");
    t.engine.endLease(lease.id, "board_removed", { boardId: "c6-000001" });
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "offline", needsCleanup: true });
    expect(t.cleanup.started).toEqual([]);
    expect(t.events.find((e) => e.type === "lease.ended")).toMatchObject({
      level: "warning",
      data: { end: { reason: "board_removed", boardId: "c6-000001" } },
    });
  });
});

describe("transactions", () => {
  it("stores every event in the event table with the ID subscribers see", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.releaseLease(AGENT, lease.id);
    const rows = t.repo.db.select().from(eventTable).all();
    expect(rows.map((row) => [String(row.id), row.type])).toEqual(t.events.map((e) => [e.id, e.type]));
    expect(rows.find((row) => row.type === "lease.ended")).toMatchObject({ leaseId: lease.id });
  });

  it("changes neither SQLite nor memory nor subscribers when a command fails", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    // A trigger makes the lease insert fail inside the transaction, as a full disk would.
    t.opened.sqlite.exec(
      "CREATE TRIGGER refuse BEFORE INSERT ON lease_item BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
    );
    expect(() => t.engine.requestLease(AGENT, C6)).toThrow("disk full");
    expect(t.boardRow("c6-000001").status).toBe("free");
    expect(t.repo.db.select().from(lease).all()).toEqual([]);
    expect(t.events).toEqual([]);
    expect(t.engine.listLeases(undefined)).toEqual([]);
    t.opened.sqlite.exec("DROP TRIGGER refuse");
    expect(leaseOf(t.engine.requestLease(AGENT, C6)).items[0]?.boardId).toBe("c6-000001");
  });

  it("refuses a command started inside another", async () => {
    const t = await setup();
    expect(() => t.engine.scheduler.run("outer", () => t.engine.scheduler.run("inner", () => 1))).toThrow(
      "Scheduler: command inner started inside command outer.",
    );
  });

  it("rebuilds leases and the queue from SQLite when a new engine starts", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const holder = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 120 }));
    const first = ticketOf(t.engine.requestLease(OTHER, C6));
    const second = ticketOf(t.engine.requestLease(OWNER, C6));
    t.engine.stop();

    const restarted = new LeaseEngine({ repo: t.repo, clock: t.clock, cleanup: t.cleanup });
    restarted.start();
    expect(restarted.getLease(holder.id)).toMatchObject({ state: "active", idleExpiresAt: "2026-11-27T10:02:00.000Z" });
    expect(restarted.getTicket(OTHER, first.id).position).toBe(1);
    expect(restarted.getTicket(OWNER, second.id).position).toBe(2);
    t.clock.advance(60 * SECOND);
    expect(restarted.getTicket(OTHER, first.id).state).toBe("expired");
    t.clock.advance(60 * SECOND);
    expect(restarted.getLease(holder.id)?.ended?.reason).toBe("expired_idle");
    restarted.stop();
  });

  it("keeps idempotency keys across a restart, stored with the lease or ticket they produced", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6, { idempotencyKey: "k1" }));
    const ticket = ticketOf(t.engine.requestLease(OTHER, C6, { idempotencyKey: "k1" }));
    t.engine.stop();

    const restarted = new LeaseEngine({ repo: t.repo, clock: t.clock, cleanup: t.cleanup });
    restarted.start();
    // Within the ticket's heartbeat TTL, so it is still queued.
    t.clock.advance(30 * SECOND);
    expect(restarted.requestLease(AGENT, C6, { idempotencyKey: "k1" })).toMatchObject({
      kind: "lease",
      replayed: true,
      lease: { id: lease.id },
    });
    const again = restarted.requestLease(OTHER, { ...C6, idleTimeout: 300 }, { idempotencyKey: "k1" });
    expect(again).toMatchObject({ kind: "ticket", replayed: true, ticket: { id: ticket.id, position: 1 } });
    // A replay passes no check: the limit and the queue are as the first request left them.
    expect(restarted.listLeases(undefined)).toHaveLength(1);
    expect(
      caught(() => restarted.requestLease(AGENT, { selector: { boardId: "c6-000001" } }, { idempotencyKey: "k1" })),
    ).toMatchObject({ code: "invalid_request", details: { header: "Idempotency-Key" } });
    restarted.stop();
  });

  it("stores nothing for a request that failed, so its retry runs again", async () => {
    const t = await setup();
    expect(caught(() => t.engine.requestLease(AGENT, C6, { idempotencyKey: "k1" })).code).toBe("no_matching_board");
    t.addBoard({ id: "c6-000001" });
    expect(t.engine.requestLease(AGENT, C6, { idempotencyKey: "k1" })).toMatchObject({
      kind: "lease",
      replayed: false,
    });
  });

  it("restarts the cleanup of a board left cleaning", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.releaseLease(AGENT, lease.id);
    t.engine.stop();
    const restarted = new LeaseEngine({
      repo: t.repo,
      clock: t.clock,
      cleanup: { clean: async () => ({ status: "free" }) },
    });
    restarted.start();
    await restarted.settled();
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "free", needsCleanup: false });
    restarted.stop();
  });

  it("uses the defaults when a setting holds an invalid value, and reports it", async () => {
    const t = await setup();
    t.repo.db.insert(setting).values({ key: "maxDuration", value: "two hours", updatedAt: t.clock.now() }).run();
    t.addBoard({ id: "c6-000001" });
    expect(leaseOf(t.engine.requestLease(AGENT, C6)).hardExpiresAt).toBe("2026-11-27T12:00:00.000Z");
    expect(String(t.errors[0])).toContain("setting maxDuration has an invalid value");
  });

  it("prunes events and idempotency keys on its maintenance timer", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const granted = leaseOf(t.engine.requestLease(AGENT, C6, { idempotencyKey: "maintenance" }));
    t.engine.releaseLease(AGENT, granted.id);
    t.clock.setWall(new Date(t.clock.now().getTime() + EVENT_RETENTION_MS + 1));
    t.clock.advance(MAINTENANCE_INTERVAL_MS - 1);
    expect(t.repo.db.select().from(eventTable).all().length).toBeGreaterThan(0);
    expect(t.repo.db.select().from(idempotencyKey).all()).toHaveLength(1);
    t.clock.advance(1);
    expect(t.repo.db.select().from(idempotencyKey).all()).toEqual([]);
    expect(t.repo.db.select().from(eventTable).all()).toEqual([]);
  });

  it("starts once", async () => {
    const t = await setup();
    expect(() => t.engine.start()).toThrow("LeaseEngine.start: already started");
    await flush();
  });
});

describe("board choice", () => {
  it("gives the least recently used of two free boards", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    t.cleanup.auto = { status: "free" };
    const first = leaseOf(t.engine.requestLease(AGENT, C6));
    expect(first.items[0]?.boardId).toBe("c6-000001");
    t.engine.releaseLease(AGENT, first.id);
    await t.engine.settled();
    t.clock.advance(SECOND);
    const second = leaseOf(t.engine.requestLease(AGENT, C6));
    expect(second.items[0]?.boardId).toBe("c6-000002");
    t.engine.releaseLease(AGENT, second.id);
    await t.engine.settled();
    expect(leaseOf(t.engine.requestLease(AGENT, C6)).items[0]?.boardId).toBe("c6-000001");
  });
});

describe("review fixes", () => {
  it("cleans a board unplugged during its lease when it comes back, then grants it", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease0 = leaseOf(t.engine.requestLease(AGENT, C6));
    const waiting = ticketOf(t.engine.requestLease(OWNER, C6));
    t.engine.setBoardStatus("c6-000001", "offline");
    t.engine.endLease(lease0.id, "board_removed", { boardId: "c6-000001" });
    t.engine.setBoardStatus("c6-000001", "probing");
    t.engine.setBoardStatus("c6-000001", "free");
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "cleaning", needsCleanup: true });
    expect(t.cleanup.started).toEqual([{ boardId: "c6-000001", leaseId: null }]);
    t.cleanup.finish("c6-000001");
    await t.engine.settled();
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "leased", needsCleanup: false });
    expect(t.engine.getTicket(OWNER, waiting.id).state).toBe("granted");
  });

  it("cleans a generic-serial board unplugged during its lease when it comes back unidentified, then grants it", async () => {
    const t = await setup();
    t.addBoard({ id: "serial-000001", family: "generic-serial", chip: null, status: "unidentified" });
    const serial = { selector: { family: "generic-serial" } };
    const lease0 = leaseOf(t.engine.requestLease(AGENT, serial));
    const waiting = ticketOf(t.engine.requestLease(OWNER, serial));
    t.engine.setBoardStatus("serial-000001", "offline");
    t.engine.endLease(lease0.id, "board_removed", { boardId: "serial-000001" });
    t.engine.setBoardStatus("serial-000001", "probing");
    t.engine.setBoardStatus("serial-000001", "unidentified");
    expect(t.boardRow("serial-000001")).toMatchObject({ status: "cleaning", needsCleanup: true });
    expect(t.cleanup.started).toEqual([{ boardId: "serial-000001", leaseId: null }]);
    t.cleanup.finish("serial-000001", { status: "unidentified" });
    await t.engine.settled();
    expect(t.boardRow("serial-000001")).toMatchObject({ status: "leased", needsCleanup: false });
    expect(t.engine.getTicket(OWNER, waiting.id).state).toBe("granted");
  });

  it("cleans at startup an unidentified board left with needs_cleanup", async () => {
    const t = await setup();
    t.addBoard({ id: "serial-000001", family: "generic-serial", chip: null, status: "unidentified" });
    t.repo.db.update(board).set({ needsCleanup: true }).where(eq(board.id, "serial-000001")).run();
    t.engine.stop();
    const restarted = new LeaseEngine({
      repo: t.repo,
      clock: t.clock,
      cleanup: { clean: async () => ({ status: "unidentified" }) },
    });
    restarted.start();
    expect(t.boardRow("serial-000001").status).toBe("cleaning");
    await restarted.settled();
    expect(t.boardRow("serial-000001")).toMatchObject({ status: "unidentified", needsCleanup: false });
    restarted.stop();
  });

  it("answers false when an operation ends on a lease that ended meanwhile, and not_found for an unknown lease", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease0 = leaseOf(t.engine.requestLease(AGENT, C6));
    expect(t.engine.setLeaseState(lease0.id, "busy")).toBe(true);
    t.engine.releaseLease(AGENT, lease0.id);
    expect(t.engine.setLeaseState(lease0.id, "active")).toBe(false);
    expect(t.engine.getLease(lease0.id)?.state).toBe("ended");
    expect(caught(() => t.engine.setLeaseState("lease_missing", "active")).code).toBe("not_found");
  });

  it("restarts the cleanup of a board unplugged during its cleanup, and ignores the void outcome", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease0 = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.releaseLease(AGENT, lease0.id);
    t.engine.setBoardStatus("c6-000001", "offline");
    t.engine.setBoardStatus("c6-000001", "free");
    expect(t.boardRow("c6-000001").status).toBe("cleaning");
    // The first cleanup is still running; the second waits for it.
    expect(t.cleanup.started).toHaveLength(1);
    t.cleanup.finish("c6-000001", { status: "error", detail: "gone" });
    await flush();
    expect(t.boardRow("c6-000001").status).toBe("cleaning");
    expect(t.cleanup.started).toEqual([
      { boardId: "c6-000001", leaseId: lease0.id },
      { boardId: "c6-000001", leaseId: null },
    ]);
    t.cleanup.finish("c6-000001");
    await t.engine.settled();
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "free", needsCleanup: false });
  });

  it("cleans at startup a board that came back free with needs_cleanup", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.repo.db.update(board).set({ needsCleanup: true }).where(eq(board.id, "c6-000001")).run();
    t.engine.stop();
    const restarted = new LeaseEngine({
      repo: t.repo,
      clock: t.clock,
      cleanup: { clean: async () => ({ status: "free" }) },
    });
    restarted.start();
    expect(t.boardRow("c6-000001").status).toBe("cleaning");
    await restarted.settled();
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "free", needsCleanup: false });
    restarted.stop();
  });

  it("refuses a selector only an excluded board matches, and returns an excluded board as disabled after cleanup", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "s3-000002", chip: "esp32s3", excluded: true });
    expect(caught(() => t.engine.requestLease(OWNER, { selector: { chip: "esp32s3" } })).code).toBe(
      "no_matching_board",
    );
    const lease0 = leaseOf(t.engine.requestLease(AGENT, C6));
    t.repo.db.update(boardSettings).set({ excluded: true }).where(eq(boardSettings.boardId, "c6-000001")).run();
    t.cleanup.auto = { status: "free" };
    t.engine.releaseLease(AGENT, lease0.id);
    await t.engine.settled();
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "disabled", needsCleanup: false });
  });

  it("returns an unidentified board to the pool as unidentified", async () => {
    const t = await setup();
    t.addBoard({ id: "serial-000001", family: "generic-serial", chip: null, status: "unidentified" });
    const lease0 = leaseOf(t.engine.requestLease(AGENT, { selector: { family: "generic-serial" } }));
    t.cleanup.auto = { status: "unidentified" };
    t.engine.releaseLease(AGENT, lease0.id);
    await t.engine.settled();
    expect(t.boardRow("serial-000001")).toMatchObject({ status: "unidentified", needsCleanup: false });
    expect(caught(() => t.engine.requestLease(AGENT, { selector: {} })).code).toBe("no_matching_board");
  });

  it("does not let an older ticket take, out of preference, the only board a younger ticket can use", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001", recoverable: true, status: "probing" });
    t.addBoard({ id: "c6-000002", status: "probing" });
    const older = ticketOf(t.engine.requestLease(OTHER, C6));
    const younger = ticketOf(t.engine.requestLease(OWNER, { selector: { boardId: "c6-000001" } }));
    t.repo.db.update(board).set({ status: "free" }).run();
    t.engine.boardsChanged();
    const olderLease = t.engine.getTicket(OTHER, older.id).leaseId as string;
    const youngerLease = t.engine.getTicket(OWNER, younger.id).leaseId as string;
    expect(t.engine.getLease(olderLease)?.items[0]?.boardId).toBe("c6-000002");
    expect(t.engine.getLease(youngerLease)?.items[0]?.boardId).toBe("c6-000001");
  });

  it("stores a frozen idle deadline as null, so a restart gives the lease a full idleTimeout", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease0 = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 60 }));
    t.engine.setLeaseState(lease0.id, "busy");
    expect(t.repo.db.select().from(lease).where(eq(lease.id, lease0.id)).get()?.idleExpiresAt).toBeNull();
    t.clock.advance(10 * MINUTE);
    t.engine.stop();
    const restarted = new LeaseEngine({ repo: t.repo, clock: t.clock, cleanup: t.cleanup });
    restarted.start();
    expect(restarted.getLease(lease0.id)).toMatchObject({ state: "active", idleExpiresAt: "2026-11-27T10:11:00.000Z" });
    restarted.stop();
  });

  it("stores the restarted idle deadline when an operation ends", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease0 = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 60 }));
    t.engine.setLeaseState(lease0.id, "busy");
    t.clock.advance(5 * MINUTE);
    t.engine.setLeaseState(lease0.id, "active");
    expect(t.repo.db.select().from(lease).where(eq(lease.id, lease0.id)).get()?.idleExpiresAt?.toISOString()).toBe(
      "2026-11-27T10:06:00.000Z",
    );
  });

  it("refuses commands after stop and before start", async () => {
    const t = await setup({ start: false });
    t.addBoard({ id: "c6-000001" });
    expect(() => t.engine.requestLease(AGENT, C6)).toThrow("LeaseEngine: not running");
    t.engine.start();
    const lease0 = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.stop();
    expect(() => t.engine.releaseLease(AGENT, lease0.id)).toThrow("LeaseEngine: not running");
    expect(() => t.engine.setBoardStatus("c6-000001", "offline")).toThrow("LeaseEngine: not running");
  });

  it("counts no tunnel connection on an ended or unknown lease", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease0 = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.releaseLease(AGENT, lease0.id);
    expect(t.engine.activity.connected(lease0.id, "c6-000001")).toBe(false);
    expect(t.engine.activity.isConnected(lease0.id, "c6-000001")).toBe(false);
    expect(t.engine.activity.connected("lease_missing", "c6-000001")).toBe(false);
  });

  it("reports an invalid setting once", async () => {
    const t = await setup();
    t.repo.db.insert(setting).values({ key: "ticketTtl", value: -1, updatedAt: t.clock.now() }).run();
    t.addBoard({ id: "c6-000001" });
    leaseOf(t.engine.requestLease(AGENT, C6));
    ticketOf(t.engine.requestLease(OTHER, C6));
    ticketOf(t.engine.requestLease(OTHER, C6));
    expect(t.errors.map(String)).toEqual(["Error: setting ticketTtl has an invalid value -1; using the default"]);
  });

  it("still publishes events and runs effects when an in-memory update fails after the commit", async () => {
    const t = await setup();
    let ran = false;
    t.engine.scheduler.run("failingUpdate", (ctx) => {
      ctx.commit(() => {
        throw new Error("update failed");
      });
      ctx.emit({ type: "ticket.expired", ticketId: "ticket_x", data: { ticketId: "ticket_x" } });
      ctx.effect(() => {
        ran = true;
      });
    });
    expect(types(t.events)).toEqual(["ticket.expired"]);
    expect(ran).toBe(true);
    expect(t.errors.map(String)).toEqual(["Error: update failed"]);
  });
});
