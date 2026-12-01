// A cleanup a restart left, through startServer: `CleanupBoards.begin` waits for the board's interface while a probe
// in the queue may still link it (a CH340 without a USB serial number), past CLEANUP_PRESENCE_WAIT_MS, and a
// shutdown in the middle of that wait ends. A cleanup a shutdown aborted changes nothing, even when its outcome
// arrives while the engine still runs, and runs again after the next start.

import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { board, boardSettings } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { CLEANUP_PRESENCE_WAIT_MS } from "../../src/main.ts";
import { tempDir } from "../db/helpers.ts";
import { eventually, startTestServer } from "../helpers.ts";
import { flush } from "../leases/helpers.ts";

const MAC = "24:0a:c4:00:00:03";
const CH340 = { usbPath: "1-2.1.2", vid: "1a86", pid: "7523", tty: "ttyUSB1" };
/** Another unknown device, scanned and probed first: the board's probe waits in the queue behind it. */
const BLOCKER = { usbPath: "1-2.1.1", vid: "1a86", pid: "7523", tty: "ttyUSB0" };

/**
 * A CH340 DevKit left `needs_cleanup` (reset only) by a server that stopped, and the server started again with
 * both probes held; then the clock moves on 25 s with the blocker's probe running (each probe stays within its own
 * 30 s deadline) and 10 s with the board's, so the cleanup has waited past CLEANUP_PRESENCE_WAIT_MS.
 */
async function restarted() {
  const dataDir = tempDir("boardyard-restart-");
  const before = FakeDeviceSource.uh720();
  before.plug(CH340);
  const first = await startTestServer({
    dataDir,
    devices: before,
    drivers: [new FakeDriver().answer(CH340.usbPath, { chip: "esp32", mac: MAC })],
    healthcheck: false,
  });
  await first.server.boards.settled();
  const row = first.server.repo.db.select().from(board).get();
  if (row === undefined) throw new Error("no board");
  expect(row.status).toBe("free");
  first.server.repo.db.update(boardSettings).set({ cleanup: "reset" }).where(eq(boardSettings.boardId, row.id)).run();
  first.server.repo.db.update(board).set({ needsCleanup: true }).where(eq(board.id, row.id)).run();
  await first.server.close();

  const clock = new FakeClock();
  const devices = FakeDeviceSource.uh720();
  devices.plug(BLOCKER);
  devices.plug(CH340);
  const fake = new FakeDriver().answer(BLOCKER.usbPath, { hold: true }).answer(CH340.usbPath, { hold: true });
  const { server, logger } = await startTestServer({
    dataDir,
    devices,
    drivers: [fake],
    clock,
    healthcheck: false,
    pipeline: true,
  });
  const status = () => server.repo.db.select().from(board).where(eq(board.id, row.id)).get()?.status;
  /** Moves the clock on in the 250 ms steps the wait polls in. */
  const advance = async (ms: number) => {
    for (let at = 0; at < ms; at += 250) {
      clock.advance(250);
      await flush();
    }
  };
  await eventually(() => fake.held.includes(BLOCKER.usbPath));
  expect(status()).toBe("cleaning");
  await advance(25_000);
  fake.release(BLOCKER.usbPath, { fail: "not an ESP chip" });
  await eventually(() => fake.held.includes(CH340.usbPath));
  await advance(10_000);
  expect(25_000 + 10_000).toBeGreaterThan(CLEANUP_PRESENCE_WAIT_MS);
  return { id: row.id, dataDir, server, logger, fake, clock, status, advance };
}

describe("a cleanup a restart left", () => {
  it("waits for the probe of a CH340 board past the presence wait, then cleans it", async () => {
    const r = await restarted();
    expect(r.status()).toBe("cleaning");
    expect(r.server.boards.awaitsProbe(r.id)).toBe(true);

    // The cleanup's own fingerprint step probes again, and is answered at once.
    r.fake.answer(CH340.usbPath, { chip: "esp32", mac: MAC });
    r.fake.release(CH340.usbPath, { chip: "esp32", mac: MAC });
    await eventually(async () => {
      await r.advance(250);
      return r.status() === "free";
    });
    // The blocker's and the board's probes in the queue, then the cleanup's fingerprint step.
    expect(r.fake.callsOf("probe")).toHaveLength(3);
    expect(r.fake.callsOf("reset")).toHaveLength(1);
    const messages = r.logger.lines.map((line) => line.message);
    expect(messages.some((message) => message.startsWith(`cleanup of ${r.id}`) && message.includes("failed"))).toBe(
      false,
    );
    expect(messages).toContain(`cleanup of ${r.id} (reset): done`);
  });

  it("lets the server close while the cleanup waits for the probe, and cleans the board after the next start", async () => {
    const r = await restarted();
    expect(r.server.boards.awaitsProbe(r.id)).toBe(true);
    // The shutdown waits in `boards.settled()`, after it stopped the registry (which ends the wait in `begin`) and
    // before it stops the engine.
    let openSettled = () => {};
    const settledHeld = new Promise<void>((resolve) => {
      openSettled = resolve;
    });
    let closed = false;
    const settled = r.server.boards.settled.bind(r.server.boards);
    let waiting = false;
    r.server.boards.settled = async () => {
      waiting = true;
      await settledHeld;
      await settled();
    };
    const closing = r.server.close().then(() => {
      closed = true;
    });
    await eventually(() => waiting);
    // The wait polls on the fake clock: once it has seen the registry stopped, the cleanup ends while the engine
    // still runs, and changes nothing.
    try {
      await r.advance(500);
      const row = r.server.repo.db.select().from(board).where(eq(board.id, r.id)).get();
      expect(row).toMatchObject({ status: "cleaning", needsCleanup: true });
    } finally {
      // Also when the assertion fails: `afterEach` closes the server, and the shutdown must not wait on the hold.
      openSettled();
      await eventually(async () => {
        await r.advance(250);
        return closed;
      });
    }
    await closing;
    const messages = r.logger.lines.map((line) => line.message);
    expect(messages.some((message) => message.includes("fingerprint failed"))).toBe(false);
    expect(messages.some((message) => message.startsWith(`cleanup of ${r.id}`))).toBe(false);

    const devices = FakeDeviceSource.uh720();
    devices.plug(CH340);
    const again = await startTestServer({
      dataDir: r.dataDir,
      devices,
      drivers: [new FakeDriver().answer(CH340.usbPath, { chip: "esp32", mac: MAC })],
      healthcheck: false,
      pipeline: true,
    });
    await eventually(
      () => again.server.repo.db.select().from(board).where(eq(board.id, r.id)).get()?.status === "free",
    );
    expect(again.logger.lines.map((line) => line.message)).toContain(`cleanup of ${r.id} (reset): done`);
    await again.server.close();
  });
});

describe("a cleanup a shutdown aborted", () => {
  it("leaves the board cleaning with needs_cleanup while the engine still runs, and runs again after the start", async () => {
    const dataDir = tempDir("boardyard-abort-");
    const devices = FakeDeviceSource.uh720();
    devices.plug(CH340);
    const fake = new FakeDriver().answer(CH340.usbPath, { chip: "esp32", mac: MAC });
    const first = await startTestServer({ dataDir, devices, drivers: [fake], healthcheck: false, pipeline: true });
    await first.server.boards.settled();
    const row = first.server.repo.db.select().from(board).get();
    if (row === undefined) throw new Error("no board");
    const read = (server: typeof first.server) => server.repo.db.select().from(board).where(eq(board.id, row.id)).get();
    first.server.repo.db.update(boardSettings).set({ cleanup: "reset" }).where(eq(boardSettings.boardId, row.id)).run();

    // The cleanup's reset is held, and so is the device source's stop: the shutdown waits there after it stopped
    // the pipeline and before it stops the engine.
    fake.holdNext("reset");
    const result = first.server.cleanup.request(row.id, "reset");
    await eventually(() => fake.callsOf("reset").length === 1);
    let openStop = () => {};
    const stopHeld = new Promise<void>((resolve) => {
      openStop = resolve;
    });
    const stopDevices = devices.stop.bind(devices);
    devices.stop = async () => {
      await stopHeld;
      await stopDevices();
    };

    const closing = first.server.close();
    // The aborted reset settles, and the cleanup ends, while the engine still runs.
    try {
      const ended = await result;
      await flush();
      expect(read(first.server)).toMatchObject({ status: "cleaning", needsCleanup: true });
      expect(ended.outcome).toEqual({ status: "aborted" });
    } finally {
      // Also when an assertion fails: `afterEach` closes the server, and the shutdown must not wait on the hold.
      openStop();
    }
    await closing;
    const failed = first.logger.lines.some(
      (line) => line.message.startsWith(`cleanup of ${row.id}`) && line.message.includes("failed"),
    );
    expect(failed).toBe(false);

    const again = FakeDeviceSource.uh720();
    again.plug(CH340);
    const second = await startTestServer({
      dataDir,
      devices: again,
      drivers: [new FakeDriver().answer(CH340.usbPath, { chip: "esp32", mac: MAC })],
      healthcheck: false,
      pipeline: true,
    });
    await eventually(() => read(second.server)?.status === "free");
    expect(read(second.server)?.needsCleanup).toBe(false);
    expect(second.logger.lines.map((line) => line.message)).toContain(`cleanup of ${row.id} (reset): done`);
    await second.server.close();
  });
});
