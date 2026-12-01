// A cleanup a restart left, through startServer: `CleanupBoards.begin` waits for the board's interface while a probe
// in the queue may still link it (a CH340 without a USB serial number), past CLEANUP_PRESENCE_WAIT_MS, and a
// shutdown in the middle of that wait ends.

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
  return { id: row.id, server, logger, fake, clock, status, advance };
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

  it("lets the server close while the cleanup waits for the probe", async () => {
    const r = await restarted();
    expect(r.server.boards.awaitsProbe(r.id)).toBe(true);
    let closed = false;
    const closing = r.server.close().then(() => {
      closed = true;
    });
    // The wait polls on the fake clock: move it on until the shutdown has finished.
    await eventually(async () => {
      await r.advance(250);
      return closed;
    });
    await closing;
    const messages = r.logger.lines.map((line) => line.message);
    expect(messages.some((message) => message.includes("fingerprint failed"))).toBe(false);
  });
});
