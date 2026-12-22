import { type Board, type BoardStatus, ErrorBodySchema, type FarmEvent, SlotListSchema } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { boardIdFor, REENUMERATION_GRACE_MS } from "../../src/boards/identity.ts";
import { BoardRegistry, PROBE_TIMEOUT_MS, REFRESH_TIMEOUT_MS } from "../../src/boards/registry.ts";
import { updateBoardSettings } from "../../src/boards/settings.ts";
import {
  board,
  boardInterface,
  boardSettings,
  event,
  lease as leaseTable,
  slot as slotTable,
} from "../../src/db/schema.ts";
import { FakeDeviceSource, type FakePlug } from "../../src/devices/fake-source.ts";
import type { Driver, DriverCall, DriverTarget, ProbedHardware, ProbeResult } from "../../src/drivers/contract.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { DriverRegistry } from "../../src/drivers/registry.ts";
import { eventually, MemoryLogger, startTestServer } from "../helpers.ts";
import { AGENT, expectValidEvents, flush, setup } from "../leases/helpers.ts";

const C6_MAC = "7c:df:a1:00:00:01";
const C6_HARDWARE: ProbedHardware = {
  description: "ESP32-C6FH4 (QFN32) (revision v0.2)",
  model: "ESP32-C6FH4",
  package: "QFN32",
  revision: "v0.2",
  features: ["Wi-Fi 6", "BT 5 (LE)", "IEEE802.15.4"],
  crystal: "40MHz",
  usbMode: null,
  mac: C6_MAC,
  eui64: null,
  flash: { manufacturer: "46", device: "4016", size: 4 * 1024 * 1024, type: null, voltage: null },
  esptool: "5.7.0",
};
const S3_MAC = "f4:12:fa:00:00:02";

/** An ESP32-C6 on native USB (USB-Serial/JTAG, whose serial is the MAC) in slot 1-2:2. */
const nativeC6 = (overrides: Partial<FakePlug> = {}): FakePlug => ({
  usbPath: "1-2.2",
  vid: "303a",
  pid: "1001",
  serial: C6_MAC.toUpperCase(),
  tty: "ttyACM0",
  ...overrides,
});

/** A DevKit's CP2102 UART bridge, serial 0001 like most, in slot 1-2.1:3. */
const cp2102 = (overrides: Partial<FakePlug> = {}): FakePlug => ({
  usbPath: "1-2.1.3",
  vid: "10c4",
  pid: "ea60",
  serial: "0001",
  tty: "ttyUSB0",
  ...overrides,
});

/** An Arduino TinyUSB sketch on an ESP32-S3 under the USB-Serial/JTAG ID, with its own product and the MAC as serial. */
const sketchS3 = (overrides: Partial<FakePlug> = {}): FakePlug => ({
  usbPath: "1-2.2",
  vid: "303a",
  pid: "1001",
  serial: S3_MAC.replaceAll(":", "").toUpperCase(),
  product: "ESP32S3_DEV",
  tty: "ttyACM0",
  ...overrides,
});

/** That ESP32-S3's own USB-Serial/JTAG, as the ROM's download mode shows it after a 1200 baud touch. */
const romS3 = (overrides: Partial<FakePlug> = {}): FakePlug => ({
  usbPath: "1-2.2",
  vid: "303a",
  pid: "1001",
  serial: S3_MAC.toUpperCase(),
  product: "USB JTAG/serial debug unit",
  tty: "ttyACM1",
  ...overrides,
});

/** A FakeDriver that keeps the target of each probe. */
class TargetsDriver extends FakeDriver {
  readonly targets: DriverTarget[] = [];

  override probe(target: DriverTarget, call: DriverCall): Promise<ProbeResult> {
    this.targets.push(target);
    return super.probe(target, call);
  }
}

/** A CH340 without a serial number. */
const ch340 = (usbPath: string, tty: string): FakePlug => ({ usbPath, vid: "1a86", pid: "7523", tty });

async function farm(
  options: {
    drivers?: (fake: FakeDriver) => Driver[];
    before?: (source: FakeDeviceSource, fake: FakeDriver) => void;
    refresh?: () => Promise<boolean>;
  } = {},
) {
  const base = await setup();
  const logger = new MemoryLogger();
  const fake = new FakeDriver();
  const registry = new BoardRegistry({
    repo: base.repo,
    engine: base.engine,
    drivers: new DriverRegistry(options.drivers?.(fake) ?? [fake]),
    clock: base.clock,
    logger,
    ...(options.refresh === undefined ? {} : { refresh: options.refresh }),
  });
  const source = FakeDeviceSource.uh720();
  options.before?.(source, fake);
  await source.start((e) => registry.handle(e));
  registry.reconcile();
  await registry.settled();

  const plug = async (spec: FakePlug) => {
    source.plug(spec);
    await registry.settled();
  };
  const unplug = async (usbPath: string) => {
    source.unplug(usbPath);
    await registry.settled();
  };
  const advance = async (ms: number) => {
    base.clock.advance(ms);
    await registry.settled();
  };
  const boards = () => base.repo.db.select().from(board).all();
  const only = () => {
    const all = boards();
    expect(all).toHaveLength(1);
    return all[0] as (typeof all)[number];
  };
  const statuses = (boardId: string): BoardStatus[] =>
    base.events.flatMap((e) => (e.type === "board.status" && e.data.boardId === boardId ? [e.data.status] : []));
  const ofType = <T extends FarmEvent["type"]>(type: T) =>
    base.events.filter((e): e is Extract<FarmEvent, { type: T }> => e.type === type);
  const lease = (boardId: string) => {
    const outcome = base.engine.requestLease(AGENT, { selector: { boardId } });
    if (outcome.kind !== "lease") throw new Error("expected a lease");
    return outcome.lease.id;
  };
  return { ...base, fake, registry, source, logger, plug, unplug, advance, boards, only, statuses, ofType, lease };
}

describe("new boards", () => {
  it("gives a board never seen an ID <short chip>-<6 hex>, probing, then free, with its eFuse baseline", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", {
      chip: "esp32c6",
      mac: C6_MAC,
      flashSize: 4 * 1024 * 1024,
      efuse: { blocks: 1 },
      hardware: C6_HARDWARE,
    });
    await f.plug(cp2102());

    const row = f.only();
    expect(row.id).toBe(boardIdFor("esp", "esp32c6", { kind: "mac", value: C6_MAC }));
    expect(row.id).toMatch(/^c6-[0-9a-f]{6}$/);
    expect(row).toMatchObject({
      family: "esp",
      chip: "esp32c6",
      fingerprintKind: "mac",
      fingerprintValue: C6_MAC,
      status: "free",
      recoverable: true,
      flashSize: 4 * 1024 * 1024,
      lastSlotId: "1-2.1:3",
      efuseBaseline: { blocks: 1 },
      hardware: { ...C6_HARDWARE, probedAt: row.firstSeenAt.toISOString() },
    });
    const [added] = f.ofType("board.added");
    expect(added?.data.board).toMatchObject({ id: row.id, status: "probing", slot: "1-2.1:3" });
    expect(added?.data.board.interfaces).toEqual([
      { type: "uart", slot: "1-2.1:3", vid: "10c4", pid: "ea60", serial: "0001", tty: "/dev/ttyUSB0", present: true },
    ]);
    expect(f.statuses(row.id)).toEqual(["free"]);
    expect(f.ofType("board.status")[0]?.data.previous).toBe("probing");
    expect(f.fake.callsOf("probe")).toHaveLength(1);
    expect(f.fake.callsOf("readEfuse")).toHaveLength(1);
    expect(f.registry.interfaceOf(row.id, "uart")?.tty).toBe("/dev/ttyUSB0");
    expect(f.logger.lines.map((l) => l.message)).toContain(
      `board added: ${row.id}, esp esp32c6, mac ${C6_MAC}, uart in slot 1-2.1:3 on /dev/ttyUSB0`,
    );
    expectValidEvents(f.events);
  });

  it("adds a tty no driver matches as an unidentified generic-serial board without a probe", async () => {
    const f = await farm();
    await f.plug({ usbPath: "1-2.1.1", vid: "0403", pid: "6001", serial: "A50285BI", tty: "ttyUSB3" });
    const row = f.only();
    expect(row).toMatchObject({
      family: "generic-serial",
      chip: null,
      status: "unidentified",
      fingerprintKind: "usb-serial",
      fingerprintValue: "0403:6001:A50285BI",
    });
    expect(row.id).toMatch(/^serial-[0-9a-f]{6}$/);
    expect(f.fake.calls).toEqual([]);
  });

  it("makes a board out of a failed probe as generic-serial, unidentified", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { fail: "no serial data received" });
    await f.plug(cp2102());
    expect(f.only()).toMatchObject({ family: "generic-serial", status: "unidentified", fingerprintKind: "slot" });
    expect(f.logger.lines).toContainEqual({
      level: "warn",
      message: "probe of /dev/ttyUSB0 in slot 1-2.1:3 by the esp driver failed: no serial data received",
    });
  });

  it("kills a probe that exceeds its deadline, and the board is unidentified, not stuck in probing", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { hang: true });
    f.source.plug(cp2102());
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.boards()).toEqual([]);

    await f.advance(PROBE_TIMEOUT_MS);
    expect(f.fake.callsOf("probe")).toMatchObject([{ aborted: true }]);
    expect(f.only()).toMatchObject({ family: "generic-serial", status: "unidentified" });
    expect(f.logger.lines.map((l) => l.message)).toContain(
      "probe of /dev/ttyUSB0 in slot 1-2.1:3 by the esp driver failed: probe did not finish within 30 s",
    );
  });

  it("shows a known board probing while its probe runs after a replug, and offline again when the probe finds another", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const known = f.only().id;
    await f.unplug("1-2.1.3");
    f.fake.answer("1-2.1.3", { hold: true });
    f.source.plug(cp2102());
    await eventually(() => f.fake.held.length === 1);
    expect(f.boards().find((b) => b.id === known)?.status).toBe("probing");

    f.fake.release("1-2.1.3", { chip: "esp32s3", mac: S3_MAC });
    await f.registry.settled();
    expect(f.statuses(known)).toEqual(["free", "offline", "probing", "offline"]);
    const other = f.boards().find((b) => b.id !== known);
    expect(other).toMatchObject({ chip: "esp32s3", status: "free" });
    expect(other?.id).toMatch(/^s3-[0-9a-f]{6}$/);
  });

  it("takes a board whose eFuse baseline fails out of the pool as error", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC, efuseFails: true });
    await f.plug(cp2102());
    expect(f.only()).toMatchObject({ status: "error", statusDetail: "efuse_baseline_failed", efuseBaseline: null });
  });
});

describe("boards that move or come back", () => {
  it("keeps the ID and tags of a board replugged into another slot", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC }).answer("1-2.4", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const id = f.only().id;
    f.repo.db
      .update(boardSettings)
      .set({ tags: ["psram", "bme280@i2c"] })
      .where(eq(boardSettings.boardId, id))
      .run();

    await f.unplug("1-2.1.3");
    expect(f.only().status).toBe("offline");
    expect(f.ofType("board.removed").map((e) => e.data.boardId)).toEqual([id]);
    expect(f.registry.isPresent(id)).toBe(false);

    await f.plug(cp2102({ usbPath: "1-2.4", tty: "ttyUSB1" }));
    expect(f.only()).toMatchObject({ id, status: "free", lastSlotId: "1-2:4" });
    expect(f.repo.db.select().from(boardSettings).where(eq(boardSettings.boardId, id)).get()?.tags).toEqual([
      "psram",
      "bme280@i2c",
    ]);
    expect(f.ofType("board.added").map((e) => e.data.board.id)).toEqual([id, id]);
    expect(f.fake.callsOf("readEfuse")).toHaveLength(1);
  });

  it("fills in the hardware of a known board without one when a probe reads it, keeping its chip and flash size", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC, flashSize: 4 * 1024 * 1024 });
    await f.plug(cp2102());
    const id = f.only().id;
    expect(f.only().hardware).toBeNull();
    await f.unplug("1-2.1.3");

    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC, flashSize: 4 * 1024 * 1024, hardware: C6_HARDWARE });
    await f.plug(cp2102());
    const row = f.only();
    expect(row).toMatchObject({ id, chip: "esp32c6", flashSize: 4 * 1024 * 1024, status: "free" });
    expect(row.hardware).toEqual({ ...C6_HARDWARE, probedAt: row.lastSeenAt.toISOString() });
    expect(f.fake.callsOf("probe")).toHaveLength(2);
  });

  it("gives two CH340 boards without a serial two IDs, and a CH340 moved to another slot a new one", async () => {
    const f = await farm();
    for (const path of ["1-2.1.1", "1-2.1.2", "1-2:3"]) f.fake.answer(path, { fail: "not an ESP chip" });
    await f.plug(ch340("1-2.1.1", "ttyUSB0"));
    await f.plug(ch340("1-2.1.2", "ttyUSB1"));
    const [a, b] = f.boards();
    expect(a?.id).not.toBe(b?.id);
    expect([a?.fingerprintKind, b?.fingerprintKind]).toEqual(["slot", "slot"]);

    const moved = f.boards().find((row) => row.lastSlotId === "1-2.1:1")?.id;
    await f.unplug("1-2.1.1");
    await f.plug(ch340("1-2.3", "ttyUSB0"));
    const now = f.boards().find((row) => row.lastSlotId === "1-2:3");
    expect(now?.id).toBeDefined();
    expect(now?.id).not.toBe(moved);
    expect(f.boards().find((row) => row.id === moved)?.status).toBe("offline");
  });

  it("finds a strong generic-serial fingerprint again in another slot", async () => {
    const f = await farm({ drivers: () => [] });
    const ftdi = (usbPath: string): FakePlug => ({
      usbPath,
      vid: "0403",
      pid: "6001",
      serial: "A50285BI",
      tty: "ttyUSB0",
    });
    await f.plug(ftdi("1-2.1.1"));
    const id = f.only().id;
    await f.unplug("1-2.1.1");
    await f.plug(ftdi("1-2.2"));
    expect(f.only()).toMatchObject({ id, status: "unidentified", lastSlotId: "1-2:2" });
  });

  it("takes a free native-USB board out at once when it is unplugged, and links it back without a probe", async () => {
    const f = await farm();
    f.fake.answer("1-2.2", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(nativeC6());
    const id = f.only().id;
    expect(f.only()).toMatchObject({ status: "free", recoverable: false });
    await f.unplug("1-2.2");
    expect(f.only().status).toBe("offline");
    expect(f.ofType("board.removed")).toHaveLength(1);
    await f.plug(nativeC6({ usbPath: "1-2.3", tty: "ttyACM1" }));
    expect(f.only()).toMatchObject({ id, status: "free", lastSlotId: "1-2:3" });
    expect(f.fake.callsOf("probe")).toHaveLength(1);
  });

  it("reads the missing eFuse baseline of a native-USB board that comes back after a failed read", async () => {
    const f = await farm();
    f.fake.answer("1-2.2", { chip: "esp32c6", mac: C6_MAC, efuseFails: true });
    await f.plug(nativeC6());
    expect(f.only()).toMatchObject({ status: "error", statusDetail: "efuse_baseline_failed" });
    await f.unplug("1-2.2");
    f.fake.answer("1-2.2", { chip: "esp32c6", mac: C6_MAC, efuse: { ok: true } });
    await f.plug(nativeC6({ tty: "ttyACM1" }));
    expect(f.only()).toMatchObject({ status: "free", statusDetail: null, efuseBaseline: { ok: true } });
    expect(f.fake.callsOf("probe")).toHaveLength(1);
    expect(f.fake.callsOf("readEfuse")).toHaveLength(2);
  });

  it("marks a board that is not plugged in at startup offline", async () => {
    const f = await farm({
      before: (_source, fake) => fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC }),
    });
    await f.plug(cp2102());
    const id = f.only().id;
    const next = new BoardRegistry({
      repo: f.repo,
      engine: f.engine,
      drivers: new DriverRegistry([f.fake]),
      clock: f.clock,
      logger: f.logger,
    });
    next.reconcile();
    expect(f.only().status).toBe("offline");
    expect(f.statuses(id).at(-1)).toBe("offline");
  });
});

describe("DevKits with two interfaces", () => {
  it("makes one board of a DevKit seen on UART and native USB at startup, linking the native one by its MAC", async () => {
    const f = await farm({
      before: (source, fake) => {
        // Plugged in before the server starts: the native interface comes first in slot order.
        fake.answer("1-2.1.3", { chip: "esp32s3", mac: S3_MAC });
        fake.answer("1-2.2", { fail: "must not be probed" });
        source.plug(nativeC6({ serial: S3_MAC.toUpperCase() }));
        source.plug(cp2102());
      },
    });
    const row = f.only();
    expect(row).toMatchObject({ family: "esp", chip: "esp32s3", status: "free", recoverable: true });
    expect(f.fake.callsOf("probe")).toMatchObject([{ usbPath: "1-2.1.3" }]);
    const interfaces = f.repo.db.select().from(boardInterface).where(eq(boardInterface.boardId, row.id)).all();
    expect(interfaces.map((i) => [i.type, i.slotId]).sort()).toEqual([
      ["uart", "1-2.1:3"],
      ["usb-serial-jtag", "1-2:2"],
    ]);
    expect(f.registry.interfaceOf(row.id, "usb-serial-jtag")?.tty).toBe("/dev/ttyACM0");
    expect(f.boards().some((b) => b.status === "unidentified")).toBe(false);
    expect(f.ofType("board.interface_changed")).toHaveLength(1);
    expect(f.ofType("board.interface_changed")[0]?.data).toMatchObject({
      boardId: row.id,
      leaseId: null,
      interface: "uart",
    });
  });

  it("keeps the board present on its UART when the native interface goes, with board.interface_changed", async () => {
    const f = await farm({
      before: (source, fake) => {
        fake.answer("1-2.1.3", { chip: "esp32s3", mac: S3_MAC });
        source.plug(cp2102());
        source.plug(nativeC6({ serial: S3_MAC }));
      },
    });
    const id = f.only().id;
    await f.unplug("1-2.2");
    expect(f.only().status).toBe("free");
    expect(f.ofType("board.removed")).toEqual([]);
    const changed = f.ofType("board.interface_changed").at(-1);
    expect(changed?.data.interfaces.find((i) => i.type === "usb-serial-jtag")).toMatchObject({
      present: false,
      tty: null,
    });
    expect(f.registry.isPresent(id)).toBe(true);
  });
});

describe("re-enumeration during a lease", () => {
  async function leasedNative() {
    const f = await farm();
    f.fake.answer("1-2.2", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(nativeC6());
    const id = f.only().id;
    const leaseId = f.lease(id);
    return { ...f, id, leaseId };
  }

  it("keeps a native-USB board removed and re-added within 10 s in the same slot, without board.removed", async () => {
    const f = await leasedNative();
    await f.unplug("1-2.2");
    expect(f.engine.getLease(f.leaseId)?.state).toBe("reenumerating");
    expect(f.registry.isPresent(f.id)).toBe(true);
    await f.advance(REENUMERATION_GRACE_MS - 1);
    await f.plug(nativeC6({ tty: "ttyACM1" }));

    expect(f.ofType("board.removed")).toEqual([]);
    expect(f.engine.getLease(f.leaseId)).toMatchObject({ state: "active", ended: null });
    expect(f.only()).toMatchObject({ id: f.id, status: "leased" });
    expect(f.registry.interfaceOf(f.id, "usb-serial-jtag")?.tty).toBe("/dev/ttyACM1");
    expect(f.fake.callsOf("probe")).toHaveLength(1);
    await f.advance(REENUMERATION_GRACE_MS);
    expect(f.engine.getLease(f.leaseId)?.ended).toBeNull();
  });

  it("emits nothing when the board comes back on the same tty", async () => {
    const f = await leasedNative();
    const before = f.events.length;
    await f.unplug("1-2.2");
    await f.plug(nativeC6());
    expect(f.events.slice(before)).toEqual([]);
  });

  it("treats a device with another VID/PID in the same slot as the same board, with board.interface_changed (AE1)", async () => {
    const f = await leasedNative();
    await f.unplug("1-2.2");
    await f.advance(3000);
    await f.plug({ usbPath: "1-2.2", vid: "303a", pid: "4001", serial: "123456", tty: "ttyACM1" });

    expect(f.engine.getLease(f.leaseId)).toMatchObject({ state: "active", ended: null });
    expect(f.only().id).toBe(f.id);
    const [changed] = f.ofType("board.interface_changed");
    expect(changed?.data).toMatchObject({ boardId: f.id, leaseId: f.leaseId, interface: "usb-cdc" });
    expect(changed?.data.interfaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "usb-cdc", vid: "303a", pid: "4001", tty: "/dev/ttyACM1", present: true }),
        expect.objectContaining({ type: "usb-serial-jtag", present: false }),
      ]),
    );
    // The event names its lease in the lease_id column, so only the lease's owner sees it.
    const stored = f.repo.db.select().from(event).where(eq(event.type, "board.interface_changed")).get();
    expect(stored).toMatchObject({ leaseId: f.leaseId, boardId: f.id });
    expect(f.fake.callsOf("probe")).toHaveLength(1);
    expectValidEvents(f.events);
  });

  it("ends the lease board_removed when the board stays away for 10 s", async () => {
    const f = await leasedNative();
    await f.unplug("1-2.2");
    await f.advance(REENUMERATION_GRACE_MS);
    expect(f.engine.getLease(f.leaseId)?.ended).toMatchObject({ reason: "board_removed", boardId: f.id });
    expect(f.only()).toMatchObject({ status: "offline", needsCleanup: true });
    expect(f.ofType("board.removed").map((e) => e.data.boardId)).toEqual([f.id]);
    expect(f.cleanup.started).toEqual([]);
  });

  it("ends the lease of a UART board at once when it is unplugged", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const leaseId = f.lease(f.only().id);
    await f.unplug("1-2.1.3");
    expect(f.engine.getLease(leaseId)?.ended?.reason).toBe("board_removed");
    expect(f.only().status).toBe("offline");
  });

  it("ends a two-board lease as a whole when one of its boards is unplugged, naming that board", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    f.fake.answer("1-2.1.4", { chip: "esp32c6", mac: "7c:df:a1:00:00:02" });
    await f.plug(cp2102());
    await f.plug(cp2102({ usbPath: "1-2.1.4", serial: "0002", tty: "ttyUSB1" }));
    const outcome = f.engine.requestLease(AGENT, { items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] });
    if (outcome.kind !== "lease") throw new Error("expected a lease");
    const gone = f.boards().find((row) => row.lastSlotId === "1-2.1:4")?.id as string;
    const kept = f.boards().find((row) => row.id !== gone)?.id as string;
    await f.unplug("1-2.1.4");
    expect(f.engine.getLease(outcome.lease.id)?.ended).toMatchObject({ reason: "board_removed", boardId: gone });
    expect(f.ofType("lease.ended")).toHaveLength(1);
    const status = (id: string) => f.boards().find((row) => row.id === id)?.status;
    expect(status(gone)).toBe("offline");
    expect(status(kept)).toBe("cleaning");
    expect(f.cleanup.started.map((request) => request.boardId)).toEqual([kept]);
  });

  it("ends the lease board_replaced when a different fingerprint appears in the slot of the leased board", async () => {
    const f = await leasedNative();
    const otherMac = "7c:df:a1:00:00:99";
    f.fake.answer("1-2.2", { chip: "esp32c6", mac: otherMac });
    await f.unplug("1-2.2");
    await f.plug(nativeC6({ serial: otherMac.toUpperCase(), tty: "ttyACM1" }));

    expect(f.engine.getLease(f.leaseId)?.ended).toMatchObject({ reason: "board_replaced", boardId: f.id });
    const rows = f.boards();
    expect(rows.find((b) => b.id === f.id)?.status).toBe("offline");
    expect(rows.find((b) => b.id !== f.id)).toMatchObject({ fingerprintValue: otherMac, status: "free" });
    expect(f.ofType("board.removed").map((e) => e.data.boardId)).toEqual([f.id]);
  });

  it("ends board_replaced when another board turns up in the slot of a leased board that is away", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const id = f.only().id;
    const leaseId = f.lease(id);
    // The board is gone but its lease is not (as restart recovery may leave it, plan U10).
    const next = new BoardRegistry({
      repo: f.repo,
      engine: f.engine,
      drivers: new DriverRegistry([f.fake]),
      clock: f.clock,
      logger: f.logger,
    });
    const source = FakeDeviceSource.uh720();
    await source.start((e) => next.handle(e));
    next.reconcile();
    expect(f.engine.getLease(leaseId)?.ended).toBeNull();

    f.fake.answer("1-2.1.3", { chip: "esp32s3", mac: S3_MAC });
    source.plug(cp2102({ vid: "1a86", pid: "55d4", serial: "5A7B012345" }));
    await next.settled();
    expect(f.engine.getLease(leaseId)?.ended).toMatchObject({ reason: "board_replaced", boardId: id });
    expect(f.logger.lines.map((l) => l.message)).toContainEqual(
      expect.stringMatching(
        new RegExp(`^board ${id} in slot 1-2.1:3 was replaced by board s3-[0-9a-f]{6}; lease ${leaseId} ends$`),
      ),
    );
  });

  it("keeps a board excluded from the pool disabled when it comes back in another slot or after a restart", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC }).answer("1-2.4", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const id = f.only().id;
    updateBoardSettings(f.engine, id, { excluded: true });
    expect(f.only().status).toBe("disabled");

    await f.unplug("1-2.1.3");
    expect(f.only().status).toBe("offline");
    await f.plug(cp2102({ usbPath: "1-2.4", tty: "ttyUSB1" }));
    expect(f.only()).toMatchObject({ status: "disabled", lastSlotId: "1-2:4" });
    expect(f.statuses(id).slice(-2)).toEqual(["offline", "disabled"]);

    // A restart: a new registry over the same engine and database finds the board again.
    const next = new BoardRegistry({
      repo: f.repo,
      engine: f.engine,
      drivers: new DriverRegistry([f.fake]),
      clock: f.clock,
      logger: f.logger,
    });
    const source = FakeDeviceSource.uh720();
    await source.start((e) => next.handle(e));
    next.reconcile();
    expect(f.only().status).toBe("offline");
    f.fake.answer("1-2.4", { chip: "esp32c6", mac: C6_MAC });
    source.plug(cp2102({ usbPath: "1-2.4", tty: "ttyUSB1" }));
    await next.settled();
    expect(f.only().status).toBe("disabled");

    // Returned to the pool, it is free.
    updateBoardSettings(f.engine, id, { excluded: false });
    expect(f.only().status).toBe("free");
    expectValidEvents(f.events);
  });

  it("returns a held board that is away to its hold when it comes back with the same USB identity", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const id = f.only().id;
    // A manual hold (plan U26), written as the engine will.
    const leaseId = f.lease(id);
    f.repo.db.update(leaseTable).set({ mode: "hold" }).where(eq(leaseTable.id, leaseId)).run();
    await f.unplug("1-2.1.3");
    expect(f.engine.getLease(leaseId)?.ended).toBeNull();
    expect(f.only().status).toBe("offline");
    await f.plug(cp2102());
    expect(f.only().status).toBe("leased");
    expect(f.fake.callsOf("probe")).toHaveLength(1);
  });
});

describe("probes and removals", () => {
  it("drops a queued probe whose device goes away before its turn", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { hold: true });
    f.source.plug(cp2102());
    f.source.plug(cp2102({ usbPath: "1-2.1.4", tty: "ttyUSB1" }));
    await eventually(() => f.fake.held.length === 1);
    f.source.unplug("1-2.1.4");
    f.fake.release("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.registry.settled();
    expect(f.fake.callsOf("probe").map((c) => c.usbPath)).toEqual(["1-2.1.3"]);
    expect(f.only().chip).toBe("esp32c6");
  });

  it("gives a device that re-enumerates during its probe 10 s, and the probe's result goes to the new appearance", async () => {
    const f = await farm();
    f.fake.answer("1-2.2", { hold: true });
    f.source.plug(nativeC6());
    await eventually(() => f.fake.held.length === 1);
    f.source.unplug("1-2.2");
    f.source.plug(nativeC6({ tty: "ttyACM1" }));
    f.fake.release("1-2.2", { chip: "esp32c6", mac: C6_MAC });
    await f.registry.settled();
    const id = f.only().id;
    expect(f.registry.interfaceOf(id, "usb-serial-jtag")?.tty).toBe("/dev/ttyACM1");
  });

  it("discards the probe of a device that does not come back within 10 s", async () => {
    const f = await farm();
    f.fake.answer("1-2.2", { hold: true });
    f.source.plug(nativeC6());
    await eventually(() => f.fake.held.length === 1);
    f.source.unplug("1-2.2");
    await f.advance(REENUMERATION_GRACE_MS);
    expect(f.fake.callsOf("probe")[0]?.aborted).toBe(true);
    f.fake.release("1-2.2", { chip: "esp32c6", mac: C6_MAC });
    await f.registry.settled();
    expect(f.boards()).toEqual([]);
  });

  it("drops the result of a probe that ends while its device is away, when the device does not come back", async () => {
    const f = await farm();
    f.fake.answer("1-2.2", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(nativeC6());
    const known = f.only().id;
    await f.unplug("1-2.2");
    f.fake.answer("1-2.2", { hold: true });
    f.source.plug(nativeC6({ serial: null }));
    await eventually(() => f.fake.held.length === 1);
    expect(f.only().status).toBe("probing");
    f.source.unplug("1-2.2");
    f.fake.release("1-2.2", { chip: "esp32c6", mac: C6_MAC });
    await f.registry.settled();
    expect(f.registry.isPresent(known)).toBe(false);

    await f.advance(REENUMERATION_GRACE_MS);
    expect(f.only()).toMatchObject({ id: known, status: "offline" });
    expect(f.registry.isPresent(known)).toBe(false);
    expect(f.statuses(known).at(-1)).toBe("offline");
  });

  it("applies the result of a probe that ended while its device was away once the device is back", async () => {
    const f = await farm();
    f.fake.answer("1-2.2", { hold: true });
    f.source.plug(nativeC6());
    await eventually(() => f.fake.held.length === 1);
    f.source.unplug("1-2.2");
    f.fake.release("1-2.2", { chip: "esp32c6", mac: C6_MAC });
    await f.registry.settled();
    expect(f.boards()).toEqual([]);

    await f.advance(3000);
    await f.plug(nativeC6({ tty: "ttyACM1" }));
    const row = f.only();
    expect(row).toMatchObject({ chip: "esp32c6", status: "free" });
    expect(f.registry.interfaceOf(row.id, "usb-serial-jtag")?.tty).toBe("/dev/ttyACM1");
    expect(f.fake.callsOf("probe")).toHaveLength(1);

    await f.unplug("1-2.2");
    expect(f.only().status).toBe("offline");
    expect(f.ofType("board.removed").map((e) => e.data.boardId)).toEqual([row.id]);
  });

  it("writes and logs nothing when the server stops during a probe", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    await f.unplug("1-2.1.3");
    f.fake.answer("1-2.1.3", { hang: true });
    f.source.plug(cp2102());
    await eventually(() => f.fake.callsOf("probe").length === 2);
    const before = f.events.length;
    f.registry.stop();
    await f.registry.settled();
    f.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.fake.callsOf("probe")[1]?.aborted).toBe(true);
    expect(f.events.length).toBe(before);
    expect(f.logger.lines.filter((l) => l.level === "error")).toEqual([]);
  });

  it("aborts at stop a probe whose device is away in its window, without waiting for its deadline", async () => {
    const f = await farm();
    f.fake.answer("1-2.2", { hang: true });
    f.source.plug(nativeC6());
    await eventually(() => f.fake.callsOf("probe").length === 1);
    f.source.unplug("1-2.2");
    f.registry.stop();
    await f.registry.settled();
    expect(f.fake.callsOf("probe")[0]?.aborted).toBe(true);
    expect(f.boards()).toEqual([]);
    expect(f.logger.lines.filter((l) => l.level === "error")).toEqual([]);
  });

  it("waits 10 s for any interface of a board under a driver operation", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const id = f.only().id;
    let finish: () => void = () => {};
    const operation = f.registry.operate(
      id,
      "flash",
      60_000,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await f.unplug("1-2.1.3");
    expect(f.only().status).toBe("free");
    await f.plug(cp2102({ tty: "ttyUSB4" }));
    finish();
    await operation;
    expect(f.ofType("board.removed")).toEqual([]);
    expect(f.registry.interfaceOf(id, "uart")?.tty).toBe("/dev/ttyUSB4");
  });
});

describe("boards that re-enumerate under the driver (1200 baud touch)", () => {
  it("probes a sketch under the USB-Serial/JTAG ID as usb-cdc, and follows it to the ROM's interface", async () => {
    const driver = new TargetsDriver();
    const f = await farm({ drivers: () => [driver] });
    driver.answer("1-2.2", { hold: true });
    f.source.plug(sketchS3());
    await eventually(() => driver.held.length === 1);
    const target = driver.targets[0];
    expect(target?.device).toMatchObject({ interfaceType: "usb-cdc", tty: "/dev/ttyACM0" });
    expect(target?.current?.()).toBe(target?.device);

    f.source.unplug("1-2.2");
    expect(target?.current?.()).toBeNull();
    f.source.plug(romS3());
    expect(target?.current?.()).toMatchObject({ interfaceType: "usb-serial-jtag", tty: "/dev/ttyACM1" });

    driver.release("1-2.2", { chip: "esp32s3", mac: S3_MAC });
    await f.registry.settled();
    const row = f.only();
    expect(row).toMatchObject({ chip: "esp32s3", fingerprintValue: S3_MAC, status: "free" });
    expect(f.registry.interfaceOf(row.id, "usb-serial-jtag")?.tty).toBe("/dev/ttyACM1");
    expect(f.registry.interfaceOf(row.id, "usb-cdc")).toBeUndefined();
  });

  it("follows a free board's native interface through a re-enumeration into another type during an operation", async () => {
    const f = await farm();
    f.fake.answer("1-2.2", { chip: "esp32s3", mac: S3_MAC });
    await f.plug(sketchS3());
    const id = f.only().id;
    let seen: DriverTarget | undefined;
    let finish: () => void = () => {};
    const operation = f.registry.operate(id, "flash", 60_000, (_driver, target) => {
      seen = target;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await eventually(() => seen !== undefined);
    expect(seen?.device.interfaceType).toBe("usb-cdc");
    expect(seen?.current?.()).toBe(seen?.device);

    await f.unplug("1-2.2");
    expect(seen?.current?.()).toBeNull();
    await f.plug(romS3());
    expect(seen?.current?.()).toMatchObject({ interfaceType: "usb-serial-jtag", tty: "/dev/ttyACM1" });
    // The reset at the end of the run starts the sketch again.
    await f.unplug("1-2.2");
    await f.plug(sketchS3({ tty: "ttyACM2" }));
    expect(seen?.current?.()).toMatchObject({ interfaceType: "usb-cdc", tty: "/dev/ttyACM2" });
    finish();
    await operation;
    expect(f.ofType("board.removed")).toEqual([]);
    expect(f.only().status).toBe("free");
    expect(f.registry.interfaceOf(id, "usb-cdc")?.tty).toBe("/dev/ttyACM2");
  });

  it("gives no way to follow a board's UART, nor a leased board's native interface unless the call asks", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const uart = f.only().id;
    await f.registry.operate(uart, "reset", 1000, async (_driver, target) => {
      expect(target.current).toBeUndefined();
    });
    f.fake.answer("1-2.2", { chip: "esp32s3", mac: S3_MAC });
    await f.plug(sketchS3());
    const native = f.boards().find((row) => row.id !== uart)?.id ?? "";
    f.lease(native);
    f.lease(uart);
    await f.registry.operate(native, "enterBootloader", 1000, async (_driver, target) => {
      expect(target.device.interfaceType).toBe("usb-cdc");
      expect(target.current).toBeUndefined();
    });
    await f.registry.operate(
      native,
      "reset",
      1000,
      async (_driver, target) => {
        expect(target.current?.()).toBe(target.device);
      },
      undefined,
      { followLeased: true },
    );
    await f.registry.operate(
      uart,
      "reset",
      1000,
      async (_driver, target) => {
        expect(target.current).toBeUndefined();
      },
      undefined,
      { followLeased: true },
    );
  });

  it("follows a leased board through the ROM's interface and back when the call asks, and the lease goes on", async () => {
    const f = await farm();
    f.fake.answer("1-2.2", { chip: "esp32s3", mac: S3_MAC });
    await f.plug(sketchS3());
    const id = f.only().id;
    const leaseId = f.lease(id);
    let seen: DriverTarget | undefined;
    let finish: () => void = () => {};
    const operation = f.registry.operate(
      id,
      "reset",
      60_000,
      (_driver, target) => {
        seen = target;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
      undefined,
      { followLeased: true },
    );
    await eventually(() => seen !== undefined);
    expect(seen?.current?.()).toBe(seen?.device);

    // The touch restarts the sketch into the ROM's download mode, the watchdog reset into the sketch again.
    await f.unplug("1-2.2");
    expect(f.engine.getLease(leaseId)?.state).toBe("reenumerating");
    expect(seen?.current?.()).toBeNull();
    await f.plug(romS3());
    expect(seen?.current?.()).toMatchObject({ interfaceType: "usb-serial-jtag", tty: "/dev/ttyACM1" });
    await f.unplug("1-2.2");
    await f.plug(sketchS3({ tty: "ttyACM2" }));
    expect(seen?.current?.()).toMatchObject({ interfaceType: "usb-cdc", tty: "/dev/ttyACM2" });
    finish();
    await operation;
    expect(f.ofType("board.removed")).toEqual([]);
    expect(f.engine.getLease(leaseId)).toMatchObject({ state: "active", ended: null });
    expect(f.only()).toMatchObject({ id, status: "leased" });
    expect(f.registry.interfaceOf(id, "usb-cdc")?.tty).toBe("/dev/ttyACM2");
  });
});

describe("GET /boards", () => {
  it("lists the plugged boards with their tty, and a board unplugged as offline", async () => {
    const devices = FakeDeviceSource.uh720();
    const fake = new FakeDriver().answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    devices.plug(cp2102());
    devices.plug({ usbPath: "1-2.1.1", vid: "0403", pid: "6001", serial: "A50285BI", tty: "ttyUSB3" });
    const { server } = await startTestServer({ devices, drivers: [fake] });
    await server.boards.settled();
    const list = async () =>
      ((await (await fetch(`${server.url}/api/v1/boards`)).json()) as { boards: Board[] }).boards;

    const boards = await list();
    expect(boards.map((b) => [b.family, b.status, b.slot])).toEqual(
      expect.arrayContaining([
        ["esp", "free", "1-2.1:3"],
        ["generic-serial", "unidentified", "1-2.1:1"],
      ]),
    );
    const esp = boards.find((b) => b.family === "esp");
    expect(esp?.interfaces).toEqual([
      { type: "uart", slot: "1-2.1:3", vid: "10c4", pid: "ea60", serial: "0001", tty: "/dev/ttyUSB0", present: true },
    ]);
    expect(esp?.capabilities).toMatchObject({ reset: true, flash: true, power_cycle: "emulated" });
    expect(boards.find((b) => b.family === "generic-serial")?.capabilities).toMatchObject({
      reset: false,
      flash: false,
      power_cycle: "none",
    });

    devices.unplug("1-2.1.3");
    const after = (await list()).find((b) => b.id === esp?.id);
    expect(after).toMatchObject({ status: "offline", power: null });
    expect(after?.interfaces[0]).toMatchObject({ present: false, tty: null });
  });
});

describe("GET /slots", () => {
  it("lists only what is a slot now: a hub moved to another socket shows once, a port leading to a hub not at all", async () => {
    const devices = FakeDeviceSource.uh720();
    const fake = new FakeDriver().answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    fake.answer("1-3.1.3", { chip: "esp32c6", mac: C6_MAC });
    devices.plug(cp2102());
    const { server } = await startTestServer({ devices, drivers: [fake] });
    await server.boards.settled();
    const slots = async () =>
      SlotListSchema.parse(await (await fetch(`${server.url}/api/v1/slots`)).json()).slots.map((each) => [
        each.id,
        each.boardId,
      ]);
    const before = await slots();
    expect(before.map(([id]) => id)).toEqual(["1-2:2", "1-2:3", "1-2:4", "1-2.1:1", "1-2.1:2", "1-2.1:3", "1-2.1:4"]);
    const boardId = before.find(([id]) => id === "1-2.1:3")?.[1];
    expect(boardId).toMatch(/^c6-/);

    devices.unplug("1-2");
    devices.unplug("2-2");
    expect(await slots()).toEqual([]);
    devices.addHub({ path: "1-3", vid: "0bda", pid: "5411", ports: 4, speed: 480, twin: "2-3" });
    devices.addHub({ path: "2-3", vid: "0bda", pid: "0411", ports: 4, speed: 5000, twin: "1-3" });
    devices.addHub({ path: "1-3.1", vid: "0bda", pid: "5411", ports: 4, speed: 480, twin: "2-3.1" });
    devices.addHub({ path: "2-3.1", vid: "0bda", pid: "0411", ports: 4, speed: 5000, twin: "1-3.1" });
    devices.plug(cp2102({ usbPath: "1-3.1.3" }));
    await server.boards.settled();

    // 1-3 came alone first, so 1-3:1 was recorded as a slot before 1-3.1 appeared in it; it leads to a hub now.
    expect(server.repo.db.select().from(slotTable).where(eq(slotTable.id, "1-3:1")).get()).toBeDefined();
    expect(await slots()).toEqual([
      ["1-3:2", null],
      ["1-3:3", null],
      ["1-3:4", null],
      ["1-3.1:1", null],
      ["1-3.1:2", null],
      ["1-3.1:3", boardId],
      ["1-3.1:4", null],
    ]);
    // A slot that is not listed is not a slot to check the power of again.
    for (const old of ["1-2.1:3", "1-3:1"]) {
      const res = await fetch(`${server.url}/api/v1/slots/${old}/power/verify`, { method: "POST" });
      expect(res.status).toBe(404);
      expect(ErrorBodySchema.parse(await res.json()).error).toMatchObject({
        code: "not_found",
        message: `No slot ${old}.`,
      });
    }
  });
});

describe("a restart in the middle of a cleanup", () => {
  const ESP32_MAC = "24:0a:c4:00:00:03";

  /**
   * A CH340 DevKit (no USB serial: only its probe links it) in cleaning, as a restart in the middle of its cleanup
   * leaves it, and a new registry whose first scan finds the device with its probe held.
   */
  async function restarted(
    options: {
      plugged?: boolean;
      before?: (source: FakeDeviceSource, fake: FakeDriver) => void;
      /** The MAC of another CH340 board that was in the slot before this one. */
      previous?: string;
      noBaseline?: boolean;
    } = {},
  ) {
    const f = await farm();
    let previousId: string | undefined;
    if (options.previous !== undefined) {
      f.fake.answer("1-2.1.2", { chip: "esp32", mac: options.previous });
      await f.plug(ch340("1-2.1.2", "ttyUSB1"));
      previousId = f.only().id;
      await f.unplug("1-2.1.2");
      await f.advance(60_000);
    }
    f.fake.answer("1-2.1.2", { chip: "esp32", mac: ESP32_MAC });
    await f.plug(ch340("1-2.1.2", "ttyUSB1"));
    const id = f.boards().find((row) => row.fingerprintValue === ESP32_MAC)?.id as string;
    if (options.noBaseline) f.repo.db.update(board).set({ efuseBaseline: null }).where(eq(board.id, id)).run();
    f.cleanup.auto = null;
    f.repo.db.update(board).set({ needsCleanup: true }).where(eq(board.id, id)).run();
    f.engine.setBoardStatus(id, "free");
    expect(f.boardRow(id).status).toBe("cleaning");
    expect(f.cleanup.pending).toEqual([id]);
    f.events.length = 0;

    f.fake.answer("1-2.1.2", { hold: true });
    const next = new BoardRegistry({
      repo: f.repo,
      engine: f.engine,
      drivers: new DriverRegistry([f.fake]),
      clock: f.clock,
      logger: f.logger,
    });
    const source = FakeDeviceSource.uh720();
    options.before?.(source, f.fake);
    if (options.plugged ?? true) source.plug(ch340("1-2.1.2", "ttyUSB1"));
    await source.start((e) => next.handle(e));
    next.reconcile();
    return { ...f, id, previousId, next, source };
  }

  it("keeps a CH340 board cleaning until its probe links it, without offline or probing in between", async () => {
    const f = await restarted();
    expect(f.only().status).toBe("cleaning");
    expect(f.next.awaitsProbe(f.id)).toBe(true);
    expect(f.next.preferredInterface(f.id)).toBeUndefined();
    await eventually(() => f.fake.held.length === 1);
    expect(f.only().status).toBe("cleaning");

    f.fake.release("1-2.1.2", { chip: "esp32", mac: ESP32_MAC });
    await f.next.settled();
    expect(f.only()).toMatchObject({ status: "cleaning", needsCleanup: true });
    expect(f.next.awaitsProbe(f.id)).toBe(false);
    expect(f.next.preferredInterface(f.id)?.tty).toBe("/dev/ttyUSB1");
    expect(f.statuses(f.id)).toEqual([]);
    // The cleanup the restart left goes on: no second one starts.
    expect(f.cleanup.started.filter((r) => r.boardId === f.id)).toHaveLength(1);
    f.cleanup.finish(f.id);
    await flush();
    expect(f.only()).toMatchObject({ status: "free", needsCleanup: false });
  });

  it("waits for the cleaning board's probe when another board was in the slot before", async () => {
    const f = await restarted({ previous: "24:0a:c4:00:00:01" });
    const previousId = f.previousId as string;
    expect(f.boardRow(previousId).status).toBe("offline");
    expect(f.boardRow(f.id).status).toBe("cleaning");
    expect(f.next.awaitsProbe(f.id)).toBe(true);
    await eventually(() => f.fake.held.length === 1);
    f.fake.release("1-2.1.2", { chip: "esp32", mac: ESP32_MAC });
    await f.next.settled();
    expect(f.boardRow(f.id).status).toBe("cleaning");
    expect(f.next.preferredInterface(f.id)?.tty).toBe("/dev/ttyUSB1");
    expect(f.statuses(f.id)).toEqual([]);
    expect(f.statuses(previousId)).toEqual([]);
  });

  it("leaves the eFuse baseline of a cleaning board to its cleanup, so it never goes probing", async () => {
    const f = await restarted({ noBaseline: true });
    const reads = f.fake.callsOf("readEfuse").length;
    await eventually(() => f.fake.held.length === 1);
    f.fake.release("1-2.1.2", { chip: "esp32", mac: ESP32_MAC });
    await f.next.settled();
    expect(f.boardRow(f.id)).toMatchObject({ status: "cleaning", efuseBaseline: null });
    expect(f.fake.callsOf("readEfuse")).toHaveLength(reads);
    expect(f.statuses(f.id)).toEqual([]);
    expect(f.cleanup.started.filter((r) => r.boardId === f.id)).toHaveLength(1);
  });

  it("stops waiting for a probe once the registry stops", async () => {
    const f = await restarted();
    await eventually(() => f.fake.held.length === 1);
    expect(f.next.awaitsProbe(f.id)).toBe(true);
    f.next.stop();
    expect(f.next.awaitsProbe(f.id)).toBe(false);
    await f.next.settled();
  });

  it("takes the cleaning board offline when its probe finds another board", async () => {
    const f = await restarted();
    await eventually(() => f.fake.held.length === 1);
    f.fake.release("1-2.1.2", { chip: "esp32", mac: "24:0a:c4:00:00:99" });
    await f.next.settled();
    expect(f.boardRow(f.id).status).toBe("offline");
    expect(f.next.awaitsProbe(f.id)).toBe(false);
    expect(f.statuses(f.id)).toEqual(["offline"]);
  });

  it("takes the cleaning board offline when its device leaves the queue before its probe", async () => {
    // Another unknown device is probed first, so the board's device waits in the queue.
    const f = await restarted({
      before: (source, fake) => {
        fake.answer("1-2.1.1", { hold: true });
        source.plug(ch340("1-2.1.1", "ttyUSB0"));
      },
    });
    await eventually(() => f.fake.held.length === 1);
    expect(f.fake.held).toEqual(["1-2.1.1"]);
    expect(f.next.awaitsProbe(f.id)).toBe(true);
    f.source.unplug("1-2.1.2");
    expect(f.boardRow(f.id).status).toBe("offline");
    expect(f.next.awaitsProbe(f.id)).toBe(false);
    f.fake.release("1-2.1.1", { fail: "not an ESP chip" });
    await f.next.settled();
    expect(f.boardRow(f.id).status).toBe("offline");
  });

  it("takes the cleaning board offline when its device stays away after its probe started", async () => {
    const f = await restarted();
    await eventually(() => f.fake.held.length === 1);
    f.source.unplug("1-2.1.2");
    expect(f.boardRow(f.id).status).toBe("cleaning");
    f.clock.advance(REENUMERATION_GRACE_MS);
    await f.next.settled();
    expect(f.boardRow(f.id).status).toBe("offline");
    expect(f.next.awaitsProbe(f.id)).toBe(false);
  });

  it("takes the cleaning board offline when the first scan does not find it", async () => {
    const f = await restarted({ plugged: false });
    expect(f.only().status).toBe("offline");
    expect(f.next.awaitsProbe(f.id)).toBe(false);
  });
});

describe("cleanup's hooks (plan U15)", () => {
  it("replaceBoard takes the board offline and probes its device again as a new board", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const old = f.only();
    f.fake.answer("1-2.1.3", { chip: "esp32s3", mac: S3_MAC });
    f.registry.replaceBoard(old.id);
    await f.registry.settled();
    const rows = f.boards();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === old.id)?.status).toBe("offline");
    const fresh = rows.find((row) => row.id !== old.id);
    expect(fresh).toMatchObject({ chip: "esp32s3", fingerprintValue: S3_MAC, status: "free" });
    expect(f.registry.preferredInterface(fresh?.id ?? "")?.tty).toBe("/dev/ttyUSB0");
  });

  it("busy keeps a removed interface waiting 10 s, as a driver operation does", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const { id } = f.only();
    const done = f.registry.busy(id);
    await f.unplug("1-2.1.3");
    expect(f.only().status).toBe("free");
    await f.plug(cp2102({ tty: "ttyUSB1" }));
    done();
    expect(f.only().status).toBe("free");
    expect(f.registry.preferredInterface(id)?.tty).toBe("/dev/ttyUSB1");
  });

  it("starts an operation on a board away in its window once it is back, on the tty it came back as", async () => {
    const f = await farm();
    const cdc = (tty: string) => nativeC6({ pid: "0009", serial: S3_MAC, tty });
    f.fake.answer("1-2.2", { chip: "esp32s3", mac: S3_MAC });
    await f.plug(cdc("ttyACM0"));
    const { id } = f.only();
    expect(f.registry.interfaceOf(id, "usb-cdc")?.tty).toBe("/dev/ttyACM0");
    const done = f.registry.busy(id);
    await f.unplug("1-2.2");
    const ports: string[] = [];
    const operation = f.registry.operate(id, "readEfuse", 30_000, async (_driver, target) => {
      ports.push(target.port);
    });
    await flush();
    expect(ports).toEqual([]);
    await f.plug(cdc("ttyACM4"));
    await operation;
    done();
    expect(ports).toEqual(["/dev/ttyACM4"]);
    expect(f.only().status).toBe("free");
  });

  it("refreshes the devices before an operation, so a removal not reported yet is waited for", async () => {
    // The Linux source reports a change only after its settle delay: the reset at the end of the previous
    // operation took the port away, and the registry learns of it from the refresh the next operation starts with.
    let lagging: (() => void) | undefined;
    const f = await farm({
      refresh: async () => {
        lagging?.();
        lagging = undefined;
        return true;
      },
    });
    const cdc = (tty: string) => nativeC6({ pid: "0009", serial: S3_MAC, tty });
    f.fake.answer("1-2.2", { chip: "esp32s3", mac: S3_MAC });
    await f.plug(cdc("ttyACM0"));
    const { id } = f.only();
    const done = f.registry.busy(id);
    lagging = () => {
      f.source.unplug("1-2.2");
      setTimeout(() => f.source.plug(cdc("ttyACM4")), 20);
    };
    const ports: string[] = [];
    await f.registry.operate(id, "readEfuse", 30_000, async (_driver, target) => {
      ports.push(target.port);
    });
    done();
    expect(ports).toEqual(["/dev/ttyACM4"]);
    expect(f.only().status).toBe("free");
    expect(f.ofType("board.removed")).toEqual([]);
  });

  it("ends an operation whose device scan afterwards hangs, after REFRESH_TIMEOUT_MS, with a warning", async () => {
    let hang = false;
    const f = await farm({ refresh: () => (hang ? new Promise<boolean>(() => {}) : Promise.resolve(true)) });
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const { id } = f.only();
    let ended = false;
    const operation = f.registry
      .operate(id, "reset", 30_000, async () => {
        hang = true;
      })
      .then(() => {
        ended = true;
      });
    await flush();
    expect(ended).toBe(false);
    f.clock.advance(REFRESH_TIMEOUT_MS);
    await operation;
    expect(f.logger.lines.map((line) => line.message)).toContain(
      "board registry: the device scan after reset did not end within 2 s; the operation ends without it",
    );
  });

  it("says whether a rescan brought it up to date with the devices", async () => {
    let outcome: "read" | "unread" | "throw" | "hang" = "read";
    const f = await farm({
      refresh: () => {
        if (outcome === "throw") return Promise.reject(new Error("EIO"));
        if (outcome === "hang") return new Promise<boolean>(() => {});
        return Promise.resolve(outcome === "read");
      },
    });
    expect(await f.registry.rescan("a test")).toBe(true);
    outcome = "unread";
    expect(await f.registry.rescan("a test")).toBe(false);
    outcome = "throw";
    expect(await f.registry.rescan("a test")).toBe(false);
    expect(f.logger.lines.map((line) => line.message)).toContain("board registry: refresh failed:");
    outcome = "hang";
    const late = f.registry.rescan("a test");
    await flush();
    f.clock.advance(REFRESH_TIMEOUT_MS);
    expect(await late).toBe(false);
    expect(await (await farm()).registry.rescan("a test")).toBe(true);
  });

  it("fails an operation waiting for a board whose window ends, or past its own deadline", async () => {
    const f = await farm();
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: C6_MAC });
    await f.plug(cp2102());
    const { id } = f.only();
    const done = f.registry.busy(id);
    await f.unplug("1-2.1.3");
    const run = async () => {};
    const late = f.registry.operate(id, "reset", 5_000, run).catch((error: unknown) => error);
    const away = f.registry.operate(id, "readEfuse", 30_000, run).catch((error: unknown) => error);
    await f.advance(5_000);
    expect(await late).toMatchObject({ kind: "timeout", message: "reset did not finish within 5 s" });
    await f.advance(REENUMERATION_GRACE_MS - 5_000);
    expect(await away).toMatchObject({ kind: "failed", message: `board ${id} has no interface present` });
    expect(f.only().status).toBe("offline");
    // Without a window, an operation fails at once.
    await expect(f.registry.operate(id, "reset", 30_000, run)).rejects.toMatchObject({
      kind: "failed",
      message: `board ${id} has no interface present`,
    });
    done();
  });
});
