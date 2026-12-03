import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ticket, ticketItem } from "../../src/db/schema.ts";
import { type LeaseRequestOutcome, UNSATISFIABLE_AFTER_MS } from "../../src/leases/engine.ts";
import { LEASE_SETTINGS } from "../../src/leases/settings.ts";
import { AGENT, expectValidEvents, flush, OTHER, OWNER, setup } from "./helpers.ts";

// Leases outlive the starvation timeout without activity.
const C6 = { selector: { chip: "esp32c6" }, idleTimeout: 1800 };
const TWO_C6 = { items: [{ chip: "esp32c6" }, { chip: "esp32c6" }], idleTimeout: 1800 };
const SECOND = 1000;
const STARVATION_MS = LEASE_SETTINGS.starvationTimeout.default * SECOND;

function leaseOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "lease") throw new Error(`expected a lease, got a ${outcome.kind}`);
  return outcome.lease;
}

function ticketOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "ticket") throw new Error(`expected a ticket, got a ${outcome.kind}`);
  return outcome.ticket;
}

type Farm = Awaited<ReturnType<typeof setup>>;

/** The board reserved for each item of a ticket, by position. */
function reserved(t: Farm, ticketId: string): (string | null)[] {
  return t.repo.db
    .select({ boardId: ticketItem.reservedBoardId })
    .from(ticketItem)
    .where(eq(ticketItem.ticketId, ticketId))
    .orderBy(ticketItem.position)
    .all()
    .map((row) => row.boardId);
}

/** Ends a lease and finishes its boards' cleanups, so the boards return to the queue. */
async function free(t: Farm, owner: typeof AGENT, leaseId: string): Promise<void> {
  const boardIds = t.engine.getLease(leaseId)?.items.map((item) => item.boardId) ?? [];
  t.engine.releaseLease(owner, leaseId);
  for (const boardId of boardIds) t.cleanup.finish(boardId);
  await flush();
}

describe("multi-item leases", () => {
  it("grants two C6 boards together or queues a ticket, never one board alone", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const pair = leaseOf(t.engine.requestLease(AGENT, TWO_C6));
    expect(pair.items.map((item) => item.boardId).sort()).toEqual(["c6-000001", "c6-000002"]);
    t.engine.releaseLease(AGENT, pair.id);
    t.cleanup.finish("c6-000001");
    await flush();

    // One C6 is free, the other is still being cleaned: a ticket, and the free board stays free.
    const waiting = ticketOf(t.engine.requestLease(OTHER, TWO_C6));
    expect(waiting.state).toBe("waiting");
    expect(t.boardRow("c6-000001").status).toBe("free");
    expect(t.engine.listLeases(OTHER)).toEqual([]);

    t.cleanup.finish("c6-000002");
    await flush();
    const granted = t.engine.getTicket(OTHER, waiting.id);
    expect(granted.state).toBe("granted");
    const lease = t.engine.getLease(granted.leaseId as string);
    expect(lease?.items.map((item) => item.boardId).sort()).toEqual(["c6-000001", "c6-000002"]);
    expectValidEvents(t.events);
  });

  it("lets single requests take a free board before starvationTimeout, and reserves it for the ticket after", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const first = leaseOf(t.engine.requestLease(AGENT, C6));
    const second = leaseOf(t.engine.requestLease(AGENT, C6));
    // The owner's tickets need no heartbeat, so the clock can run for minutes.
    const multi = ticketOf(t.engine.requestLease(OWNER, TWO_C6));

    // Before the timeout, a freed board goes to whoever asks for one board.
    await free(t, AGENT, first.id);
    const overtaking = leaseOf(t.engine.requestLease(OTHER, C6));
    expect(overtaking.items[0]?.boardId).toBe("c6-000001");
    expect(t.engine.getTicket(OWNER, multi.id).state).toBe("waiting");

    t.clock.advance(STARVATION_MS - 1);
    expect(t.engine.getTicket(OWNER, multi.id).state).toBe("waiting");
    t.clock.advance(1);
    expect(t.engine.getTicket(OWNER, multi.id)).toMatchObject({ state: "starving", position: 1 });
    const row = t.repo.db.select().from(ticket).where(eq(ticket.id, multi.id)).get();
    expect(row?.starvingSince?.toISOString()).toBe(t.clock.now().toISOString());

    // After it, the freed board is reserved for the starving ticket: it stays free, and single requests queue.
    await free(t, OTHER, overtaking.id);
    expect(t.boardRow("c6-000001").status).toBe("free");
    expect(reserved(t, multi.id)).toEqual(["c6-000001", null]);
    const queued = ticketOf(t.engine.requestLease(OTHER, C6));
    expect(queued.position).toBe(2);

    // The second board completes the set: the ticket is granted both, and the reservation is gone.
    await free(t, AGENT, second.id);
    const granted = t.engine.getTicket(OWNER, multi.id);
    expect(granted.state).toBe("granted");
    expect(
      t.engine
        .getLease(granted.leaseId as string)
        ?.items.map((item) => item.boardId)
        .sort(),
    ).toEqual(["c6-000001", "c6-000002"]);
    expect(reserved(t, multi.id)).toEqual([null, null]);
    expect(t.engine.getTicket(OTHER, queued.id)).toMatchObject({ state: "waiting", position: 1 });
    expectValidEvents(t.events);
  });

  it("reserves a board that is already free when the ticket starts starving", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const pair = leaseOf(t.engine.requestLease(AGENT, TWO_C6));
    const multi = ticketOf(t.engine.requestLease(OWNER, TWO_C6));
    t.engine.releaseLease(AGENT, pair.id);
    t.cleanup.finish("c6-000002");
    await flush();
    expect(reserved(t, multi.id)).toEqual([null, null]);

    t.clock.advance(STARVATION_MS);
    expect(reserved(t, multi.id)).toEqual(["c6-000002", null]);
    expect(t.engine.requestLease(OTHER, C6).kind).toBe("ticket");
  });

  it("serves two starving tickets one after the other, the older first, without splitting the boards", async () => {
    const t = await setup();
    for (const id of ["c6-000001", "c6-000002", "c6-000003"]) t.addBoard({ id });
    const leases = [1, 2, 3].map(() => leaseOf(t.engine.requestLease(AGENT, C6)));
    const older = ticketOf(t.engine.requestLease(OWNER, TWO_C6));
    t.clock.advance(SECOND);
    const younger = ticketOf(t.engine.requestLease(OWNER, TWO_C6));
    t.clock.advance(STARVATION_MS);
    expect(t.engine.getTicket(OWNER, older.id).state).toBe("starving");
    expect(t.engine.getTicket(OWNER, younger.id).state).toBe("starving");

    // Only the oldest starving ticket reserves boards.
    await free(t, AGENT, (leases[0] as { id: string }).id);
    expect(reserved(t, older.id)).toEqual(["c6-000001", null]);
    expect(reserved(t, younger.id)).toEqual([null, null]);

    await free(t, AGENT, (leases[1] as { id: string }).id);
    const olderLease = t.engine.getTicket(OWNER, older.id).leaseId as string;
    expect(t.engine.getTicket(OWNER, older.id).state).toBe("granted");
    expect(t.engine.getTicket(OWNER, younger.id).state).toBe("starving");

    // The younger ticket now reserves what frees up, and gets the set once the older lease ends.
    await free(t, AGENT, (leases[2] as { id: string }).id);
    expect(reserved(t, younger.id)).toEqual(["c6-000003", null]);
    await free(t, OWNER, olderLease);
    expect(t.engine.getTicket(OWNER, younger.id).state).toBe("granted");
    expect(reserved(t, younger.id)).toEqual([null, null]);
  });

  it("releases the reserved boards when the starving ticket expires, to the next ticket in the queue", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const first = leaseOf(t.engine.requestLease(OWNER, C6));
    leaseOf(t.engine.requestLease(OWNER, C6));
    const multi = ticketOf(t.engine.requestLease(AGENT, TWO_C6));
    // Heartbeats keep the token's ticket until it starves.
    for (let elapsed = 0; elapsed < STARVATION_MS; elapsed += 30 * SECOND) {
      t.clock.advance(30 * SECOND);
      t.engine.heartbeatTicket(AGENT, multi.id);
    }
    expect(t.engine.getTicket(AGENT, multi.id).state).toBe("starving");
    await free(t, OWNER, first.id);
    expect(reserved(t, multi.id)).toEqual(["c6-000001", null]);
    const single = ticketOf(t.engine.requestLease(OWNER, C6));

    // No heartbeat for ticketTtl: the ticket expires, its reservation goes, and the single ticket gets the board.
    t.clock.advance(LEASE_SETTINGS.ticketTtl.default * SECOND);
    expect(t.engine.getTicket(AGENT, multi.id).state).toBe("expired");
    expect(reserved(t, multi.id)).toEqual([null, null]);
    const granted = t.engine.getTicket(OWNER, single.id);
    expect(granted.state).toBe("granted");
    expect(t.engine.getLease(granted.leaseId as string)?.items[0]?.boardId).toBe("c6-000001");
  });

  it("releases the reserved boards when the starving ticket is cancelled", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const first = leaseOf(t.engine.requestLease(AGENT, C6));
    leaseOf(t.engine.requestLease(AGENT, C6));
    const multi = ticketOf(t.engine.requestLease(OWNER, TWO_C6));
    t.clock.advance(STARVATION_MS);
    await free(t, AGENT, first.id);
    expect(reserved(t, multi.id)).toEqual(["c6-000001", null]);
    t.engine.removeTicket(multi.id);
    expect(reserved(t, multi.id)).toEqual([null, null]);
    expect(t.engine.requestLease(OTHER, C6).kind).toBe("lease");
  });

  it("gives the reserved boards to the next ticket at once when the token of the starving ticket is revoked", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const first = leaseOf(t.engine.requestLease(OWNER, C6));
    leaseOf(t.engine.requestLease(OWNER, C6));
    const multi = ticketOf(t.engine.requestLease(AGENT, TWO_C6));
    for (let elapsed = 0; elapsed < STARVATION_MS; elapsed += 30 * SECOND) {
      t.clock.advance(30 * SECOND);
      t.engine.heartbeatTicket(AGENT, multi.id);
    }
    await free(t, OWNER, first.id);
    expect(reserved(t, multi.id)).toEqual(["c6-000001", null]);
    const single = ticketOf(t.engine.requestLease(OWNER, C6));

    // The token holds no lease, only the starving ticket: ending it still offers the queue its board.
    expect(t.engine.endOwner(AGENT, "token_revoked")).toEqual({ leaseIds: [], ticketIds: [multi.id] });
    expect(reserved(t, multi.id)).toEqual([null, null]);
    expect(t.engine.getTicket(OWNER, single.id).state).toBe("granted");
  });

  it("gives the reserved boards to the next ticket when the starving ticket becomes unsatisfiable", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const first = leaseOf(t.engine.requestLease(AGENT, C6));
    const second = leaseOf(t.engine.requestLease(AGENT, C6));
    const multi = ticketOf(t.engine.requestLease(OWNER, TWO_C6));
    t.clock.advance(STARVATION_MS);
    await free(t, AGENT, first.id);
    expect(reserved(t, multi.id)).toEqual(["c6-000001", null]);
    const single = ticketOf(t.engine.requestLease(OWNER, C6));

    // The second board is unplugged for good: one C6 is left, and the pair can never be served.
    t.engine.setBoardStatus("c6-000002", "offline");
    t.engine.endLease(second.id, "board_removed", { boardId: "c6-000002" });
    expect(t.engine.getTicket(OWNER, single.id).state).toBe("waiting");
    t.clock.advance(UNSATISFIABLE_AFTER_MS);
    expect(t.engine.getTicket(OWNER, multi.id).state).toBe("unsatisfiable");
    expect(reserved(t, multi.id)).toEqual([null, null]);
    const granted = t.engine.getTicket(OWNER, single.id);
    expect(granted.state).toBe("granted");
    expect(t.engine.getLease(granted.leaseId as string)?.items[0]?.boardId).toBe("c6-000001");
  });

  it("keeps the reservation and the starving state across a restart", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const first = leaseOf(t.engine.requestLease(AGENT, C6));
    leaseOf(t.engine.requestLease(AGENT, C6));
    const multi = ticketOf(t.engine.requestLease(OWNER, TWO_C6));
    t.clock.advance(STARVATION_MS);
    await free(t, AGENT, first.id);
    t.engine.stop();

    const again = await setup({ dataDir: t.dataDir, clock: t.clock });
    expect(again.engine.getTicket(OWNER, multi.id).state).toBe("starving");
    expect(reserved(again, multi.id)).toEqual(["c6-000001", null]);
    expect(again.engine.requestLease(OTHER, C6).kind).toBe("ticket");
  });

  it("starts the starvation countdown of a waiting ticket again after a restart, from its creation", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    leaseOf(t.engine.requestLease(AGENT, TWO_C6));
    const multi = ticketOf(t.engine.requestLease(OWNER, TWO_C6));
    t.clock.advance(STARVATION_MS / 2);
    t.engine.stop();

    const again = await setup({ dataDir: t.dataDir, clock: t.clock });
    again.clock.advance(STARVATION_MS / 2 - 1);
    expect(again.engine.getTicket(OWNER, multi.id).state).toBe("waiting");
    again.clock.advance(1);
    expect(again.engine.getTicket(OWNER, multi.id).state).toBe("starving");
  });

  it("starves a waiting ticket no later than starvationTimeout after a restart whose clock lags", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    leaseOf(t.engine.requestLease(AGENT, TWO_C6));
    const multi = ticketOf(t.engine.requestLease(OWNER, TWO_C6));
    t.engine.stop();

    // A power loss: the wall clock comes back three hours behind, until NTP synchronizes it.
    t.clock.reboot();
    t.clock.setWall(new Date(t.clock.now().getTime() - 3 * 3600 * SECOND));
    const again = await setup({ dataDir: t.dataDir, clock: t.clock });
    again.clock.advance(STARVATION_MS - 1);
    expect(again.engine.getTicket(OWNER, multi.id).state).toBe("waiting");
    again.clock.advance(1);
    expect(again.engine.getTicket(OWNER, multi.id).state).toBe("starving");
  });

  it("never starves a single-item ticket", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    leaseOf(t.engine.requestLease(AGENT, C6));
    const single = ticketOf(t.engine.requestLease(OWNER, C6));
    t.clock.advance(2 * STARVATION_MS);
    expect(t.engine.getTicket(OWNER, single.id).state).toBe("waiting");
  });

  it("uses the starvationTimeout setting", async () => {
    const t = await setup();
    t.repo.setSetting(LEASE_SETTINGS.starvationTimeout.key, 60, t.clock.now());
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    leaseOf(t.engine.requestLease(AGENT, TWO_C6));
    const multi = ticketOf(t.engine.requestLease(OWNER, TWO_C6));
    t.clock.advance(60 * SECOND);
    expect(t.engine.getTicket(OWNER, multi.id).state).toBe("starving");
  });

  it("ends a two-board lease as a whole when endLease names one board with board_error", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const pair = leaseOf(t.engine.requestLease(AGENT, TWO_C6));
    t.engine.setBoardStatus("c6-000002", "error", "power_verify_failed");
    t.engine.endLease(pair.id, "board_error", { boardId: "c6-000002" });
    const ended = t.engine.getLease(pair.id);
    expect(ended).toMatchObject({ state: "ended", ended: { reason: "board_error", boardId: "c6-000002" } });
    expect(() => t.engine.useLease(AGENT, pair.id)).toThrow(
      expect.objectContaining({ code: "lease_ended", reason: "board_error" }),
    );
    // The healthy board is cleaned and returns; the failed one keeps needs_cleanup out of the pool.
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "cleaning", needsCleanup: true });
    expect(t.boardRow("c6-000002")).toMatchObject({ status: "error", needsCleanup: true });
    const ends = t.events.filter((event) => event.type === "lease.ended");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ level: "error", data: { end: { reason: "board_error", boardId: "c6-000002" } } });
  });
});
