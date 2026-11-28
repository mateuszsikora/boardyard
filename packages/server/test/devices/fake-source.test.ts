// The fake device source (plan U5): the events a test's plug and unplug produce, which are those the board
// registry (plan U6) will receive from the Linux source.

import { describe, expect, it } from "vitest";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { describeEvent, type SourceEvent } from "../../src/devices/source.ts";
import { MemoryLogger } from "../helpers.ts";

const CP2102 = { vid: "10c4", pid: "ea60", serial: "0001", driver: "cp210x" } as const;

async function started(source = FakeDeviceSource.uh720()) {
  const events: SourceEvent[] = [];
  await source.start((event) => events.push(event));
  return { source, events };
}

describe("FakeDeviceSource", () => {
  it("reports the UH720's two hubs and seven slots when it starts", async () => {
    const { events } = await started();
    expect(events.map((e) => e.type)).toEqual(["hub-added", "hub-added"]);
    expect(events.flatMap((e) => (e.type === "hub-added" ? e.hub.slots.map((s) => s.id) : []))).toEqual([
      "1-2:2",
      "1-2:3",
      "1-2:4",
      "1-2.1:1",
      "1-2.1:2",
      "1-2.1:3",
      "1-2.1:4",
    ]);
  });

  it("reports the devices already plugged in when it starts, after their hubs", async () => {
    const source = FakeDeviceSource.uh720();
    source.plug({ usbPath: "1-2.1.3", ...CP2102, tty: "ttyUSB0" });
    const { events } = await started(source);
    expect(events.map((e) => e.type)).toEqual(["hub-added", "hub-added", "added"]);
  });

  it("turns a CP2102 plugged in at 1-2.1.3 into an added event for slot 1-2.1:3", async () => {
    const { source, events } = await started();
    events.length = 0;
    source.plug({ usbPath: "1-2.1.3", ...CP2102, tty: "ttyUSB0" });
    expect(events).toEqual([
      {
        type: "added",
        device: expect.objectContaining({
          slot: "1-2.1:3",
          usbPath: "1-2.1.3",
          vid: "10c4",
          pid: "ea60",
          serial: "0001",
          tty: "/dev/ttyUSB0",
          interfaceNumber: 0,
          interfaceType: "uart",
        }),
      },
    ]);
    const added = events[0];
    expect(added === undefined ? "" : describeEvent(added)).toBe(
      "device added: slot 1-2.1:3, /dev/ttyUSB0, 10c4:ea60, serial 0001, uart (USB 1-2.1.3, interface 0, driver cp210x)",
    );
  });

  it("reports the same device as removed when it is unplugged", async () => {
    const { source, events } = await started();
    source.plug({ usbPath: "1-2.1.3", ...CP2102, tty: "ttyUSB0" });
    const added = events.at(-1);
    source.unplug("1-2.1.3");
    expect(events.at(-1)).toEqual({ type: "removed", device: added?.type === "added" ? added.device : undefined });
    expect(source.topology.devices).toEqual([]);
  });

  it("sees an ESP32-S3 on UART and native USB as two devices in two slots, each with its interface type", async () => {
    const { source, events } = await started();
    events.length = 0;
    source.plug({ usbPath: "1-2.2", vid: "303a", pid: "1001", serial: "F4:12:FA:C0:FF:EE", tty: "ttyACM0" });
    source.plug({ usbPath: "1-2.3", vid: "1a86", pid: "55d3", serial: "5A4B012345", tty: "ttyACM1" });
    expect(events.map((e) => (e.type === "added" ? [e.device.slot, e.device.interfaceType] : e.type))).toEqual([
      ["1-2:2", "usb-serial-jtag"],
      ["1-2:3", "uart"],
    ]);
  });

  it("resolves a device on the USB3 side to the slot of its USB2 twin", async () => {
    const { source, events } = await started();
    events.length = 0;
    source.plug({ usbPath: "2-2.1.4", vid: "0403", pid: "601f", speed: 5000, tty: "ttyUSB3" });
    expect(events).toMatchObject([{ type: "added", device: { slot: "1-2.1:4", usbPath: "2-2.1.4" } }]);
  });

  it("ignores a serial device in a root port of the host and logs it once", async () => {
    const logger = new MemoryLogger();
    const { source, events } = await started(FakeDeviceSource.uh720({ logger }));
    events.length = 0;
    source.plug({ usbPath: "1-1", vid: "0403", pid: "6001", tty: "ttyUSB9" });
    source.plug({ usbPath: "1-2.1.1", ...CP2102, tty: "ttyUSB0" });
    expect(events.map((e) => (e.type === "added" ? e.device.tty : e.type))).toEqual(["/dev/ttyUSB0"]);
    expect(logger.lines.map((l) => l.message)).toEqual([
      "device ignored: /dev/ttyUSB9, 0403:6001 at USB path 1-1, because it is not in a hub port",
    ]);
  });

  it("reports a re-enumeration with another VID/PID in the same slot as removed, then added", async () => {
    const { source, events } = await started();
    source.plug({ usbPath: "1-2.4", vid: "303a", pid: "1001", serial: "F4:12:FA:C0:FF:EE", tty: "ttyACM0" });
    events.length = 0;
    source.plug({ usbPath: "1-2.4", vid: "303a", pid: "4001", serial: "F4:12:FA:C0:FF:EE", tty: "ttyACM0" });
    expect(events.map((e) => (e.type === "added" || e.type === "removed" ? [e.type, e.device.pid] : e.type))).toEqual([
      ["removed", "1001"],
      ["added", "4001"],
    ]);
  });

  it("reports every tty of a device with two serial interfaces, in one slot", async () => {
    const { source, events } = await started();
    events.length = 0;
    source.plug({
      usbPath: "1-2.1.2",
      vid: "10c4",
      pid: "ea70",
      ttys: [
        { name: "ttyUSB0", interfaceNumber: 0, driver: "cp210x" },
        { name: "ttyUSB1", interfaceNumber: 1, driver: "cp210x" },
      ],
    });
    expect(
      events.map((e) => (e.type === "added" ? [e.device.slot, e.device.tty, e.device.interfaceNumber] : [])),
    ).toEqual([
      ["1-2.1:2", "/dev/ttyUSB0", 0],
      ["1-2.1:2", "/dev/ttyUSB1", 1],
    ]);
  });

  it("takes the devices behind a hub along when the hub is unplugged, devices first", async () => {
    const { source, events } = await started();
    source.plug({ usbPath: "1-2.1.3", ...CP2102, tty: "ttyUSB0" });
    events.length = 0;
    source.unplug("1-2");
    source.unplug("2-2");
    expect(events.map((e) => (e.type === "hub-removed" ? `${e.type} ${e.hub.path}` : e.type))).toEqual([
      "removed",
      "hub-removed 1-2",
      "hub-removed 1-2.1",
    ]);
    expect(source.topology).toEqual({ hubs: [], slots: [], devices: [], ignored: [], skippedHubs: [] });
  });

  it("shows a port as a slot once the hub behind it is gone", async () => {
    const source = new FakeDeviceSource();
    source.addHub({ path: "usb1", vid: "1d6b", pid: "0002", ports: 2 });
    source.addHub({ path: "1-1", vid: "05e3", pid: "0610", ports: 4 });
    source.addHub({ path: "1-1.1", vid: "05e3", pid: "0610", ports: 4 });
    await source.start(() => {});
    expect(source.topology.slots.map((s) => s.id)).toEqual([
      "1-1:2",
      "1-1:3",
      "1-1:4",
      "1-1.1:1",
      "1-1.1:2",
      "1-1.1:3",
      "1-1.1:4",
    ]);
    source.unplug("1-1.1");
    expect(source.topology.slots.map((s) => s.id)).toEqual(["1-1:1", "1-1:2", "1-1:3", "1-1:4"]);
  });

  it("keeps delivering when a listener throws, and logs the error", async () => {
    const logger = new MemoryLogger();
    const source = FakeDeviceSource.uh720({ logger });
    const seen: string[] = [];
    await source.start((event) => {
      seen.push(event.type);
      throw new Error("listener bug");
    });
    expect(seen).toEqual(["hub-added", "hub-added"]);
    expect(logger.lines.filter((l) => l.level === "error").map((l) => l.message)).toEqual([
      "device event listener failed:",
      "device event listener failed:",
    ]);
  });

  it("reports everything present again when it is started after a stop", async () => {
    const { source, events } = await started();
    source.plug({ usbPath: "1-2.1.3", ...CP2102, tty: "ttyUSB0" });
    await source.stop();
    const again: SourceEvent[] = [];
    await source.start((event) => again.push(event));
    expect(again.map((e) => e.type)).toEqual(["hub-added", "hub-added", "added"]);
    expect(events).toHaveLength(3);
  });

  it("logs a hub it skips once, with the reason", async () => {
    const logger = new MemoryLogger();
    const source = new FakeDeviceSource({ logger });
    source.addHub({ path: "usb1", vid: "1d6b", pid: "0002", ports: 1 });
    source.addHub({ path: "1-1", vid: "2109", pid: "3431", ports: 4 });
    await source.start(() => {});
    source.plug({ usbPath: "1-1.2", ...CP2102, tty: "ttyUSB0" });
    expect(logger.lines.map((l) => l.message)).toEqual([
      "hub skipped: 1-1, 2109:3431, because it is a hub of the host, whose sockets are not slots",
      "device ignored: /dev/ttyUSB0, 10c4:ea60 at USB path 1-1.2, because it is in a socket of the host",
    ]);
  });

  it("delivers nothing after stop", async () => {
    const { source, events } = await started();
    await source.stop();
    events.length = 0;
    source.plug({ usbPath: "1-2.1.3", ...CP2102, tty: "ttyUSB0" });
    expect(events).toEqual([]);
  });
});
