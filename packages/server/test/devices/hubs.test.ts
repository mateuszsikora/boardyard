// Hubs and slots recorded on first sight (plan U5), directly and through a running server with the fake source.

import { asc } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/db/client.ts";
import { Repository } from "../../src/db/repository.ts";
import { hub, slot } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { recordHub } from "../../src/devices/hubs.ts";
import type { HubInfo } from "../../src/devices/topology.ts";
import { tempDir } from "../db/helpers.ts";
import { startTestServer } from "../helpers.ts";

const T0 = new Date("2026-11-28T10:00:00Z");
const T1 = new Date("2026-11-28T11:00:00Z");

async function repository() {
  const database = await openDatabase({ dataDir: tempDir() });
  return { repo: new Repository(database.db), close: () => database.close() };
}

const UH720_1_2: HubInfo = {
  path: "1-2",
  vid: "0bda",
  pid: "5411",
  product: "USB2.1 Hub",
  usb3Twin: "2-2",
  slots: [2, 3, 4].map((port) => ({ id: `1-2:${port}`, hubPath: "1-2", port, usb3Twin: `2-2:${port}` })),
};

describe("recordHub", () => {
  it("records a new hub and its slots, and only once", async () => {
    const { repo, close } = await repository();
    expect(recordHub(repo, UH720_1_2, T0)).toEqual({
      created: true,
      replaced: null,
      newSlots: ["1-2:2", "1-2:3", "1-2:4"],
    });
    expect(recordHub(repo, UH720_1_2, T1)).toEqual({ created: false, replaced: null, newSlots: [] });
    expect(repo.db.select().from(hub).all()).toEqual([{ path: "1-2", vid: "0bda", pid: "5411", firstSeenAt: T0 }]);
    expect(repo.db.select().from(slot).orderBy(asc(slot.id)).all()).toEqual(
      [2, 3, 4].map((port) => ({
        id: `1-2:${port}`,
        hubPath: "1-2",
        port,
        usb3Twin: `2-2:${port}`,
        powerBackend: "none",
        powerVerdict: "unverified",
        powerVerdictAt: null,
        powerState: "unknown",
        firstSeenAt: T0,
      })),
    );
    close();
  });

  it("replaces the identity of a different hub at the same path and starts its slots' power over", async () => {
    const { repo, close } = await repository();
    recordHub(repo, UH720_1_2, T0);
    repo.db
      .update(slot)
      .set({ powerBackend: "fake", powerVerdict: "per-port", powerVerdictAt: T0, powerState: "off" })
      .run();
    const other: HubInfo = {
      ...UH720_1_2,
      vid: "05e3",
      pid: "0610",
      usb3Twin: null,
      slots: [1, 2, 3, 4].map((port) => ({ id: `1-2:${port}`, hubPath: "1-2", port, usb3Twin: null })),
    };
    expect(recordHub(repo, other, T1)).toEqual({
      created: false,
      replaced: { vid: "0bda", pid: "5411" },
      newSlots: ["1-2:1"],
    });
    expect(repo.db.select().from(hub).all()).toEqual([{ path: "1-2", vid: "05e3", pid: "0610", firstSeenAt: T1 }]);
    const slots = repo.db.select().from(slot).orderBy(asc(slot.id)).all();
    expect(
      slots.map((s) => [s.id, s.usb3Twin, s.powerBackend, s.powerVerdict, s.powerVerdictAt, s.powerState]),
    ).toEqual([1, 2, 3, 4].map((port) => [`1-2:${port}`, null, "none", "unverified", null, "unknown"]));
    close();
  });
});

describe("the server with a device source", () => {
  it("records the UH720's hubs and slots and logs every device event", async () => {
    const devices = FakeDeviceSource.uh720();
    devices.plug({ usbPath: "1-2.1.3", vid: "10c4", pid: "ea60", serial: "0001", tty: "ttyUSB0", driver: "cp210x" });
    const { server, logger } = await startTestServer({ devices });
    expect(server.devices).toBe(devices);
    expect(server.repo.db.select().from(hub).orderBy(asc(hub.path)).all()).toMatchObject([
      { path: "1-2", vid: "0bda", pid: "5411" },
      { path: "1-2.1", vid: "0bda", pid: "5411" },
    ]);
    expect(
      server.repo.db
        .select({ id: slot.id, usb3Twin: slot.usb3Twin })
        .from(slot)
        .all()
        .map((s) => `${s.id}=${s.usb3Twin}`)
        .sort(),
    ).toEqual([
      "1-2.1:1=2-2.1:1",
      "1-2.1:2=2-2.1:2",
      "1-2.1:3=2-2.1:3",
      "1-2.1:4=2-2.1:4",
      "1-2:2=2-2:2",
      "1-2:3=2-2:3",
      "1-2:4=2-2:4",
    ]);
    devices.unplug("1-2.1.3");
    const messages = logger.lines.map((l) => l.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        "hub added: 1-2, 0bda:5411, USB3 twin 2-2, slots 1-2:2, 1-2:3, 1-2:4",
        "hub added: 1-2.1, 0bda:5411, USB3 twin 2-2.1, slots 1-2.1:1, 1-2.1:2, 1-2.1:3, 1-2.1:4",
        "device added: slot 1-2.1:3, /dev/ttyUSB0, 10c4:ea60, serial 0001, uart (USB 1-2.1.3, interface 0, driver cp210x)",
        "device removed: slot 1-2.1:3, /dev/ttyUSB0, 10c4:ea60, serial 0001, uart (USB 1-2.1.3, interface 0, driver cp210x)",
      ]),
    );
    // The first scan is logged before the server says it listens.
    expect(messages.findIndex((m) => m.startsWith("device added"))).toBeLessThan(
      messages.findIndex((m) => m.includes("listening on")),
    );
  });

  it("warns when a different hub appears at a recorded path", async () => {
    const dataDir = tempDir("boardyard-srv-");
    const first = await startTestServer({ dataDir, devices: FakeDeviceSource.uh720() });
    await first.server.close();
    const devices = new FakeDeviceSource();
    devices.addHub({ path: "usb1", vid: "1d6b", pid: "0002", ports: 4 });
    devices.addHub({ path: "1-2", vid: "05e3", pid: "0610", ports: 4 });
    const { logger } = await startTestServer({ dataDir, devices });
    expect(logger.lines).toContainEqual({
      level: "warn",
      message: "hub at 1-2 changed from 0bda:5411 to 05e3:0610; the power settings of its slots start over",
    });
  });

  it("stops the device source when the server closes", async () => {
    const devices = FakeDeviceSource.uh720();
    const { server, logger } = await startTestServer({ devices });
    await server.close();
    const before = logger.lines.length;
    devices.plug({ usbPath: "1-2.2", vid: "303a", pid: "1001", tty: "ttyACM0" });
    expect(logger.lines).toHaveLength(before);
  });
});
