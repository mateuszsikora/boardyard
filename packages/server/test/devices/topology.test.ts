// The USB topology (plan U5) on the UH720 sysfs fixture: which ports are slots, what each serial device resolves
// to, the USB3 twins, and what is ignored.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { UdevMonitorParser } from "../../src/devices/linux-source.ts";
import { readSysfs } from "../../src/devices/sysfs.ts";
import {
  buildTopology,
  compareSlotIds,
  compareTtys,
  HOST_HUB_REASON,
  interfaceDevice,
  interfaceTypeOf,
  parentPort,
  UNPAIRED_USB3_REASON,
  USB_SERIAL_JTAG_PRODUCT,
  type UsbSnapshot,
} from "../../src/devices/topology.ts";

export const UH720_SYSFS = fileURLToPath(new URL("../fixtures/sysfs-uh720/sys", import.meta.url));

const UH720_SLOTS = ["1-2:2", "1-2:3", "1-2:4", "1-2.1:1", "1-2.1:2", "1-2.1:3", "1-2.1:4"];

describe("readSysfs", () => {
  it("reads USB devices, hub ports with their peers, and only the ttys of USB interfaces", async () => {
    const snapshot = await readSysfs(UH720_SYSFS);
    expect(snapshot.devices.map((d) => d.path).sort(compareSlotIds)).toEqual([
      "1-1",
      "1-2",
      "1-2.1",
      "1-2.1.3",
      "1-2.2",
      "1-2.3",
      "1-3",
      "2-2",
      "2-2.1",
      "usb1",
      "usb2",
    ]);
    const hub = snapshot.devices.find((d) => d.path === "1-2");
    expect(hub).toMatchObject({ vid: "0bda", pid: "5411", deviceClass: "09", speed: 480, busnum: 1, devnum: 2 });
    expect(hub?.ports).toEqual([1, 2, 3, 4].map((port) => ({ port, peer: `2-2:${port}`, connectType: "hotplug" })));
    expect(snapshot.devices.find((d) => d.path === "usb2")?.ports[0]).toEqual({
      port: 1,
      peer: "usb1:1",
      connectType: "hotplug",
    });
    expect(snapshot.devices.find((d) => d.path === "1-2.1.3")).toMatchObject({
      vid: "10c4",
      pid: "ea60",
      serial: "0001",
      speed: 12,
      ports: [],
    });
    expect(snapshot.ttys.sort((a, b) => (a.name < b.name ? -1 : 1))).toEqual([
      { name: "ttyACM0", usbInterface: "1-2.2:1.0", interfaceNumber: 0, driver: "cdc_acm" },
      { name: "ttyACM1", usbInterface: "1-2.3:1.0", interfaceNumber: 0, driver: "cdc_acm" },
      { name: "ttyUSB0", usbInterface: "1-2.1.3:1.0", interfaceNumber: 0, driver: "cp210x" },
      { name: "ttyUSB1", usbInterface: "1-3:1.0", interfaceNumber: 0, driver: "ftdi_sio" },
    ]);
  });

  it("gives an empty snapshot where there is no sysfs", async () => {
    expect(await readSysfs("/nonexistent/sys")).toEqual({ devices: [], ttys: [] });
  });
});

describe("buildTopology on the UH720", () => {
  it("maps the seven physical sockets to slots 1-2:2..4 and 1-2.1:1..4; 1-2:1 leads to a hub and is not a slot", async () => {
    const topology = buildTopology(await readSysfs(UH720_SYSFS));
    expect(topology.slots.map((s) => s.id)).toEqual(UH720_SLOTS);
    expect(topology.slots.some((s) => s.id === "1-2:1")).toBe(false);
  });

  it("records each hub's identity and USB3 twin, and shows the USB3 halves as no hub of their own", async () => {
    const topology = buildTopology(await readSysfs(UH720_SYSFS));
    expect(topology.hubs.map(({ slots, ...hub }) => ({ ...hub, slots: slots.map((s) => s.id) }))).toEqual([
      {
        path: "1-2",
        vid: "0bda",
        pid: "5411",
        product: "USB2.1 Hub",
        usb3Twin: "2-2",
        slots: ["1-2:2", "1-2:3", "1-2:4"],
      },
      {
        path: "1-2.1",
        vid: "0bda",
        pid: "5411",
        product: "USB2.1 Hub",
        usb3Twin: "2-2.1",
        slots: ["1-2.1:1", "1-2.1:2", "1-2.1:3", "1-2.1:4"],
      },
    ]);
    expect(topology.slots.find((s) => s.id === "1-2.1:3")).toEqual({
      id: "1-2.1:3",
      hubPath: "1-2.1",
      port: 3,
      usb3Twin: "2-2.1:3",
    });
  });

  it("resolves a CP2102 tty at USB path 1-2.1.3 to slot 1-2.1:3 with its IDs and tty", async () => {
    const topology = buildTopology(await readSysfs(UH720_SYSFS));
    expect(topology.devices.find((d) => d.tty === "/dev/ttyUSB0")).toEqual({
      key: "1-2.1.3:1.0/ttyUSB0#1.6/10c4:ea60",
      slot: "1-2.1:3",
      hubPath: "1-2.1",
      port: 3,
      usbPath: "1-2.1.3",
      interfaceNumber: 0,
      interfaceType: "uart",
      vid: "10c4",
      pid: "ea60",
      serial: "0001",
      product: "CP2102 USB to UART Bridge Controller",
      manufacturer: "Silicon Labs",
      driver: "cp210x",
      tty: "/dev/ttyUSB0",
      busnum: 1,
      devnum: 6,
    });
  });

  it("sees an ESP32-S3 on UART and native USB as two devices in two slots, each with its interface type", async () => {
    const topology = buildTopology(await readSysfs(UH720_SYSFS));
    const s3 = topology.devices.filter((d) => d.usbPath === "1-2.2" || d.usbPath === "1-2.3");
    expect(s3.map((d) => [d.slot, d.tty, d.interfaceType, `${d.vid}:${d.pid}`, d.serial])).toEqual([
      ["1-2:2", "/dev/ttyACM0", "usb-serial-jtag", "303a:1001", "F4:12:FA:C0:FF:EE"],
      ["1-2:3", "/dev/ttyACM1", "uart", "1a86:55d3", "5A4B012345"],
    ]);
  });

  it("ignores a serial adapter in a root port of the host, and has nothing for a USB stick", async () => {
    const topology = buildTopology(await readSysfs(UH720_SYSFS));
    expect(topology.ignored).toEqual([
      { tty: "/dev/ttyUSB1", usbPath: "1-3", vid: "0403", pid: "6001", reason: "it is not in a hub port" },
    ]);
    expect(topology.devices.map((d) => d.usbPath)).toEqual(["1-2.2", "1-2.3", "1-2.1.3"]);
  });

  it("resolves a device on the USB3 side of the hub to the slot of its USB2 twin", async () => {
    const snapshot = await readSysfs(UH720_SYSFS);
    const withUsb3: UsbSnapshot = {
      devices: [
        ...snapshot.devices,
        {
          path: "2-2.1.4",
          vid: "0403",
          pid: "601f",
          serial: "FT9X0001",
          product: "USB3 serial",
          manufacturer: null,
          deviceClass: "00",
          speed: 5000,
          busnum: 2,
          devnum: 4,
          ports: [],
        },
      ],
      ttys: [
        ...snapshot.ttys,
        { name: "ttyUSB2", usbInterface: "2-2.1.4:1.0", interfaceNumber: 0, driver: "ftdi_sio" },
      ],
    };
    const topology = buildTopology(withUsb3);
    expect(topology.devices.find((d) => d.tty === "/dev/ttyUSB2")).toMatchObject({
      slot: "1-2.1:4",
      hubPath: "1-2.1",
      port: 4,
      usbPath: "2-2.1.4",
    });
    expect(topology.slots.map((s) => s.id)).toEqual(UH720_SLOTS);
  });

  it("drops a tty whose USB device is not in the snapshot (half enumerated) without ignoring it", async () => {
    const snapshot = await readSysfs(UH720_SYSFS);
    const topology = buildTopology({
      devices: snapshot.devices.filter((d) => d.path !== "1-2.1.3"),
      ttys: snapshot.ttys,
    });
    expect(topology.devices.some((d) => d.tty === "/dev/ttyUSB0")).toBe(false);
    expect(topology.ignored.some((d) => d.tty === "/dev/ttyUSB0")).toBe(false);
  });
});

describe("helpers", () => {
  it("finds the hub and port of a USB path", () => {
    expect(parentPort("1-2.1.3")).toEqual({ hub: "1-2.1", port: 3 });
    expect(parentPort("1-2")).toEqual({ hub: "usb1", port: 2 });
    expect(parentPort("usb1")).toBeNull();
  });

  it("orders slots by port number, not as text", () => {
    expect(["1-2.1:10", "1-2.1:2", "1-2:4", "2-1:1", "1-10:1"].sort(compareSlotIds)).toEqual([
      "1-2:4",
      "1-2.1:2",
      "1-2.1:10",
      "1-10:1",
      "2-1:1",
    ]);
  });

  it("orders ttys by name, then number", () => {
    expect(["/dev/ttyUSB0", "/dev/ttyACM10", "/dev/ttyACM2"].sort(compareTtys)).toEqual([
      "/dev/ttyACM2",
      "/dev/ttyACM10",
      "/dev/ttyUSB0",
    ]);
    expect(compareTtys("/dev/ttyACM1", "/dev/ttyACM1")).toBe(0);
  });

  it("types interfaces: USB-Serial/JTAG, known bridges on CDC ACM, usb-serial drivers, and other CDC devices", () => {
    expect(interfaceTypeOf("303a", "1001", "ttyACM0")).toBe("usb-serial-jtag");
    expect(interfaceTypeOf("1a86", "55d4", "ttyACM0")).toBe("uart");
    expect(interfaceTypeOf("1234", "5678", "ttyUSB0")).toBe("uart");
    expect(interfaceTypeOf("303a", "4001", "ttyACM0")).toBe("usb-cdc");
  });

  it("types firmware with its own USB stack under the USB-Serial/JTAG ID usb-cdc, by its product string", () => {
    expect(interfaceTypeOf("303a", "1001", "ttyACM0", USB_SERIAL_JTAG_PRODUCT)).toBe("usb-serial-jtag");
    expect(interfaceTypeOf("303a", "1001", "ttyACM0", "ESP32S3_DEV")).toBe("usb-cdc");
    expect(interfaceTypeOf("303a", "1001", "ttyACM0", null)).toBe("usb-serial-jtag");
    expect(interfaceTypeOf("10c4", "ea60", "ttyUSB0", "CP2102 USB to UART Bridge Controller")).toBe("uart");
  });
});

/**
 * A Raspberry Pi 4: the USB2 root hub `usb1` has one port, with the on-board VL805 hub `2109:3431` at `1-1` behind
 * it, and the USB3 root hub `usb2` has the four sockets directly. No firmware describes the ports (connect_type
 * null). `uh720` is the socket the UH720 is in; `peers` says whether the kernel links its halves the way it
 * would by inheritance from `usb1-port1` (socket 1) or not at all (sockets 2 to 4).
 */
function raspberryPi4(socket: number, peers: "inherited" | "none") {
  const source = new FakeDeviceSource();
  const inherited = peers === "inherited";
  source.addHub({
    path: "usb1",
    vid: "1d6b",
    pid: "0002",
    ports: 1,
    speed: 480,
    ...(inherited ? { twin: "usb2" } : {}),
  });
  source.addHub({ path: "usb2", vid: "1d6b", pid: "0003", ports: 4, speed: 5000, peers: { 1: "usb1:1" } });
  source.addHub({ path: "1-1", vid: "2109", pid: "3431", ports: 4, ...(inherited ? { twin: `2-${socket}` } : {}) });
  const usb2 = `1-1.${socket}`;
  const usb3 = `2-${socket}`;
  source.addHub({ path: usb2, vid: "0bda", pid: "5411", ports: 4, ...(inherited ? { twin: `${usb3}.1` } : {}) });
  source.addHub({ path: usb3, vid: "0bda", pid: "0411", ports: 4, speed: 5000, ...(inherited ? { twin: "1-1" } : {}) });
  source.addHub({ path: `${usb2}.1`, vid: "0bda", pid: "5411", ports: 4 });
  source.addHub({
    path: `${usb3}.1`,
    vid: "0bda",
    pid: "0411",
    ports: 4,
    speed: 5000,
    ...(inherited ? { twin: usb2 } : {}),
  });
  return source;
}

const ttyAt = (source: FakeDeviceSource, usbPath: string, tty: string) =>
  source.plug({ usbPath, vid: "10c4", pid: "ea60", tty, driver: "cp210x" });

describe("buildTopology on a Raspberry Pi 4", () => {
  it("without peer links: the seven UH720 sockets, no slot on the USB3 halves, the Pi's own sockets skipped", () => {
    const source = raspberryPi4(2, "none");
    ttyAt(source, "1-1.2.1.3", "ttyUSB0");
    ttyAt(source, "2-2.1.4", "ttyUSB1");
    ttyAt(source, "1-1.3", "ttyUSB2");
    const topology = buildTopology(source.snapshot());
    expect(topology.slots.map((s) => [s.id, s.usb3Twin])).toEqual(
      ["1-1.2:2", "1-1.2:3", "1-1.2:4", "1-1.2.1:1", "1-1.2.1:2", "1-1.2.1:3", "1-1.2.1:4"].map((id) => [id, null]),
    );
    expect(topology.hubs.map((h) => [h.path, h.usb3Twin])).toEqual([
      ["1-1.2", null],
      ["1-1.2.1", null],
    ]);
    expect(topology.skippedHubs).toEqual([
      { path: "1-1", vid: "2109", pid: "3431", reason: HOST_HUB_REASON },
      { path: "2-2", vid: "0bda", pid: "0411", reason: UNPAIRED_USB3_REASON },
      { path: "2-2.1", vid: "0bda", pid: "0411", reason: UNPAIRED_USB3_REASON },
    ]);
    expect(topology.devices.map((d) => [d.tty, d.slot])).toEqual([["/dev/ttyUSB0", "1-1.2.1:3"]]);
    expect(topology.ignored.map((d) => [d.tty, d.reason])).toEqual([
      ["/dev/ttyUSB1", "it is on the USB3 side of a hub whose USB2 half could not be matched"],
      ["/dev/ttyUSB2", "it is in a socket of the host"],
    ]);
  });

  it("with peers inherited from usb1-port1: the links pair different hubs, so none is trusted", () => {
    const source = raspberryPi4(1, "inherited");
    // As the kernel links them: 2-1 (UH720 chip 1, USB3) with 1-1 (VL805), 2-1.1 (chip 2) with 1-1.1 (chip 1).
    expect(source.snapshot().devices.find((d) => d.path === "2-1.1")?.ports[2]?.peer).toBe("1-1.1:3");
    ttyAt(source, "2-1.1.3", "ttyUSB0");
    const topology = buildTopology(source.snapshot());
    expect(topology.slots.map((s) => [s.id, s.usb3Twin])).toEqual(
      ["1-1.1:2", "1-1.1:3", "1-1.1:4", "1-1.1.1:1", "1-1.1.1:2", "1-1.1.1:3", "1-1.1.1:4"].map((id) => [id, null]),
    );
    expect(topology.skippedHubs.map((h) => [h.path, h.reason])).toEqual([
      ["1-1", HOST_HUB_REASON],
      ["2-1", UNPAIRED_USB3_REASON],
      ["2-1.1", UNPAIRED_USB3_REASON],
    ]);
    expect(topology.devices).toEqual([]);
    expect(topology.ignored.map((d) => d.usbPath)).toEqual(["2-1.1.3"]);
  });
});

describe("buildTopology and untrusted links", () => {
  it("does not trust the Pi 4's root link to a hub of the same vendor as the VL805 (a two-chip VIA hub in socket 1)", () => {
    const source = new FakeDeviceSource();
    source.addHub({ path: "usb1", vid: "1d6b", pid: "0002", ports: 1, speed: 480, twin: "usb2" });
    source.addHub({ path: "usb2", vid: "1d6b", pid: "0003", ports: 4, speed: 5000, peers: { 1: "usb1:1" } });
    source.addHub({ path: "1-1", vid: "2109", pid: "3431", ports: 4, twin: "2-1" });
    // The links the kernel inherits from usb2-port1 <-> usb1-port1: chip 1's USB3 half with the VL805, chip 2's
    // USB3 half with chip 1's USB2 half.
    source.addHub({ path: "2-1", vid: "2109", pid: "0817", ports: 4, speed: 5000, twin: "1-1" });
    source.addHub({ path: "1-1.1", vid: "2109", pid: "2817", ports: 4, twin: "2-1.1" });
    source.addHub({ path: "2-1.1", vid: "2109", pid: "0817", ports: 4, speed: 5000, twin: "1-1.1" });
    source.addHub({ path: "1-1.1.1", vid: "2109", pid: "2817", ports: 4 });
    source.plug({ usbPath: "2-1.1.3", vid: "0403", pid: "601f", speed: 5000, tty: "ttyUSB0" });
    const topology = buildTopology(source.snapshot());
    expect(topology.slots.map((s) => [s.id, s.usb3Twin])).toEqual(
      ["1-1.1:2", "1-1.1:3", "1-1.1:4", "1-1.1.1:1", "1-1.1.1:2", "1-1.1.1:3", "1-1.1.1:4"].map((id) => [id, null]),
    );
    expect(topology.hubs.map((h) => [h.path, h.usb3Twin])).toEqual([
      ["1-1.1", null],
      ["1-1.1.1", null],
    ]);
    expect(topology.skippedHubs.map((h) => [h.path, h.reason])).toEqual([
      ["1-1", HOST_HUB_REASON],
      ["2-1", UNPAIRED_USB3_REASON],
      ["2-1.1", UNPAIRED_USB3_REASON],
    ]);
    expect(topology.devices).toEqual([]);
    expect(topology.ignored.map((d) => d.reason)).toEqual([
      "it is on the USB3 side of a hub whose USB2 half could not be matched",
    ]);
  });

  it("does not take a peer of another vendor, or of another SuperSpeed hub, as a USB2 twin", () => {
    const source = new FakeDeviceSource();
    source.addHub({ path: "usb1", vid: "1d6b", pid: "0002", ports: 4, twin: "usb2" });
    source.addHub({ path: "usb2", vid: "1d6b", pid: "0003", ports: 4, speed: 5000, twin: "usb1" });
    source.addHub({ path: "1-2", vid: "05e3", pid: "0610", ports: 4, twin: "2-2" });
    source.addHub({ path: "2-2", vid: "0bda", pid: "0411", ports: 4, speed: 5000, twin: "1-2" });
    source.addHub({ path: "2-3", vid: "0bda", pid: "0411", ports: 4, speed: 5000, twin: "2-2" });
    const topology = buildTopology(source.snapshot());
    expect(topology.slots.map((s) => [s.id, s.usb3Twin])).toEqual(
      ["1-2:1", "1-2:2", "1-2:3", "1-2:4"].map((id) => [id, null]),
    );
    expect(topology.skippedHubs.map((h) => h.path)).toEqual(["2-2", "2-3"]);
  });

  it("takes a hub in a hardwired root port for a hub of the host, and one in a hotplug single-port root hub for a farm hub", () => {
    const hardwired = new FakeDeviceSource();
    hardwired.addHub({ path: "usb1", vid: "1d6b", pid: "0002", ports: 4, connectType: "hardwired" });
    hardwired.addHub({ path: "1-1", vid: "05e3", pid: "0610", ports: 4 });
    expect(buildTopology(hardwired.snapshot()).skippedHubs.map((h) => h.path)).toEqual(["1-1"]);

    const usbC = new FakeDeviceSource();
    usbC.addHub({ path: "usb3", vid: "1d6b", pid: "0002", ports: 1, connectType: "hotplug" });
    usbC.addHub({ path: "3-1", vid: "05e3", pid: "0610", ports: 4 });
    expect(buildTopology(usbC.snapshot()).slots.map((s) => s.id)).toEqual(["3-1:1", "3-1:2", "3-1:3", "3-1:4"]);
  });
});

const CAPTURED = fileURLToPath(new URL("../fixtures/sysfs-uh720-captured/", import.meta.url));

describe("a capture from a Linux host with the UH720", () => {
  it("has the seven UH720 slots with their USB3 twins, and the ESP32 (CH340) in 1-2.1:3", async () => {
    const snapshot = await readSysfs(join(CAPTURED, "sys"));
    const topology = buildTopology(snapshot);
    expect(topology.slots.map((s) => [s.id, s.usb3Twin])).toEqual(UH720_SLOTS.map((id) => [id, `2${id.slice(1)}`]));
    expect(topology.hubs.map((h) => [h.path, h.vid, h.pid, h.product, h.usb3Twin])).toEqual([
      ["1-2", "0bda", "5411", "4-Port USB 2.0 Hub", "2-2"],
      ["1-2.1", "0bda", "5411", "4-Port USB 2.0 Hub", "2-2.1"],
    ]);
    expect(topology.skippedHubs).toEqual([]);
    expect(topology.ignored).toEqual([]);
    expect(topology.devices).toMatchObject([
      {
        slot: "1-2.1:3",
        usbPath: "1-2.1.3",
        vid: "1a86",
        pid: "7523",
        serial: null,
        interfaceType: "uart",
        driver: "ch341",
        tty: "/dev/ttyUSB0",
        interfaceNumber: 0,
      },
    ]);
    // The kernel describes the root port the UH720 is in, and not the hub's own ports.
    expect(snapshot.devices.find((d) => d.path === "usb1")?.ports[1]?.connectType).toBe("hotplug");
    expect(snapshot.devices.find((d) => d.path === "1-2")?.ports[0]).toEqual({
      port: 1,
      peer: "2-2:1",
      connectType: "unknown",
    });
  });

  it("logged the board's tty in each socket from left to right, and each one is a slot", async () => {
    const parser = new UdevMonitorParser();
    const events = parser.push(await readFile(join(CAPTURED, "udevadm-monitor.txt"), "utf8"));
    const ttys = events.filter((e) => e.subsystem === "tty");
    const usbPaths = ttys
      .filter((e) => e.action === "add")
      .map((e) => e.devpath.split("/").find((segment) => interfaceDevice(segment) !== null))
      .map((iface) => (iface === undefined ? null : interfaceDevice(iface)));
    expect(usbPaths).toEqual(["1-2.1.1", "1-2.1.2", "1-2.1.3", "1-2.1.4", "1-2.2", "1-2.3", "1-2.4"]);
    expect(ttys.map((e) => e.action)).toEqual(Array.from({ length: 7 }, () => ["add", "remove"]).flat());
    const slots = buildTopology(await readSysfs(join(CAPTURED, "sys"))).slots.map((s) => s.id);
    for (const path of usbPaths) {
      const parent = path === null ? null : parentPort(path);
      expect(parent === null ? null : `${parent.hub}:${parent.port}`).toBeOneOf(slots);
    }
  });
});

const CAPTURED_PI = fileURLToPath(new URL("../fixtures/sysfs-rpi4-uh720-captured/", import.meta.url));

describe("a capture from a Raspberry Pi 4 with the UH720 in its socket 2", () => {
  it("has the seven slots without USB3 twins, skips the VL805 and the USB3 halves, and puts each board in its slot", async () => {
    const snapshot = await readSysfs(join(CAPTURED_PI, "sys"));
    const topology = buildTopology(snapshot);
    expect(topology.slots.map((s) => [s.id, s.usb3Twin])).toEqual(
      ["1-1.2:2", "1-1.2:3", "1-1.2:4", "1-1.2.1:1", "1-1.2.1:2", "1-1.2.1:3", "1-1.2.1:4"].map((id) => [id, null]),
    );
    expect(topology.hubs.map((h) => [h.path, h.vid, h.pid, h.usb3Twin])).toEqual([
      ["1-1.2", "0bda", "5411", null],
      ["1-1.2.1", "0bda", "5411", null],
    ]);
    expect(topology.skippedHubs.map((h) => [h.path, h.vid, h.pid, h.reason])).toEqual([
      ["1-1", "2109", "3431", "it is a hub of the host, whose sockets are not slots"],
      ...["2-2", "2-2.1"].map((path) => [
        path,
        "0bda",
        "0411",
        "it is the USB3 half of a hub whose USB2 half could not be matched, and a USB3 port alone is not a slot",
      ]),
    ]);
    expect(topology.ignored).toEqual([]);
    expect(topology.devices).toMatchObject([
      {
        slot: "1-1.2:4",
        usbPath: "1-1.2.4",
        vid: "2341",
        pid: "0043",
        interfaceType: "usb-cdc",
        driver: "cdc_acm",
        tty: "/dev/ttyACM1",
      },
      {
        slot: "1-1.2.1:1",
        usbPath: "1-1.2.1.1",
        vid: "1a86",
        pid: "7523",
        serial: null,
        interfaceType: "uart",
        driver: "ch341",
        tty: "/dev/ttyUSB0",
      },
      {
        slot: "1-1.2.1:3",
        usbPath: "1-1.2.1.3",
        vid: "303a",
        pid: "1001",
        serial: "7C:DF:A1:00:00:03",
        interfaceType: "usb-serial-jtag",
        driver: "cdc_acm",
        tty: "/dev/ttyACM0",
      },
    ]);
    // The only peer link is between the root hubs' first ports, and the device tree describes no port.
    const ports = snapshot.devices.flatMap((d) => d.ports.map((p) => ({ ...p, hub: d.path })));
    const links = ports.filter((p) => p.peer !== null).map((p) => `${p.hub}:${p.port}->${p.peer}`);
    expect(links.sort()).toEqual(["usb1:1->usb2:1", "usb2:1->usb1:1"]);
    // usb1 has one port, usb2 four, and the five hubs (1-1, 1-1.2, 1-1.2.1, 2-2, 2-2.1) four each.
    expect(ports).toHaveLength(25);
    expect(ports.filter((p) => p.connectType !== "unknown")).toEqual([]);
  });

  it("logged a board's tty in each of the seven sockets, and each one is a slot", async () => {
    const parser = new UdevMonitorParser();
    const events = parser.push(await readFile(join(CAPTURED_PI, "udevadm-monitor.txt"), "utf8"));
    const ttys = events.filter((e) => e.subsystem === "tty");
    const usbPath = (devpath: string) => {
      const iface = devpath.split("/").find((segment) => interfaceDevice(segment) !== null);
      return iface === undefined ? null : interfaceDevice(iface);
    };
    // The ESP32 went from socket 1 to sockets 4, 5 and 6 and back; then the boards in sockets 2, 3 and 7 were replugged.
    expect(ttys.map((e) => `${e.action} ${usbPath(e.devpath)}`)).toEqual([
      "remove 1-1.2.1.1",
      "add 1-1.2.1.4",
      "remove 1-1.2.1.4",
      "add 1-1.2.2",
      "remove 1-1.2.2",
      "add 1-1.2.3",
      "remove 1-1.2.3",
      "add 1-1.2.1.1",
      "remove 1-1.2.1.2",
      "add 1-1.2.1.2",
      "remove 1-1.2.1.3",
      "add 1-1.2.1.3",
      "remove 1-1.2.4",
      "add 1-1.2.4",
    ]);
    const slots = buildTopology(await readSysfs(join(CAPTURED_PI, "sys"))).slots.map((s) => s.id);
    const added = ttys.filter((e) => e.action === "add").map((e) => parentPort(usbPath(e.devpath) ?? ""));
    expect(added.map((parent) => (parent === null ? null : `${parent.hub}:${parent.port}`)).sort()).toEqual(
      slots.sort(),
    );
  });
});

const CAPTURED_PI_SOCKET1 = fileURLToPath(new URL("../fixtures/sysfs-rpi4-uh720-socket1-captured/", import.meta.url));

describe("a capture from a Raspberry Pi 4 with the UH720 in its socket 1", () => {
  it("has the seven slots without USB3 twins, although the kernel links the hub's ports to the VL805's", async () => {
    const snapshot = await readSysfs(join(CAPTURED_PI_SOCKET1, "sys"));
    const topology = buildTopology(snapshot);
    expect(topology.slots.map((s) => [s.id, s.usb3Twin])).toEqual(
      ["1-1.1:2", "1-1.1:3", "1-1.1:4", "1-1.1.1:1", "1-1.1.1:2", "1-1.1.1:3", "1-1.1.1:4"].map((id) => [id, null]),
    );
    expect(topology.hubs.map((h) => [h.path, h.vid, h.pid, h.usb3Twin])).toEqual([
      ["1-1.1", "0bda", "5411", null],
      ["1-1.1.1", "0bda", "5411", null],
    ]);
    expect(topology.skippedHubs.map((h) => [h.path, h.vid, h.pid, h.reason])).toEqual([
      ["1-1", "2109", "3431", "it is a hub of the host, whose sockets are not slots"],
      ...["2-1", "2-1.1"].map((path) => [
        path,
        "0bda",
        "0411",
        "it is the USB3 half of a hub whose USB2 half could not be matched, and a USB3 port alone is not a slot",
      ]),
    ]);
    expect(topology.ignored).toEqual([]);
    expect(topology.devices.map((d) => [d.slot, d.usbPath, `${d.vid}:${d.pid}`, d.serial, d.interfaceType])).toEqual([
      ["1-1.1:4", "1-1.1.4", "2341:0043", "0123456789ABCDEF0123", "usb-cdc"],
      ["1-1.1.1:1", "1-1.1.1.1", "1a86:7523", null, "uart"],
      ["1-1.1.1:2", "1-1.1.1.2", "303a:1001", "40:4C:CA:5A:7B:2C", "usb-serial-jtag"],
      ["1-1.1.1:3", "1-1.1.1.3", "303a:1001", "7C:DF:A1:00:00:03", "usb-serial-jtag"],
    ]);
    // The kernel pairs the VL805 (1-1) with the hub's first USB3 chip (2-1), and the hub's first USB2 chip (1-1.1)
    // with its second USB3 chip (2-1.1): the two chips crossed, which no slot may take for a twin.
    const ports = snapshot.devices.flatMap((d) => d.ports.map((p) => ({ ...p, hub: d.path })));
    const links = ports.filter((p) => p.peer !== null).map((p) => `${p.hub}:${p.port}->${p.peer}`);
    expect(links.sort()).toEqual(
      [
        "usb1:1->usb2:1",
        "usb2:1->usb1:1",
        ...[1, 2, 3, 4].flatMap((n) => [`1-1:${n}->2-1:${n}`, `2-1:${n}->1-1:${n}`]),
        ...[1, 2, 3, 4].flatMap((n) => [`1-1.1:${n}->2-1.1:${n}`, `2-1.1:${n}->1-1.1:${n}`]),
      ].sort(),
    );
    expect(ports.filter((p) => p.connectType !== "unknown")).toEqual([]);
  });
});
