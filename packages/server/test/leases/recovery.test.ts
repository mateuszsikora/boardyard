// Restart recovery (plan U10): the restart grace, the clock-sync gate of absolute deadlines, leases whose board
// is missing after the first scan, and, through startServer, a restart with a leased board on a fake transport.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventListSchema, type FarmEvent, LeaseRequestResultSchema, LeaseSchema } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { board, event as eventTable, leaseItem, lease as leaseTable, operation } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { LeaseEngine } from "../../src/leases/engine.ts";
import {
  BOARD_MISSING_DETAIL,
  CLOCK_SYNC_FALLBACK_MS,
  CLOCK_SYNC_MAX_WAIT_MS,
  CLOCK_SYNC_POLL_MS,
  CLOCK_UNSYNCHRONIZED_MESSAGE,
  CLOCK_UNSYNCHRONIZED_NO_WAIT_MESSAGE,
  RESTART_GRACE_MS,
  RestartRecovery,
  timesyncRemovedMessage,
} from "../../src/leases/recovery.ts";
import { LEASE_SETTINGS } from "../../src/leases/settings.ts";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import { tempDir } from "../db/helpers.ts";
import { eventually, MemoryLogger, startTestServer } from "../helpers.ts";
import { AGENT, expectValidEvents, flush, OTHER, OWNER, setup } from "./helpers.ts";

const C6 = { selector: { chip: "esp32c6" } };
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const engines: LeaseEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
});

type Setup = Awaited<ReturnType<typeof setup>>;

/** A timesync directory: with the `synchronized` file when `synced`, as systemd-timesyncd leaves it. */
function timesyncDir(synced: boolean): string {
  const dir = tempDir("boardyard-timesync-");
  if (synced) synchronize(dir);
  return dir;
}

function synchronize(dir: string): void {
  writeFileSync(join(dir, "synchronized"), "");
}

/**
 * Stops the engine of `t` and starts a new one on the same database and clock through restart recovery, as the
 * next server process would; `present` says which boards the first scan found (all by default).
 */
function restart(t: Setup, options: { timesyncDir: string; present?: (boardId: string) => boolean }) {
  t.engine.stop();
  const engine = new LeaseEngine({
    repo: t.repo,
    clock: t.clock,
    cleanup: t.cleanup,
    onError: (e) => t.errors.push(e),
  });
  engines.push(engine);
  const events: FarmEvent[] = [];
  engine.scheduler.subscribe((event) => events.push(event));
  const logger = new MemoryLogger();
  const recovery = new RestartRecovery({
    engine,
    timesyncDir: options.timesyncDir,
    present: options.present ?? (() => true),
    logger,
  });
  recovery.start();
  return { engine, events, logger, recovery };
}

function leaseOf(outcome: ReturnType<LeaseEngine["requestLease"]>) {
  if (outcome.kind !== "lease") throw new Error(`expected a lease, got a ${outcome.kind}`);
  return outcome.lease;
}

function ticketOf(outcome: ReturnType<LeaseEngine["requestLease"]>) {
  if (outcome.kind !== "ticket") throw new Error(`expected a ticket, got a ${outcome.kind}`);
  return outcome.ticket;
}

const at = (t: Setup, ms: number) => new Date(t.clock.now().getTime() + ms).toISOString();

describe("the restart grace", () => {
  it("keeps an active lease whose board is present, with its idle deadline at least now plus the grace (AE4)", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.stop();
    // The server is down for 10 minutes, longer than the lease's 5 minute idleTimeout.
    t.clock.advance(10 * MINUTE);

    const r = restart(t, { timesyncDir: timesyncDir(true) });
    expect(r.recovery.checkBoards()).toEqual([]);
    expect(r.engine.getLease(lease.id)).toMatchObject({ state: "active", idleExpiresAt: at(t, RESTART_GRACE_MS) });
    expect(t.boardRow("c6-000001").status).toBe("leased");
    t.clock.advance(RESTART_GRACE_MS - 1);
    expect(r.engine.getLease(lease.id)?.state).toBe("active");
    t.clock.advance(1);
    expect(r.engine.getLease(lease.id)?.ended?.reason).toBe("expired_idle");
    expect(t.errors).toEqual([]);
  });

  it("keeps a later idle deadline as it was", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    const idleExpiresAt = lease.idleExpiresAt;
    t.engine.stop();
    t.clock.advance(MINUTE);

    const r = restart(t, { timesyncDir: timesyncDir(true) });
    expect(r.engine.getLease(lease.id)?.idleExpiresAt).toBe(idleExpiresAt);
  });

  it("brings tickets back in their original order, with the grace on their heartbeats", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const holder = leaseOf(t.engine.requestLease(OWNER, C6));
    const first = ticketOf(t.engine.requestLease(AGENT, C6));
    const second = ticketOf(t.engine.requestLease(OTHER, C6));
    t.engine.stop();
    // Down for 5 minutes, longer than the 60 s ticketTtl.
    t.clock.advance(5 * MINUTE);

    const r = restart(t, { timesyncDir: timesyncDir(true) });
    r.recovery.checkBoards();
    expect(r.engine.getTicket(AGENT, first.id)).toMatchObject({
      state: "waiting",
      position: 1,
      heartbeatExpiresAt: at(t, RESTART_GRACE_MS),
    });
    expect(r.engine.getTicket(OTHER, second.id)).toMatchObject({ state: "waiting", position: 2 });
    r.engine.heartbeatTicket(AGENT, first.id);
    r.engine.heartbeatTicket(OTHER, second.id);
    r.engine.releaseLease(OWNER, holder.id);
    await flush();
    t.cleanup.finish("c6-000001");
    await flush();
    expect(r.engine.getTicket(AGENT, first.id).state).toBe("granted");
    expect(r.engine.getTicket(OTHER, second.id)).toMatchObject({ state: "waiting", position: 1 });
    expectValidEvents(r.events);
  });

  it("restarts the cleanup of a board left with needs_cleanup from the beginning", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, C6));
    t.engine.releaseLease(AGENT, lease.id);
    await flush();
    expect(t.cleanup.started).toEqual([{ boardId: "c6-000001", leaseId: lease.id }]);
    // The server stops in the middle of the cleanup.
    t.engine.stop();

    const r = restart(t, { timesyncDir: timesyncDir(true) });
    await flush();
    expect(t.cleanup.started).toEqual([
      { boardId: "c6-000001", leaseId: lease.id },
      { boardId: "c6-000001", leaseId: null },
    ]);
    t.cleanup.finish("c6-000001");
    await flush();
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "free", needsCleanup: false });
    expect(r.engine.getLease(lease.id)?.ended?.reason).toBe("released");
  });
});

describe("leases whose board is missing", () => {
  it("ends with server_restart only the lease whose board the first scan did not find", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const gone = leaseOf(t.engine.requestLease(AGENT, { selector: { boardId: "c6-000001" } }));
    const kept = leaseOf(t.engine.requestLease(OTHER, { selector: { boardId: "c6-000002" } }));
    t.engine.stop();

    const r = restart(t, { timesyncDir: timesyncDir(true), present: (id) => id === "c6-000002" });
    expect(r.recovery.checkBoards()).toEqual([gone.id]);
    expect(r.engine.getLease(gone.id)?.ended).toMatchObject({
      reason: "server_restart",
      detail: BOARD_MISSING_DETAIL,
      boardId: "c6-000001",
    });
    expect(r.engine.getLease(kept.id)).toMatchObject({ state: "active", ended: null });
    // The missing board is not cleaned now, but when it comes back.
    expect(t.boardRow("c6-000001")).toMatchObject({ status: "offline", needsCleanup: true });
    expect(t.boardRow("c6-000002").status).toBe("leased");
    await flush();
    expect(t.cleanup.started).toEqual([]);
    expect(r.events.filter((e) => e.type === "lease.ended")).toEqual([
      expect.objectContaining({ level: "warning", data: expect.objectContaining({ leaseId: gone.id }) }),
    ]);
    expect(r.logger.lines).toContainEqual({
      level: "warn",
      message: `lease ${gone.id} ends: board c6-000001 was not found after the restart`,
    });
    r.engine.setBoardStatus("c6-000001", "free");
    await flush();
    expect(t.cleanup.started).toEqual([{ boardId: "c6-000001", leaseId: null }]);
    expectValidEvents(r.events);
  });

  it("ends a lease of several boards once, and cleans the boards that are present", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { items: [C6.selector, C6.selector] }));
    t.engine.stop();

    const r = restart(t, { timesyncDir: timesyncDir(true), present: (id) => id === "c6-000002" });
    expect(r.recovery.checkBoards()).toEqual([lease.id]);
    expect(r.events.filter((e) => e.type === "lease.ended")).toHaveLength(1);
    await flush();
    expect(t.boardRow("c6-000001").status).toBe("offline");
    expect(t.boardRow("c6-000002").status).toBe("cleaning");
    expect(t.cleanup.started).toEqual([{ boardId: "c6-000002", leaseId: lease.id }]);
  });
  it.each([
    ["a hold", "hold"],
    ["a simulated board", "sim"],
    ["a board whose slot the lease switched off", "power"],
  ] as const)("does not look for %s", async (_name, kind) => {
    const t = await setup();
    const boardId = kind === "sim" ? "sim-000001" : "c6-000001";
    t.addBoard({ id: boardId, ...(kind === "sim" ? { family: "sim" } : {}) });
    const lease = leaseOf(t.engine.requestLease(OWNER, { selector: { boardId } }));
    if (kind === "hold") {
      t.repo.db
        .update(leaseTable)
        .set({ mode: "hold", idleTimeout: null, idleExpiresAt: null, hardExpiresAt: null })
        .where(eq(leaseTable.id, lease.id))
        .run();
    }
    if (kind === "power") {
      t.repo.db.update(leaseItem).set({ powerSlotId: "1-2:1" }).where(eq(leaseItem.leaseId, lease.id)).run();
    }
    t.engine.stop();

    const r = restart(t, { timesyncDir: timesyncDir(true), present: () => false });
    expect(r.recovery.checkBoards()).toEqual([]);
    expect(r.engine.getLease(lease.id)).toMatchObject({ state: "active", ended: null });
    expect(t.boardRow(boardId).status).toBe("leased");
  });

  it("grants the queue only after the first scan, so a board stored free but gone is not granted", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const held = [leaseOf(t.engine.requestLease(OWNER, C6)), leaseOf(t.engine.requestLease(OWNER, C6))];
    const waiting = ticketOf(t.engine.requestLease(OWNER, C6));
    t.engine.stop();
    // The state a server can stop in: both boards back in the pool and a ticket not granted yet.
    for (const { id } of held) {
      t.repo.db
        .update(leaseTable)
        .set({ endedAt: t.clock.now(), endReason: "released" })
        .where(eq(leaseTable.id, id))
        .run();
    }
    t.repo.db.update(board).set({ status: "free", needsCleanup: false }).run();

    const r = restart(t, { timesyncDir: timesyncDir(true) });
    expect(r.engine.getTicket(OWNER, waiting.id).state).toBe("waiting");
    // What registry.reconcile() does with a board the scan did not find.
    r.engine.setBoardStatus("c6-000001", "offline");
    expect(r.engine.getTicket(OWNER, waiting.id).state).toBe("waiting");
    expect(r.recovery.checkBoards()).toEqual([]);
    const ticket = r.engine.getTicket(OWNER, waiting.id);
    expect(ticket.state).toBe("granted");
    expect(r.engine.getLease(ticket.leaseId as string)?.items.map((item) => item.boardId)).toEqual(["c6-000002"]);
  });
});

describe("absolute deadlines and the clock", () => {
  it("names the wait of CLOCK_SYNC_MAX_WAIT_MS in its message", () => {
    expect(CLOCK_UNSYNCHRONIZED_MESSAGE).toContain(`within ${CLOCK_SYNC_MAX_WAIT_MS / MINUTE} minutes`);
    expect(CLOCK_UNSYNCHRONIZED_NO_WAIT_MESSAGE).toContain(`within ${CLOCK_SYNC_MAX_WAIT_MS / MINUTE} minutes`);
  });

  it.each([
    ["before", 0],
    ["after", CLOCK_SYNC_MAX_WAIT_MS],
  ])(
    "writes the deadlines again when the clock synchronizes %s the wait ends, so a lease granted while it lagged keeps its time",
    async (_when, waitMs) => {
      const t = await setup({ start: false });
      t.addBoard({ id: "c6-000001" });
      const dir = timesyncDir(false);
      const first = new RestartRecovery({
        engine: t.engine,
        timesyncDir: dir,
        present: () => true,
        logger: new MemoryLogger(),
      });
      first.start();
      first.checkBoards();
      t.clock.advance(waitMs);
      const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
      const lagged = new Date(lease.hardExpiresAt as string).getTime();
      // NTP steps the clock 3 hours forward.
      t.clock.setWall(new Date(t.clock.now().getTime() + 3 * HOUR));
      synchronize(dir);
      t.clock.advance(CLOCK_SYNC_POLL_MS);
      const synced = new Date(lagged + 3 * HOUR).toISOString();
      expect(t.engine.getLease(lease.id)?.hardExpiresAt).toBe(synced);
      first.stop();
      t.clock.advance(10 * MINUTE);

      // The container restarts with the clock synchronized.
      const r = restart(t, { timesyncDir: dir });
      t.clock.advance(MINUTE);
      expect(r.engine.getLease(lease.id)).toMatchObject({ state: "active", hardExpiresAt: synced });
      expect(t.errors).toEqual([]);
    },
  );
  it("ends a lease past maxDuration after a long outage only once the clock is synchronized", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const start = t.clock.now().getTime();
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    t.engine.stop();
    // A power loss: the RPi boots with the time fake-hwclock saved, 10 minutes after the grant, while the real
    // time is 3 hours after it, past the 2 h maxDuration.
    t.clock.reboot();
    t.clock.setWall(new Date(start + 10 * MINUTE));
    const dir = timesyncDir(false);

    const r = restart(t, { timesyncDir: dir });
    expect(r.recovery.clockTrust).toBeUndefined();
    expect(r.logger.lines).toContainEqual({
      level: "info",
      message: `clock: waiting for ${join(dir, "synchronized")} before enforcing lease deadlines from before the restart`,
    });
    t.clock.advance(5 * MINUTE);
    expect(r.engine.getLease(lease.id)).toMatchObject({ state: "active", hardExpiresAt: lease.hardExpiresAt });

    // NTP steps the clock forward and timesyncd creates the file.
    t.clock.setWall(new Date(start + 3 * HOUR));
    synchronize(dir);
    t.clock.advance(CLOCK_SYNC_POLL_MS);
    expect(r.recovery.clockTrust).toBe("synchronized");
    expect(r.engine.getLease(lease.id)?.ended?.reason).toBe("expired_max");
    expect(r.events.filter((e) => e.type === "server.clock_unsynchronized")).toEqual([]);
  });

  it("does not enforce deadlines before the first time sync, and enforces them on time from then on", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    const hardExpiresAt = new Date(lease.hardExpiresAt as string).getTime();
    t.engine.stop();
    // The RPi boots again 1 h 50 min after the grant, and the server starts before the first time sync.
    t.clock.advance(110 * MINUTE);
    t.clock.reboot();
    const dir = timesyncDir(false);

    const r = restart(t, { timesyncDir: dir });
    // The agent is still there: its renewal moves the idle deadline past the wait.
    r.engine.renewLease(AGENT, lease.id);
    t.clock.advance(12 * MINUTE);
    // Past hard_expires_at by the clock, which is not trusted yet.
    expect(t.clock.now().getTime()).toBeGreaterThan(hardExpiresAt);
    expect(r.engine.getLease(lease.id)?.state).toBe("active");
    synchronize(dir);
    t.clock.advance(CLOCK_SYNC_POLL_MS);
    expect(r.engine.getLease(lease.id)?.ended).toMatchObject({ reason: "expired_max" });
  });

  it("ends a restored lease with time left when the time runs out after the clock synchronized", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    t.engine.stop();
    t.clock.advance(100 * MINUTE);
    t.clock.reboot();
    const dir = timesyncDir(false);

    const r = restart(t, { timesyncDir: dir });
    r.engine.renewLease(AGENT, lease.id);
    synchronize(dir);
    t.clock.advance(CLOCK_SYNC_POLL_MS);
    expect(r.recovery.clockTrust).toBe("synchronized");
    expect(r.engine.getLease(lease.id)).toMatchObject({ state: "active", hardExpiresAt: lease.hardExpiresAt });
    t.clock.advance(20 * MINUTE - CLOCK_SYNC_POLL_MS - 1);
    expect(r.engine.getLease(lease.id)?.state).toBe("active");
    t.clock.advance(1);
    expect(r.engine.getLease(lease.id)?.ended?.reason).toBe("expired_max");
  });

  it("trusts a clock that never synchronizes after 15 minutes with a notification, while new leases keep maxDuration on time", async () => {
    const t = await setup();
    t.repo.setSetting(LEASE_SETTINGS.maxDuration.key, 600, t.clock.now());
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const restored = leaseOf(t.engine.requestLease(AGENT, { selector: { boardId: "c6-000001" }, idleTimeout: 1800 }));
    t.engine.stop();
    // A reboot 12 minutes later: the restored lease is 2 minutes past its 10 minute maxDuration by the clock.
    t.clock.advance(12 * MINUTE);
    t.clock.reboot();

    const r = restart(t, { timesyncDir: timesyncDir(false) });
    const fresh = leaseOf(r.engine.requestLease(OTHER, { selector: { boardId: "c6-000002" }, idleTimeout: 1800 }));
    t.clock.advance(10 * MINUTE);
    expect(r.engine.getLease(fresh.id)?.ended?.reason).toBe("expired_max");
    expect(r.engine.getLease(restored.id)?.state).toBe("active");
    t.clock.advance(CLOCK_SYNC_MAX_WAIT_MS - 10 * MINUTE - 1);
    expect(r.engine.getLease(restored.id)?.state).toBe("active");
    t.clock.advance(1);
    expect(r.recovery.clockTrust).toBe("timeout");
    expect(r.engine.getLease(restored.id)?.ended?.reason).toBe("expired_max");

    const notices = r.events.filter((e) => e.type === "server.clock_unsynchronized");
    expect(notices).toEqual([
      expect.objectContaining({
        level: "warning",
        data: { waitedSeconds: CLOCK_SYNC_MAX_WAIT_MS / SECOND, message: CLOCK_UNSYNCHRONIZED_MESSAGE },
      }),
    ]);
    const row = t.repo.db.select().from(eventTable).where(eq(eventTable.type, "server.clock_unsynchronized")).get();
    expect(row?.notification).toBe(true);
    expect(r.logger.lines).toContainEqual({ level: "warn", message: CLOCK_UNSYNCHRONIZED_MESSAGE });
    expectValidEvents(r.events);
  });

  it.each([
    ["13:15, past its end, so it ends at once", 3 * HOUR + 15 * MINUTE, 0],
    ["11:45, so it ends 15 minutes later", HOUR + 45 * MINUTE, 15 * MINUTE],
  ])(
    "arms a lease stored before a power loss with a synchronized clock again from 12:00 when the clock synchronizes after the wait, at %s",
    async (_when, realMs, leftMs) => {
      const t = await setup({ start: false });
      t.addBoard({ id: "c6-000001" });
      const dir = timesyncDir(true);
      const first = new RestartRecovery({
        engine: t.engine,
        timesyncDir: dir,
        present: () => true,
        logger: new MemoryLogger(),
      });
      first.start();
      first.checkBoards();
      const start = t.clock.now().getTime();
      // Granted at 10:00 by a synchronized clock with the default 2 h, to 12:00.
      const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
      const stored = () => t.repo.db.select().from(leaseTable).where(eq(leaseTable.id, lease.id)).get();
      expect(stored()?.hardExpiresSynced).toBe(true);
      first.stop();
      t.engine.stop();
      // A power loss: the RPi boots at 10:10 by fake-hwclock, and NTP has no internet for 15 minutes.
      t.clock.reboot();
      t.clock.setWall(new Date(start + 10 * MINUTE));
      const lagging = timesyncDir(false);

      const r = restart(t, { timesyncDir: lagging });
      r.recovery.checkBoards();
      t.clock.advance(CLOCK_SYNC_MAX_WAIT_MS);
      expect(r.recovery.clockTrust).toBe("timeout");
      // Trusted at 10:25 as it is: armed with 95 minutes left, later than the real time by the coming step.
      r.engine.renewLease(AGENT, lease.id);
      expect(r.engine.getLease(lease.id)?.hardExpiresAt).toBe(lease.hardExpiresAt);

      // NTP steps the clock to the real time and timesyncd creates the file: the lease ends at 12:00 by it.
      t.clock.setWall(new Date(start + realMs - CLOCK_SYNC_POLL_MS));
      synchronize(lagging);
      t.clock.advance(CLOCK_SYNC_POLL_MS);
      expect(stored()?.hardExpiresAt?.toISOString()).toBe(lease.hardExpiresAt);
      expect(r.logger.lines).toContainEqual({
        level: "info",
        message: "clock: synchronized after the wait; 1 restored leases armed again from their stored deadline",
      });
      if (leftMs > 0) {
        expect(r.engine.getLease(lease.id)).toMatchObject({ state: "active", hardExpiresAt: lease.hardExpiresAt });
        expect(stored()).toMatchObject({ hardExpiresSynced: true, hardExpiresBootId: t.clock.bootId() });
        r.engine.renewLease(AGENT, lease.id);
        t.clock.advance(leftMs - 1);
        expect(r.engine.getLease(lease.id)?.state).toBe("active");
        t.clock.advance(1);
      }
      expect(r.engine.getLease(lease.id)?.ended?.reason).toBe("expired_max");
      expect(r.events.filter((e) => e.type === "lease.ended")).toHaveLength(1);
      expect(t.errors).toEqual([]);
    },
  );

  it("keeps a lease another boot stored with the lagging clock armed from the lagging clock when it synchronizes after the wait, later by the step", async () => {
    const t = await setup({ start: false });
    t.addBoard({ id: "c6-000001" });
    const dir = timesyncDir(false);
    const first = new RestartRecovery({
      engine: t.engine,
      timesyncDir: dir,
      present: () => true,
      logger: new MemoryLogger(),
    });
    first.start();
    first.checkBoards();
    const start = t.clock.now().getTime();
    // Granted at 10:00 by a clock that never synchronized in this boot, to 12:00.
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    first.stop();
    t.engine.stop();
    // A power loss: the RPi boots at 10:10 by fake-hwclock, and NTP has no internet for 15 minutes.
    t.clock.reboot();
    t.clock.setWall(new Date(start + 10 * MINUTE));

    const r = restart(t, { timesyncDir: dir });
    r.recovery.checkBoards();
    t.clock.advance(CLOCK_SYNC_MAX_WAIT_MS);
    expect(r.recovery.clockTrust).toBe("timeout");
    // Trusted at 10:25 as it is: 95 minutes are left.
    r.engine.renewLease(AGENT, lease.id);

    // At 13:15 by the real time, NTP steps the clock and timesyncd creates the file. The stored 12:00 may be from
    // the same lagging clock, so the lease keeps its 95 minutes, to 14:50: later by the step, never earlier (plan
    // KTD3).
    t.clock.setWall(new Date(start + 3 * HOUR + 15 * MINUTE));
    synchronize(dir);
    t.clock.advance(CLOCK_SYNC_POLL_MS);
    const late = new Date(start + 4 * HOUR + 50 * MINUTE).toISOString();
    expect(r.engine.getLease(lease.id)).toMatchObject({ state: "active", hardExpiresAt: late });
    const stored = t.repo.db.select().from(leaseTable).where(eq(leaseTable.id, lease.id)).get();
    expect(stored?.hardExpiresAt?.toISOString()).toBe(late);
    expect(t.errors).toEqual([]);
  });

  it("keeps a lease restored from an earlier boot waiting for the clock after a container restart, and arms it from 12:00 when it synchronizes", async () => {
    const t = await setup({ start: false });
    t.addBoard({ id: "c6-000001" });
    const first = new RestartRecovery({
      engine: t.engine,
      timesyncDir: timesyncDir(true),
      present: () => true,
      logger: new MemoryLogger(),
    });
    first.start();
    first.checkBoards();
    const start = t.clock.now().getTime();
    // Granted at 10:00 by a synchronized clock, to 12:00.
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    first.stop();
    t.engine.stop();
    // A power loss: the RPi boots at 10:10 by fake-hwclock, without internet.
    t.clock.reboot();
    t.clock.setWall(new Date(start + 10 * MINUTE));
    const dir = timesyncDir(false);
    const second = restart(t, { timesyncDir: dir });
    second.recovery.checkBoards();
    t.clock.advance(CLOCK_SYNC_MAX_WAIT_MS);
    expect(second.recovery.clockTrust).toBe("timeout");
    second.recovery.stop();
    second.engine.stop();

    // The container restarts in the same boot, still without internet: the row is from the earlier boot.
    t.clock.advance(MINUTE);
    const r = restart(t, { timesyncDir: dir });
    r.recovery.checkBoards();
    r.engine.renewLease(AGENT, lease.id);
    expect(r.recovery.clockTrust).toBeUndefined();
    // At 11:50 by the real time, NTP steps the clock: 10 minutes are left to 12:00.
    t.clock.setWall(new Date(start + 110 * MINUTE - CLOCK_SYNC_POLL_MS));
    synchronize(dir);
    t.clock.advance(CLOCK_SYNC_POLL_MS);
    expect(r.recovery.clockTrust).toBe("synchronized");
    expect(r.engine.getLease(lease.id)).toMatchObject({ state: "active", hardExpiresAt: lease.hardExpiresAt });
    t.clock.advance(10 * MINUTE);
    expect(r.engine.getLease(lease.id)?.ended?.reason).toBe("expired_max");
    expect(t.errors).toEqual([]);
  });

  it("arms the deadline of a lease this boot stored at once after a container restart, without waiting for the clock", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    const stored = t.repo.db.select().from(leaseTable).where(eq(leaseTable.id, lease.id)).get();
    expect(stored).toMatchObject({
      hardExpiresBootId: t.clock.bootId(),
      hardExpiresMono: t.clock.kernelMonotonic() + 2 * HOUR,
      hardExpiresSynced: false,
    });
    t.engine.stop();
    // The container restarts 110 minutes later; the host's clock has not synchronized, and steps back meanwhile.
    t.clock.advance(110 * MINUTE);
    t.clock.setWall(new Date(t.clock.now().getTime() - HOUR));

    const r = restart(t, { timesyncDir: timesyncDir(false) });
    r.recovery.checkBoards();
    r.engine.renewLease(AGENT, lease.id);
    expect(r.recovery.clockTrust).toBeUndefined();
    t.clock.advance(10 * MINUTE - 1);
    expect(r.engine.getLease(lease.id)?.state).toBe("active");
    t.clock.advance(1);
    expect(r.engine.getLease(lease.id)?.ended?.reason).toBe("expired_max");
    expect(r.recovery.clockTrust).toBeUndefined();
    // Nothing waits for the clock, so the start does not say that something does.
    expect(r.logger.lines.filter((line) => line.message.startsWith("clock: waiting for"))).toEqual([]);
    expect(t.errors).toEqual([]);
  });

  it("notifies a clock that never synchronizes after a container restart without saying that restored deadlines lag", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    t.engine.stop();

    const r = restart(t, { timesyncDir: timesyncDir(false) });
    r.recovery.checkBoards();
    r.engine.renewLease(AGENT, lease.id);
    t.clock.advance(CLOCK_SYNC_MAX_WAIT_MS);
    expect(r.recovery.clockTrust).toBe("timeout");
    expect(r.events.filter((e) => e.type === "server.clock_unsynchronized")).toEqual([
      expect.objectContaining({
        data: { waitedSeconds: CLOCK_SYNC_MAX_WAIT_MS / SECOND, message: CLOCK_UNSYNCHRONIZED_NO_WAIT_MESSAGE },
      }),
    ]);
    expect(r.logger.lines).toContainEqual({ level: "warn", message: CLOCK_UNSYNCHRONIZED_NO_WAIT_MESSAGE });
    expect(r.engine.getLease(lease.id)?.state).toBe("active");
    expectValidEvents(r.events);
  });

  it("ends a lease this boot stored that ran out while the container was down at once, and grants its board only after the first scan", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    const waiting = ticketOf(t.engine.requestLease(OTHER, C6));
    t.engine.stop();
    // The container is down for 3 hours, past the 2 h maxDuration, and the clock has not synchronized.
    t.clock.advance(3 * HOUR);

    const r = restart(t, { timesyncDir: timesyncDir(false) });
    t.clock.advance(0);
    expect(r.engine.getLease(lease.id)?.ended?.reason).toBe("expired_max");
    expect(r.events.filter((e) => e.type === "lease.ended")).toHaveLength(1);
    expect(t.boardRow("c6-000001").status).toBe("cleaning");
    await flush();
    t.cleanup.finish("c6-000001");
    await flush();
    expect(t.boardRow("c6-000001").status).toBe("free");
    expect(r.engine.getTicket(OTHER, waiting.id).state).toBe("waiting");
    expect(r.recovery.checkBoards()).toEqual([]);
    expect(r.engine.getTicket(OTHER, waiting.id).state).toBe("granted");
    expect(r.recovery.clockTrust).toBeUndefined();
    expectValidEvents(r.events);
    expect(t.errors).toEqual([]);
  });

  it("keeps the time of a lease this boot stored with the lagging clock when it synchronizes after the wait", async () => {
    const t = await setup({ start: false });
    t.addBoard({ id: "c6-000001" });
    const dir = timesyncDir(false);
    // The RPi booted without internet: the clock lags 3 hours behind, and the lease is granted at 10:00 by it, to
    // 12:00, which is 15:00 by the real time.
    const first = new RestartRecovery({
      engine: t.engine,
      timesyncDir: dir,
      present: () => true,
      logger: new MemoryLogger(),
    });
    first.start();
    first.checkBoards();
    const start = t.clock.now().getTime();
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    t.clock.advance(20 * MINUTE);
    first.stop();

    // The container restarts 20 minutes later, still without internet.
    const r = restart(t, { timesyncDir: dir });
    r.recovery.checkBoards();
    r.engine.renewLease(AGENT, lease.id);
    t.clock.advance(CLOCK_SYNC_MAX_WAIT_MS);
    expect(r.recovery.clockTrust).toBe("timeout");
    t.clock.setWall(new Date(t.clock.now().getTime() + 3 * HOUR));
    synchronize(dir);
    t.clock.advance(CLOCK_SYNC_POLL_MS);
    const real = new Date(start + 2 * HOUR + 3 * HOUR).toISOString();
    expect(r.engine.getLease(lease.id)).toMatchObject({ state: "active", hardExpiresAt: real });
    expect(t.errors).toEqual([]);
  });

  it("warns once when the mounted timesync directory was removed on the host", async () => {
    const t = await setup({ start: false });
    const dir = timesyncDir(false);
    let removed = false;
    const logger = new MemoryLogger();
    const recovery = new RestartRecovery({
      engine: t.engine,
      timesyncDir: dir,
      present: () => true,
      logger,
      removed: () => removed,
    });
    recovery.start();
    t.clock.advance(5 * CLOCK_SYNC_POLL_MS);
    expect(logger.lines.filter((line) => line.level === "warn")).toEqual([]);
    // systemd-timesyncd restarts: the host gets a new directory, the mount keeps the removed one.
    removed = true;
    t.clock.advance(5 * CLOCK_SYNC_POLL_MS);
    expect(logger.lines.filter((line) => line.level === "warn")).toEqual([
      { level: "warn", message: timesyncRemovedMessage(dir) },
    ]);
    recovery.stop();
  });

  it("trusts the clock after the fallback wait when the timesync directory does not exist", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    const lease = leaseOf(t.engine.requestLease(AGENT, { ...C6, idleTimeout: 1800 }));
    t.engine.stop();
    t.clock.advance(119 * MINUTE);
    t.clock.reboot();

    const r = restart(t, { timesyncDir: join(tempDir("boardyard-timesync-"), "absent") });
    r.engine.renewLease(AGENT, lease.id);
    t.clock.advance(CLOCK_SYNC_FALLBACK_MS - 1);
    expect(r.engine.getLease(lease.id)?.state).toBe("active");
    t.clock.advance(1);
    expect(r.recovery.clockTrust).toBe("no_timesync");
    expect(r.engine.getLease(lease.id)?.ended?.reason).toBe("expired_max");
    expect(r.events.filter((e) => e.type === "server.clock_unsynchronized")).toEqual([]);
  });

  it("ends each lease a forward clock step expires once, earliest first, and grants the queue in order", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const start = t.clock.now().getTime();
    const earlier = leaseOf(t.engine.requestLease(AGENT, { selector: { boardId: "c6-000001" }, idleTimeout: 1800 }));
    t.clock.advance(10 * MINUTE);
    const later = leaseOf(t.engine.requestLease(OTHER, { selector: { boardId: "c6-000002" }, idleTimeout: 1800 }));
    const first = ticketOf(t.engine.requestLease(OWNER, C6));
    const second = ticketOf(t.engine.requestLease(OWNER, C6));
    t.engine.stop();
    t.clock.reboot();
    t.clock.setWall(new Date(start + 15 * MINUTE));
    const dir = timesyncDir(false);

    const r = restart(t, { timesyncDir: dir });
    r.recovery.checkBoards();
    t.clock.setWall(new Date(start + 4 * HOUR));
    synchronize(dir);
    t.clock.advance(CLOCK_SYNC_POLL_MS);
    const ended = r.events.filter((e) => e.type === "lease.ended");
    expect(ended.map((e) => [e.data.leaseId, e.data.end.reason])).toEqual([
      [earlier.id, "expired_max"],
      [later.id, "expired_max"],
    ]);
    await flush();
    t.cleanup.finish("c6-000001");
    await flush();
    t.cleanup.finish("c6-000002");
    await flush();
    const granted = r.events.filter((e) => e.type === "ticket.granted").map((e) => e.data.ticketId);
    expect(granted).toEqual([first.id, second.id]);
    expect(r.events.filter((e) => e.type === "lease.ended")).toHaveLength(2);
    expectValidEvents(r.events);
    expect(t.errors).toEqual([]);
  });
});

describe("a restart of the server", () => {
  const CP2102 = { usbPath: "1-2.1.2", vid: "10c4", pid: "ea60", tty: "ttyUSB0", serial: "0001" };
  const MAC = "24:0a:c4:00:00:07";
  const tty = "/dev/ttyUSB0";

  async function start(
    transports: FakeTransports,
    options: { dataDir?: string; plugged?: boolean; driver?: FakeDriver } = {},
  ) {
    const devices = FakeDeviceSource.uh720();
    if (options.plugged !== false) devices.plug(CP2102);
    const driver = options.driver ?? new FakeDriver().answer(CP2102.usbPath, { chip: "esp32", mac: MAC });
    const result = await startTestServer({
      ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
      devices,
      drivers: [driver],
      openTransport: transports.open,
      healthcheck: false,
    });
    await result.server.boards.settled();
    return { ...result, devices, driver };
  }

  async function leaseBoard(url: string) {
    const response = await fetch(`${url}/api/v1/leases`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ selector: { chip: "esp32" } }),
    });
    expect(response.status).toBe(201);
    const grant = LeaseRequestResultSchema.parse(await response.json());
    if (grant.kind !== "lease") throw new Error("expected a lease");
    const boardId = grant.lease.items[0]?.board.id;
    if (boardId === undefined) throw new Error("missing board");
    return { leaseId: grant.lease.id, boardId };
  }

  const getLease = async (url: string, leaseId: string) =>
    LeaseSchema.parse(await (await fetch(`${url}/api/v1/leases/${leaseId}`)).json());

  it("keeps the lease, matches the board without a probe, and reopens its port with both lines released", async () => {
    const before = new FakeTransports();
    const first = await start(before);
    const { leaseId, boardId } = await leaseBoard(first.server.url);
    await eventually(() => before.isOpen(tty));
    await first.server.close();

    const transports = new FakeTransports();
    const driver = new FakeDriver().answer(CP2102.usbPath, { chip: "esp32", mac: MAC });
    const { server } = await start(transports, { dataDir: first.dataDir, driver });
    await eventually(() => transports.isOpen(tty));
    expect(driver.callsOf("probe")).toEqual([]);
    // The lease set no lines, so the port releases the two the open asserted (the driver's openLines on a UART
    // bridge); both asserted and both released leave a DevKit's EN and GPIO0 high, so neither resets the board.
    await eventually(() => transports.calls.some((call) => call.path === tty && call.op === "lines"));
    expect(transports.calls.filter((call) => call.path === tty && call.op === "lines")).toEqual([
      { path: tty, op: "lines", lines: { dtr: false, rts: false } },
    ]);
    const lease = await getLease(server.url, leaseId);
    expect(lease).toMatchObject({ state: "active", ended: null });
    expect(new Date(lease.idleExpiresAt as string).getTime()).toBeGreaterThanOrEqual(
      Date.now() + RESTART_GRACE_MS - 5 * SECOND,
    );
    expect(server.repo.db.select().from(board).where(eq(board.id, boardId)).get()?.status).toBe("leased");
  });

  it("ends the lease with server_restart when its board is not plugged in after the restart", async () => {
    const first = await start(new FakeTransports());
    const { leaseId, boardId } = await leaseBoard(first.server.url);
    await first.server.close();

    const { server } = await start(new FakeTransports(), { dataDir: first.dataDir, plugged: false });
    expect(server.engine.getLease(leaseId)?.ended).toMatchObject({
      reason: "server_restart",
      detail: BOARD_MISSING_DETAIL,
      boardId,
    });
    // The agent's next call learns why.
    const answer = await (await fetch(`${server.url}/api/v1/leases/${leaseId}`)).json();
    expect(answer).toMatchObject({ error: { code: "lease_ended", reason: "server_restart" } });
    expect(server.repo.db.select().from(board).where(eq(board.id, boardId)).get()).toMatchObject({
      status: "offline",
      needsCleanup: true,
    });
  });

  it("reports a flash the restart cut off as interrupted, and keeps the lease", async () => {
    const first = await start(new FakeTransports());
    const { leaseId, boardId } = await leaseBoard(first.server.url);
    first.server.repo.db
      .insert(operation)
      .values({ id: "op-1", leaseId, boardId, kind: "flash", state: "running", startedAt: new Date() })
      .run();
    await first.server.close();

    const { server } = await start(new FakeTransports(), { dataDir: first.dataDir });
    const lease = await getLease(server.url, leaseId);
    expect(lease).toMatchObject({ state: "active", operation: null, ended: null });
    const events = EventListSchema.parse(await (await fetch(`${server.url}/api/v1/events?limit=1000`)).json());
    const finished = events.events.filter((e) => e.type === "lease.operation.finished");
    expect(finished).toEqual([
      expect.objectContaining({
        level: "warning",
        data: expect.objectContaining({
          leaseId,
          operationId: "op-1",
          ok: false,
          error: expect.objectContaining({ code: "interrupted", retryable: true }),
        }),
      }),
    ]);
    expect(server.repo.db.select().from(operation).where(eq(operation.id, "op-1")).get()).toMatchObject({
      state: "interrupted",
      errorCode: "interrupted",
    });
  });
});
