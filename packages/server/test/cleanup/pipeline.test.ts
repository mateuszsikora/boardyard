import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { countLeases, PSRAM_TAG, recordSelfTest, recordServerFlash } from "../../src/cleanup/flash-health.ts";
import { RATED_ERASE_CYCLES } from "../../src/cleanup/flash-ranges.ts";
import { HEARTBEAT_TIMEOUT_MS } from "../../src/cleanup/idle-console.ts";
import { deepTestPattern, efuseChanges, sameBoard } from "../../src/cleanup/pipeline.ts";
import { board, boardHealth, boardSettings, event, leaseItem } from "../../src/db/schema.ts";
import { FlashObserver } from "../../src/tunnel/ws-tunnel.ts";
import { AGENT, expectValidEvents, flush, OTHER } from "../leases/helpers.ts";
import { cleanupFarm, IDLE_PARTITIONS, idleImage, MB, partitionTable, pathOf } from "./helpers.ts";

const status = (farm: Awaited<ReturnType<typeof cleanupFarm>>, id: string) => {
  const row = farm.boardRow(id);
  return { status: row.status, detail: row.statusDetail, needsCleanup: row.needsCleanup };
};

const notifications = (farm: Awaited<ReturnType<typeof cleanupFarm>>) =>
  farm.repo.db
    .select()
    .from(event)
    .where(eq(event.notification, true))
    .all()
    .map((row) => ({ type: row.type, data: row.data }));

/** A SLIP frame of an esptool command, as the tunnel carries it from the agent. */
const slip = (command: number, length: number) =>
  Buffer.from([0xc0, 0, command, length & 0xff, length >> 8, 0, 0, 0, 0, ...Array(length).fill(0), 0xc0]);

describe("the cleanup pipeline", () => {
  it("runs fingerprint, eFuse, erase, idle flash and heartbeat, then frees the board and grants the next ticket", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-a1b2c3" });
    // The board runs the idle firmware from its last cleanup; the agent leaves its table in place.
    farm.flash(id).set(idleImage());
    const leaseId = farm.lease(id);
    const queued = farm.engine.requestLease(OTHER, { selector: { boardId: id } });
    expect(queued.kind).toBe("ticket");
    await farm.release(leaseId);

    expect(farm.ops()).toEqual(["probe", "readEfuse", "readFlash", "eraseRegion", "eraseRegion", "flash"]);
    expect(farm.consoles.opens).toBe(1);
    // Granted to the waiting ticket straight from cleaning.
    expect(status(farm, id)).toEqual({ status: "leased", detail: null, needsCleanup: false });
    const statuses = farm.events.flatMap((e) => (e.type === "board.status" ? [e.data.status] : []));
    expect(statuses).toEqual(["leased", "cleaning", "free", "leased"]);
    expect(farm.events.some((e) => e.type === "ticket.granted")).toBe(true);
    expectValidEvents(farm.events);
    const health = farm.health(id);
    expect(health.cleanups).toBe(1);
    expect(health.lastVerifyOk).toBe(true);
    expect(health.lastSelfTestFlash).toBe("ok");
    // The flash holds the idle firmware now.
    expect(Buffer.from(farm.flash(id).subarray(0, 0x11000)).equals(Buffer.from(idleImage()))).toBe(true);
  });

  it("stores what the fingerprint probe read about the chip as the board's hardware", async () => {
    const farm = await cleanupFarm();
    const hardware = {
      description: "ESP32-C6FH4 (QFN32) (revision v0.2)",
      model: "ESP32-C6FH4",
      package: "QFN32",
      revision: "v0.2",
      features: ["Wi-Fi 6"],
      crystal: "40MHz",
      usbMode: "USB-Serial/JTAG",
      mac: null,
      eui64: null,
      flash: { manufacturer: "46", device: "4016", size: 8 * MB, type: null, voltage: null },
      esptool: "5.7.0",
    };
    const { id } = farm.addEsp({ id: "c6-0000aa", chipAnswer: { hardware, flashSize: 8 * MB } });
    farm.flash(id).set(idleImage());
    const before = farm.repo.db.select().from(board).where(eq(board.id, id)).get();
    expect(before?.hardware).toBeNull();
    await farm.release(farm.lease(id));

    const after = farm.repo.db.select().from(board).where(eq(board.id, id)).get();
    expect(after?.flashSize).toBe(8 * MB);
    expect(after?.hardware).toEqual({ ...hardware, probedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) });

    // A reset-only cleanup probes too, and so refreshes it.
    farm.repo.db.update(boardSettings).set({ cleanup: "reset" }).where(eq(boardSettings.boardId, id)).run();
    farm.driver.answer(pathOf(id), {
      chip: "esp32c6",
      mac: before?.fingerprintValue ?? "",
      flashSize: 8 * MB,
      hardware: { ...hardware, revision: "v0.3" },
    });
    await farm.release(farm.lease(id));
    expect(farm.ops().filter((op) => op === "probe")).toHaveLength(2);
    expect(farm.repo.db.select().from(board).where(eq(board.id, id)).get()?.hardware?.revision).toBe("v0.3");
  });

  it("erases exactly the bootloader, the table and the listed partitions of a 16 MB flash, and leaves the rest", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000001", flashSize: 16 * MB });
    const leaseId = farm.lease(id);
    // What the agent's firmware left: its own table covering 4 MB, NVS data, a filesystem, and data past it.
    const agentTable = [
      { label: "nvs", type: 1, subtype: 2, offset: 0x9000, size: 0x6000 },
      { label: "phy_init", type: 1, subtype: 1, offset: 0xf000, size: 0x1000 },
      { label: "factory", type: 0, subtype: 0, offset: 0x10000, size: 0x200000 },
      { label: "storage", type: 1, subtype: 0x82, offset: 0x210000, size: 0x1f0000 },
    ];
    const flash = farm.flash(id);
    flash.fill(0x11, 0x1000, 0x8000);
    flash.set(partitionTable(agentTable), 0x8000);
    flash.fill(0x22, 0x9000, 0xf000);
    flash.fill(0x33, 0x210000, 0x400000);
    flash.fill(0x44, 0x800000, 0x801000);
    await farm.release(leaseId);

    expect(farm.driver.callsOf("eraseRegion").map((call) => call.ranges)).toEqual([[{ offset: 0, size: 0x400000 }]]);
    expect(farm.driver.callsOf("erase")).toHaveLength(0);
    // NVS and the filesystem are gone; the idle image put its own NVS (erased) and table back.
    expect(flash.subarray(0x9000, 0xf000).every((byte) => byte === 0xff)).toBe(true);
    expect(flash.subarray(0x210000, 0x400000).every((byte) => byte === 0xff)).toBe(true);
    // The unused tail is left alone.
    expect(flash.subarray(0x800000, 0x801000).every((byte) => byte === 0x44)).toBe(true);
    expect(status(farm, id).status).toBe("free");
    expect(farm.health(id).eraseRegions).toEqual([
      { offset: 0, size: 0x11000, cycles: 2 },
      { offset: 0x11000, size: 0x400000 - 0x11000, cycles: 1 },
    ]);
  });

  it("also erases what a server-side flash wrote outside every partition", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000002" });
    const leaseId = farm.lease(id);
    farm.flash(id).set(partitionTable(IDLE_PARTITIONS), 0x8000);
    farm.flash(id).fill(0x55, 0x300000, 0x302000);
    farm.engine.scheduler.run("serverFlash", (ctx) =>
      recordServerFlash(ctx, leaseId, id, [{ offset: 0x300000, size: 0x1800 }], true),
    );
    await farm.release(leaseId);

    expect(farm.driver.callsOf("eraseRegion").flatMap((call) => call.ranges)).toEqual([
      { offset: 0, size: 0xf000 },
      { offset: 0x10000, size: 0x90000 },
      { offset: 0x300000, size: 0x2000 },
    ]);
    expect(
      farm
        .flash(id)
        .subarray(0x300000, 0x302000)
        .every((byte) => byte === 0xff),
    ).toBe(true);
  });

  it("falls back to erase-flash when the partition table is missing or corrupt", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000003" });
    const corrupt = partitionTable(IDLE_PARTITIONS);
    corrupt[40] = 0x77;
    farm.flash(id).set(corrupt, 0x8000);
    await farm.release(farm.lease(id));
    expect(farm.driver.callsOf("erase")).toHaveLength(1);
    expect(farm.driver.callsOf("eraseRegion")).toHaveLength(0);
    expect(farm.logger.lines.some((line) => line.message.includes("MD5 does not match"))).toBe(true);
    expect(farm.health(id).eraseRegions).toEqual([
      { offset: 0, size: 0x11000, cycles: 2 },
      { offset: 0x11000, size: 4 * MB - 0x11000, cycles: 1 },
    ]);

    // An erased sector at 0x8000 (no table) is the same.
    farm.driver.calls.length = 0;
    farm.flash(id).fill(0xff);
    await farm.release(farm.lease(id));
    expect(farm.driver.callsOf("erase")).toHaveLength(1);
  });

  it("runs erase-flash after esptool flashed through the tunnel, and the partial erase after a server flash", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000004" });
    farm.flash(id).set(partitionTable(IDLE_PARTITIONS), 0x8000);

    // A 1200 baud touch put the board in download mode; esptool --before no-reset then sends SYNC and FLASH_BEGIN.
    // The flag comes from the bytes alone, whatever the reset was.
    const observer = new FlashObserver();
    const flashed = observer.receive(Buffer.concat([slip(0x08, 36), slip(0x02, 16)]));
    expect(flashed).toBe(true);
    const tunnelLease = farm.lease(id);
    farm.repo.db.update(leaseItem).set({ tunnelFlashed: flashed }).where(eq(leaseItem.leaseId, tunnelLease)).run();
    await farm.release(tunnelLease);
    expect(farm.driver.callsOf("erase")).toHaveLength(1);
    // A full erase does not read the table.
    expect(farm.driver.callsOf("readFlash")).toHaveLength(0);

    farm.driver.calls.length = 0;
    const serverLease = farm.lease(id);
    farm.engine.scheduler.run("serverFlash", (ctx) =>
      recordServerFlash(ctx, serverLease, id, [{ offset: 0x10000, size: 0x1000 }], true),
    );
    await farm.release(serverLease);
    expect(farm.driver.callsOf("erase")).toHaveLength(0);
    expect(farm.driver.callsOf("eraseRegion").length).toBeGreaterThan(0);
  });

  it("keeps the partial erase when the only esptool command through the tunnel was chip-id", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000005" });
    farm.flash(id).set(partitionTable(IDLE_PARTITIONS), 0x8000);
    // chip-id: SYNC, then READ_REG of the chip and MAC registers.
    const observer = new FlashObserver();
    const flashed = observer.receive(Buffer.concat([slip(0x08, 36), slip(0x0a, 4), slip(0x0a, 4)]));
    expect(flashed).toBe(false);
    await farm.release(farm.lease(id));
    expect(farm.driver.callsOf("erase")).toHaveLength(0);
    expect(farm.driver.callsOf("eraseRegion")).toHaveLength(2);
  });

  it("retries one verify failure and records it in the board's health", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000006", chipAnswer: { verifyFailures: 1 } });
    await farm.release(farm.lease(id));
    expect(farm.driver.callsOf("flash")).toHaveLength(2);
    expect(status(farm, id).status).toBe("free");
    const health = farm.health(id);
    expect(health.failures).toEqual({ verify: 1 });
    expect(health.lastVerifyOk).toBe(true);
    expect(health.flashWrites).toBe(2);
    expect(health.lastDeepTestAt).toBeNull();
    expect(farm.events.some((e) => e.type === "board.flash_health" && e.data.kind === "verify_failed")).toBe(true);
  });

  it("records a warning after a failed self-test whose deep test passes, and runs no second deep test that week", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000007" });
    farm.consoles.set(id, mac, { flash: "fail", sector: 7 });
    await farm.release(farm.lease(id));

    expect(status(farm, id).status).toBe("free");
    const health = farm.health(id);
    expect(health.lastDeepTestOk).toBe(true);
    expect(health.flashWarnings).toEqual([{ sector: 7, at: expect.any(Number) }]);
    expect(notifications(farm).map((n) => (n.data as { kind?: string }).kind)).toEqual(["self_test_warning"]);
    // The deep test erased the idle firmware: it is flashed again and its heartbeat read again.
    expect(farm.driver.callsOf("flash")).toHaveLength(3);
    expect(farm.consoles.opens).toBe(2);

    farm.driver.calls.length = 0;
    farm.clock.advance(24 * 60 * 60 * 1000);
    await farm.release(farm.lease(id));
    expect(status(farm, id).status).toBe("free");
    // One idle flash, no pattern write, and only the erase step's table read.
    expect(farm.driver.callsOf("flash")).toHaveLength(1);
    expect(farm.driver.callsOf("readFlash")).toHaveLength(1);
    // The first heartbeat, the one after the deep test (this fake fails every time), and this cleanup's.
    expect(farm.health(id).failures.self_test).toBe(3);
  });

  it("runs the deep test after two verify failures, and a mismatch makes the board error flash_worn", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000008", chipAnswer: { verifyFailures: 2, corruptReads: true } });
    await farm.release(farm.lease(id));

    expect(status(farm, id)).toEqual({ status: "error", detail: "flash_worn", needsCleanup: true });
    const health = farm.health(id);
    expect(health.lastDeepTestOk).toBe(false);
    expect(health.failures).toMatchObject({ verify: 2, deep_test: 1, flash_worn: 1 });
    expect(
      notifications(farm).map((n) => [
        n.type,
        (n.data as { kind?: string; status?: string }).kind ?? (n.data as { status?: string }).status,
      ]),
      // One incident, one notification: the board's error says flash_worn, which the flash test's already names.
    ).toEqual([["board.flash_health", "flash_worn"]]);
    const reason = farm.events.findLast((e) => e.type === "board.status");
    expect(reason?.type === "board.status" && reason.data.unavailableReason?.code).toBe("flash_worn");
    expect(() => farm.engine.requestLease(AGENT, { selector: { boardId: id } })).toThrow(
      /is in error; a request does not wait for a board in error/,
    );
  });

  it("stores one wear warning when the erase counters cross 80% of the rated cycles, and keeps the board", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000009" });
    farm.flash(id).set(partitionTable(IDLE_PARTITIONS), 0x8000);
    const near = (RATED_ERASE_CYCLES * 80) / 100;
    farm.repo.db
      .update(boardHealth)
      .set({ eraseRegions: [{ offset: 0, size: 0x1000, cycles: near }] })
      .where(eq(boardHealth.boardId, id))
      .run();
    await farm.release(farm.lease(id));
    await farm.release(farm.lease(id));
    expect(status(farm, id).status).toBe("free");
    const warnings = notifications(farm).filter((n) => (n.data as { kind?: string }).kind === "wear_warning");
    expect(warnings).toHaveLength(1);
    expect(farm.health(id).eraseRegions[0]).toEqual({ offset: 0, size: 0x1000, cycles: near + 4 });
  });

  it("counts a lease, its time, its flash writes and the cleanup in the odometer", async () => {
    const farm = await cleanupFarm();
    countLeases(farm.engine);
    const { id } = farm.addEsp({ id: "c6-00000a" });
    const leaseId = farm.lease(id);
    farm.clock.advance(90_000);
    farm.engine.scheduler.run("serverFlash", (ctx) =>
      recordServerFlash(ctx, leaseId, id, [{ offset: 0x10000, size: 0x4000 }], true),
    );
    await farm.release(leaseId);
    const health = farm.health(id);
    expect(health.leases).toBe(1);
    expect(health.leasedSeconds).toBe(90);
    // The server-side flash and the idle firmware.
    expect(health.flashWrites).toBe(2);
    expect(health.cleanups).toBe(1);
  });

  it("marks the board tainted when its eFuses changed (AE6), with a notification, and never grants it", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-00000b" });
    const leaseId = farm.lease(id);
    farm.driver.answer(`usb-${id}`, {
      chip: "esp32c6",
      mac,
      flashSize: 4 * MB,
      efuse: { mac, WR_DIS: "0x00000001", BLOCK_KEY0: "0x01" },
    });
    await farm.release(leaseId);

    expect(status(farm, id)).toEqual({
      status: "tainted",
      detail: "efuse_changed: BLOCK_KEY0, WR_DIS",
      needsCleanup: true,
    });
    expect(farm.ops()).toEqual(["probe", "readEfuse"]);
    expect(notifications(farm)).toContainEqual(expect.objectContaining({ type: "board.status" }));
    expect(farm.health(id).failures).toEqual({ tainted: 1 });
    expect(() => farm.engine.requestLease(AGENT, { selector: { boardId: id } })).toThrow(
      /is tainted; a request does not wait for a tainted board/,
    );
    expect(efuseChanges({ a: "1" }, { a: "1" })).toEqual([]);
  });

  it("treats a board whose fingerprint changed as replaced, so the new one is probed", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-00000c" });
    const leaseId = farm.lease(id);
    farm.driver.answer(`usb-${id}`, { chip: "esp32c6", mac: "7c:df:a1:ff:ff:ff" });
    await farm.release(leaseId);
    expect(farm.replaced).toEqual([id]);
    expect(status(farm, id).status).toBe("offline");
    // The eFuses of the new board are never diffed against the old board's baseline.
    expect(farm.ops()).toEqual(["probe"]);
    expect(farm.health(id).failures).toMatchObject({ replaced: 1 });
  });

  it("knows a simulated board, whose sim-mac the esp driver reports as mac, as the same board", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "s3-0000f7", family: "sim", chip: "esp32s3" });
    farm.repo.db.update(board).set({ fingerprintKind: "sim-mac" }).where(eq(board.id, id)).run();
    await farm.release(farm.lease(id));
    expect(farm.replaced).toEqual([]);
    expect(status(farm, id).status).toBe("free");
    expect(sameBoard({ fingerprintKind: "sim-mac", fingerprintValue: mac }, { kind: "mac", value: mac })).toBe(true);
    expect(sameBoard({ fingerprintKind: "mac", fingerprintValue: mac }, { kind: "sim-mac", value: mac })).toBe(false);
    expect(
      sameBoard({ fingerprintKind: "sim-mac", fingerprintValue: mac }, { kind: "mac", value: "02:00:00:00:00:09" }),
    ).toBe(false);
  });

  it("still diffs the eFuses in reset-only mode", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-00000d" });
    farm.repo.db.update(boardSettings).set({ cleanup: "reset" }).where(eq(boardSettings.boardId, id)).run();
    await farm.release(farm.lease(id));
    expect(farm.ops()).toEqual(["probe", "readEfuse", "reset"]);
    expect(status(farm, id).status).toBe("free");
    expect(farm.health(id).resets).toBe(1);

    farm.driver.calls.length = 0;
    const leaseId = farm.lease(id);
    farm.driver.answer(`usb-${id}`, { chip: "esp32c6", mac, efuse: { mac, WR_DIS: "0xffffffff" } });
    await farm.release(leaseId);
    expect(status(farm, id).status).toBe("tainted");
  });

  it("sets error when no heartbeat comes within 15 s", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-00000e" });
    farm.consoles.set(id, mac, { alive: false });
    const before = farm.clock.monotonic();
    await farm.release(farm.lease(id));
    expect(status(farm, id)).toEqual({ status: "error", detail: "no_heartbeat", needsCleanup: true });
    expect(farm.clock.monotonic() - before).toBeGreaterThanOrEqual(HEARTBEAT_TIMEOUT_MS);
    expect(farm.health(id).failures).toEqual({ no_heartbeat: 1 });
  });

  it("stores unreachable when the board does not enter download mode", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-00000f" });
    const leaseId = farm.lease(id);
    farm.driver.answer(`usb-${id}`, { chip: "esp32c6", mac, unreachable: true });
    await farm.release(leaseId);
    expect(status(farm, id)).toEqual({ status: "unreachable", detail: "download_mode", needsCleanup: true });
    const last = farm.events.findLast((e) => e.type === "board.status");
    expect(last?.type === "board.status" && last.data.unavailableReason?.message).toBe(
      "The board does not respond; hold BOOT and press reset on it.",
    );
    expect(notifications(farm)).toHaveLength(1);
  });

  it("tells the owner of an unreachable board on a UART bridge to release EN and GPIO0", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "esp32-00000f", chip: "esp32", recoverable: true });
    const leaseId = farm.lease(id);
    farm.driver.answer(`usb-${id}`, { chip: "esp32", mac, unreachable: true });
    await farm.release(leaseId);
    expect(status(farm, id)).toEqual({ status: "unreachable", detail: "download_mode", needsCleanup: true });
    const last = farm.events.findLast((e) => e.type === "board.status");
    expect(last?.type === "board.status" && last.data.unavailableReason).toEqual({
      code: "unreachable",
      message:
        "The board does not enter download mode; release EN and GPIO0 (or whatever holds them), then retry the " +
        "board. Only a board without auto-reset needs BOOT held while it resets.",
    });
    expect(notifications(farm)).toHaveLength(1);
  });

  it("fills the psram tag from the heartbeat and never removes it", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "s3-0000aa", chip: "esp32s3", tags: ["camera"] });
    farm.consoles.set(id, mac, { psramMb: 8 });
    await farm.release(farm.lease(id));
    const tags = () => farm.repo.db.select().from(boardSettings).where(eq(boardSettings.boardId, id)).get()?.tags ?? [];
    expect(tags()).toEqual(["camera", PSRAM_TAG]);
    expect(farm.health(id).lastSelfTestPsram).toBe("8MB");
    const sent = () => farm.events.filter((event) => event.type === "board.settings");
    expect(sent().map((event) => event.data)).toEqual([
      { boardId: id, tags: ["camera", PSRAM_TAG], note: null, efuseWritable: false, cleanup: "full" },
    ]);
    farm.consoles.set(id, mac, { psramMb: null });
    await farm.release(farm.lease(id));
    expect(tags()).toEqual(["camera", PSRAM_TAG]);
    expect(sent()).toHaveLength(1);
  });

  it("sends the board's own cleanup setting with the psram tag", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "s3-0000ab", chip: "esp32s3" });
    farm.repo.db.update(boardSettings).set({ cleanup: "reset" }).where(eq(boardSettings.boardId, id)).run();
    farm.engine.scheduler.run("selfTest", (ctx) =>
      recordSelfTest(ctx, id, {
        version: 1,
        chip: "esp32s3",
        mac,
        uptimeSeconds: 1,
        flash: "ok",
        flashSector: 0,
        psramMb: 8,
        identify: null,
      }),
    );
    const sent = farm.events.filter((event) => event.type === "board.settings");
    expect(sent.map((event) => event.data)).toEqual([
      { boardId: id, tags: [PSRAM_TAG], note: null, efuseWritable: false, cleanup: "reset" },
    ]);
    expectValidEvents(farm.events);
  });

  it("cleans a board left needs_cleanup by a restart from the start, with the last lease's flags", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000010" });
    const leaseId = farm.lease(id);
    farm.repo.db
      .update(leaseItem)
      .set({ tunnelFlashed: true })
      .where(and(eq(leaseItem.leaseId, leaseId), eq(leaseItem.boardId, id)))
      .run();
    await farm.release(leaseId);
    farm.driver.calls.length = 0;
    // As after a restart in the middle of the cleanup: needs_cleanup is set and the board comes back free.
    farm.repo.db.update(board).set({ needsCleanup: true }).where(eq(board.id, id)).run();
    farm.engine.setBoardStatus(id, "free");
    await farm.settle();
    expect(farm.driver.callsOf("erase")).toHaveLength(1);
    expect(status(farm, id).status).toBe("free");
  });

  it("writes a pattern that differs in every sector", () => {
    const a = deepTestPattern(0, 0x1000);
    const b = deepTestPattern(0x1000, 0x1000);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
    expect(new Set(a).size).toBeGreaterThan(200);
  });
});

describe("owner board actions", () => {
  it("retry on an error board probes it again and cleans it", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000011" });
    farm.consoles.set(id, mac, { alive: false });
    await farm.release(farm.lease(id));
    expect(status(farm, id).status).toBe("error");

    farm.consoles.set(id, mac, { alive: true });
    farm.driver.calls.length = 0;
    const done = farm.actions.retry(id);
    expect(status(farm, id).status).toBe("cleaning");
    await farm.settle();
    expect((await done).outcome).toEqual({ status: "free" });
    expect(farm.ops()[0]).toBe("probe");
    expect(status(farm, id)).toEqual({ status: "free", detail: null, needsCleanup: false });
  });

  it("refuses a busy or tainted board, and rebaseline takes the eFuses as they are", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000012" });
    const leaseId = farm.lease(id);
    expect(() => farm.actions.retry(id)).toThrow(/is leased: it is busy/);
    const changed = { mac, WR_DIS: "0x00000001" };
    farm.driver.answer(`usb-${id}`, { chip: "esp32c6", mac, efuse: changed });
    await farm.release(leaseId);
    expect(status(farm, id).status).toBe("tainted");
    expect(() => farm.actions.retry(id)).toThrow(/eFuses changed/);

    const done = farm.actions.rebaseline(id);
    await farm.settle();
    expect((await done).outcome).toEqual({ status: "free" });
    expect(farm.boardRow(id).efuseBaseline).toEqual(changed);
  });

  it("disable and enable move a free board out of the pool and back", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000013" });
    farm.actions.disable(id);
    expect(status(farm, id).status).toBe("disabled");
    expect(() => farm.engine.requestLease(AGENT, { selector: { boardId: id } })).toThrow(
      /is disabled; a request does not wait for a disabled board/,
    );
    farm.actions.enable(id);
    expect(status(farm, id).status).toBe("free");
    expect(farm.engine.requestLease(AGENT, { selector: { boardId: id } }).kind).toBe("lease");
  });

  it("clean runs the mode asked for, and flash-test runs the deep test and the idle firmware", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000014" });
    farm.flash(id).set(partitionTable(IDLE_PARTITIONS), 0x8000);
    const idle = farm.actions.clean(id, "idle");
    await farm.settle();
    expect((await idle).outcome).toEqual({ status: "free" });
    expect(farm.ops()).toEqual(["flash"]);

    farm.driver.calls.length = 0;
    const test = farm.actions.flashTest(id);
    await farm.settle();
    const result = await test;
    expect(result.deepTest).toEqual({ ok: true, bytes: 0xf000 + 0x90000 });
    expect(farm.ops()).toEqual(["readFlash", "flash", "readFlash", "readFlash", "eraseRegion", "eraseRegion", "flash"]);
    expect(status(farm, id).status).toBe("free");
    expect(farm.health(id).lastDeepTestOk).toBe(true);
  });

  it("tests again when a board back from flash_worn fails its self-test, whatever the weekly window", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-0000f1", chipAnswer: { verifyFailures: 2, corruptReads: true } });
    await farm.release(farm.lease(id));
    expect(status(farm, id).detail).toBe("flash_worn");

    // The verify passes now, but the self-test still fails: the last deep test failed, so it runs again.
    farm.driver.answer(`usb-${id}`, {
      chip: "esp32c6",
      mac,
      flashSize: 4 * MB,
      efuse: { mac, WR_DIS: "0x00000000" },
      corruptReads: true,
    });
    farm.consoles.set(id, mac, { flash: "fail" });
    farm.driver.calls.length = 0;
    const retried = farm.actions.retry(id);
    await farm.settle();
    expect((await retried).outcome).toEqual({ status: "error", detail: "flash_worn" });
    expect(farm.driver.callsOf("flash")).toHaveLength(2);
  });

  it("records nothing for a cleanup a shutdown cut short", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-0000f2" });
    farm.consoles.set(id, mac, { alive: false });
    farm.engine.releaseLease({ kind: "token", name: "laptop-claude" }, farm.lease(id));
    for (let i = 0; i < 3; i++) {
      await flush();
      farm.clock.advance(1000);
    }
    farm.pipeline.stop();
    farm.engine.stop();
    await farm.settle();
    const health = farm.health(id);
    expect(health.cleanups).toBe(0);
    expect(health.failures).toEqual({});
    expect(farm.boardRow(id).needsCleanup).toBe(true);
  });

  it("runs nothing for a cleanup the engine starts after the pipeline stopped, and leaves the board cleaning", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-0000f4" });
    farm.driver.calls.length = 0;
    // The engine still runs: only the pipeline has stopped, as at the start of a shutdown.
    farm.pipeline.stop();
    const result = await farm.drive(farm.pipeline.request(id, "full"));
    expect(farm.boardRow(id)).toMatchObject({ status: "cleaning", needsCleanup: true });
    expect(result.outcome).toEqual({ status: "aborted" });
    expect(farm.began).not.toContain(id);
    expect(farm.ops()).toEqual([]);
    expect(farm.health(id).cleanups).toBe(0);
    expect(farm.logger.lines.filter((line) => line.message.startsWith(`cleanup of ${id}`))).toEqual([]);
  });

  it("counts a write that ends inside a sector as the whole sector", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-0000f3" });
    const leaseId = farm.lease(id);
    farm.engine.scheduler.run("serverFlash", (ctx) =>
      recordServerFlash(ctx, leaseId, id, [{ offset: 0x300100, size: 0x1800 }], true),
    );
    expect(farm.health(id).eraseRegions).toEqual([{ offset: 0x300000, size: 0x2000, cycles: 1 }]);
  });
});

describe("owner requests and the board's absence", () => {
  it("keeps rebaseline for the cleanup that runs when an unplugged board comes back", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-0000f4" });
    const changed = { mac, WR_DIS: "0x00000001" };
    const leaseId = farm.lease(id);
    farm.driver.answer(`usb-${id}`, { chip: "esp32c6", mac, flashSize: 4 * MB, efuse: changed });
    await farm.release(leaseId);
    expect(status(farm, id).status).toBe("tainted");

    // The board is unplugged while the rebaseline's cleanup waits for the heartbeat.
    farm.consoles.set(id, mac, { alive: false });
    const done = farm.actions.rebaseline(id);
    for (let i = 0; i < 3; i++) {
      await flush();
      farm.clock.advance(1000);
    }
    farm.engine.setBoardStatus(id, "offline");
    await farm.settle();
    expect((await done).interrupted).toBe(true);
    expect(status(farm, id).status).toBe("offline");
    // Asked again while it is away: the answer says it is not there, and that the cleanup waits for it.
    expect(() => farm.actions.retry(id)).toThrow(
      expect.objectContaining({
        message: `Board ${id} is offline: it is not present.`,
        hint: "Plug the board in (or power its slot on) first. The cleanup asked for before it went runs when it comes back.",
      }),
    );

    // Back: the cleanup that starts now takes the eFuses as they are, instead of tainting the board again.
    farm.consoles.set(id, mac, { alive: true });
    farm.repo.db
      .update(board)
      .set({ efuseBaseline: { mac, WR_DIS: "0x00000000" } })
      .where(eq(board.id, id))
      .run();
    farm.engine.setBoardStatus(id, "free");
    await farm.settle();
    expect(status(farm, id).status).toBe("free");
    expect(farm.boardRow(id).efuseBaseline).toEqual(changed);
  });

  it("refuses flash-test on a board that is not an ESP board", async () => {
    const farm = await cleanupFarm();
    const id = farm.addBoard({ id: "ser-0000f5", family: "generic-serial", chip: null, status: "unidentified" });
    expect(() => farm.actions.flashTest(id)).toThrow(/the flash test needs an ESP board/);
  });

  it("disable holds for a board without a settings row, such as a simulated one", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-0000f6" });
    farm.repo.db.delete(boardSettings).where(eq(boardSettings.boardId, id)).run();
    farm.actions.disable(id);
    expect(farm.repo.db.select().from(boardSettings).where(eq(boardSettings.boardId, id)).get()?.excluded).toBe(true);
    expect(status(farm, id).status).toBe("disabled");
  });
});
