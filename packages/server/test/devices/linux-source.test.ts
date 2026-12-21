// The Linux device source (plan U5, KTD5) on a copy of the UH720 sysfs fixture, with a fake `udevadm monitor`:
// the first scan, hotplug events, the periodic rescan, and udevadm's supervision.

import { EventEmitter } from "node:events";
import { cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import {
  LinuxDeviceSource,
  type MonitorProcess,
  SETTLE_MS,
  SYSFS_RESCAN_INTERVAL_MS,
  UDEVADM_RESTART_MIN_MS,
  UdevMonitorParser,
} from "../../src/devices/linux-source.ts";
import type { SourceEvent } from "../../src/devices/source.ts";
import { readSysfs } from "../../src/devices/sysfs.ts";
import { tempDir } from "../db/helpers.ts";
import { MemoryLogger } from "../helpers.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/sysfs-uh720/", import.meta.url));
const CP2102_DIR = "devices/pci0000:00/0000:00:14.0/usb1/1-2/1-2.1/1-2.1.3";

class FakeMonitor extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

async function setup(options: { spawnMonitor?: () => MonitorProcess } = {}) {
  const sys = join(tempDir("boardyard-sysfs-"), "sys");
  await cp(join(FIXTURE, "sys"), sys, { recursive: true, verbatimSymlinks: true });
  const clock = new FakeClock();
  const logger = new MemoryLogger();
  const monitors: FakeMonitor[] = [];
  const source = new LinuxDeviceSource({
    sysRoot: sys,
    clock,
    logger,
    spawnMonitor:
      options.spawnMonitor ??
      (() => {
        const monitor = new FakeMonitor();
        monitors.push(monitor);
        return monitor as unknown as MonitorProcess;
      }),
  });
  const events: SourceEvent[] = [];
  return { sys, clock, logger, monitors, source, events, start: () => source.start((e) => events.push(e)) };
}

const summary = (events: SourceEvent[]) =>
  events.map((e) =>
    e.type === "added" || e.type === "removed" ? `${e.type} ${e.device.slot} ${e.device.tty}` : e.type,
  );

/** Removes the CP2102 from the copied tree, as the kernel does when it is unplugged. */
async function unplugCp2102(sys: string) {
  await rm(join(sys, CP2102_DIR), { recursive: true });
  await rm(join(sys, "bus/usb/devices/1-2.1.3"));
  await rm(join(sys, "bus/usb/devices/1-2.1.3:1.0"));
  await rm(join(sys, "class/tty/ttyUSB0"));
}

/** Puts it back in another port, 1-2.1.4, with a new device number. */
async function plugCp2102At4(sys: string, source: string) {
  const dir = "devices/pci0000:00/0000:00:14.0/usb1/1-2/1-2.1/1-2.1.4";
  await cp(join(source, CP2102_DIR), join(sys, dir), { recursive: true, verbatimSymlinks: true });
  await rm(join(sys, dir, "1-2.1.3:1.0"), { recursive: true });
  await cp(join(source, CP2102_DIR, "1-2.1.3:1.0"), join(sys, dir, "1-2.1.4:1.0"), {
    recursive: true,
    verbatimSymlinks: true,
  });
  await mkdir(join(sys, "class/tty"), { recursive: true });
  await symlink(`../../${dir}/1-2.1.4:1.0/ttyUSB0/tty/ttyUSB0`, join(sys, "class/tty/ttyUSB0"));
  await symlink(`../../../${dir}`, join(sys, "bus/usb/devices/1-2.1.4"));
  await symlink(`../../../${dir}/1-2.1.4:1.0`, join(sys, "bus/usb/devices/1-2.1.4:1.0"));
  await writeFile(join(sys, dir, "devnum"), "9\n");
}

describe("UdevMonitorParser", () => {
  it("splits the recorded udevadm output into its events, across chunk boundaries", async () => {
    const log = await readFile(join(FIXTURE, "udevadm-monitor.txt"), "utf8");
    const parser = new UdevMonitorParser();
    const events = [...parser.push(log.slice(0, 1000)), ...parser.push(log.slice(1000))];
    expect(events.map((e) => [e.action, e.subsystem])).toEqual([
      ["remove", "tty"],
      ["unbind", "usb"],
      ["remove", "usb"],
      ["remove", "usb"],
      ["add", "usb"],
      ["add", "usb"],
      ["add", "tty"],
      ["bind", "usb"],
    ]);
    expect(events[6]).toMatchObject({
      devpath: `/${CP2102_DIR}/1-2.1.3:1.0/ttyUSB0/tty/ttyUSB0`,
      properties: { DEVNAME: "/dev/ttyUSB0", ID_VENDOR_ID: "10c4", ID_SERIAL_SHORT: "0001" },
    });
  });
});

describe("LinuxDeviceSource", () => {
  it("reports hubs and the devices present before start resolves", async () => {
    const t = await setup();
    await t.start();
    expect(summary(t.events)).toEqual([
      "hub-added",
      "hub-added",
      "added 1-2:2 /dev/ttyACM0",
      "added 1-2:3 /dev/ttyACM1",
      "added 1-2.1:3 /dev/ttyUSB0",
    ]);
    expect(t.logger.lines.map((l) => l.message)).toEqual([
      "device ignored: /dev/ttyUSB1, 0403:6001 at USB path 1-3, because it is not in a hub port",
    ]);
    await t.source.stop();
    expect(t.monitors[0]?.killed).toBe(true);
  });

  it("rescans after a udev event, once the settle time has passed", async () => {
    const t = await setup();
    await t.start();
    t.events.length = 0;
    await unplugCp2102(t.sys);
    const log = await readFile(join(FIXTURE, "udevadm-monitor.txt"), "utf8");
    t.monitors[0]?.stdout.write(log.slice(0, log.indexOf("UDEV  [8131")));
    await vi.waitFor(() => expect(t.clock.pending).toBeGreaterThan(1));
    expect(t.events).toEqual([]);
    t.clock.advance(SETTLE_MS);
    await vi.waitFor(() => expect(summary(t.events)).toEqual(["removed 1-2.1:3 /dev/ttyUSB0"]));

    await plugCp2102At4(t.sys, join(FIXTURE, "sys"));
    t.monitors[0]?.stdout.write(log.slice(log.indexOf("UDEV  [8131")));
    await vi.waitFor(() => expect(t.clock.pending).toBeGreaterThan(1));
    t.clock.advance(SETTLE_MS);
    await vi.waitFor(() => expect(summary(t.events).at(-1)).toBe("added 1-2.1:4 /dev/ttyUSB0"));
    await t.source.stop();
  });

  it("finds a change no udev event reported with the periodic rescan", async () => {
    const t = await setup();
    await t.start();
    t.events.length = 0;
    await unplugCp2102(t.sys);
    t.clock.advance(SYSFS_RESCAN_INTERVAL_MS - 1);
    expect(t.events).toEqual([]);
    t.clock.advance(1);
    await vi.waitFor(() => expect(summary(t.events)).toEqual(["removed 1-2.1:3 /dev/ttyUSB0"]));
    await t.source.stop();
  });

  it("restarts udevadm when it exits, with a growing delay, and rescans afterwards", async () => {
    const t = await setup();
    await t.start();
    t.monitors[0]?.emit("exit", 1, null);
    expect(t.logger.lines.at(-1)?.message).toBe("udevadm monitor exited with code 1; restarting it in 1 s");
    t.clock.advance(UDEVADM_RESTART_MIN_MS);
    expect(t.monitors).toHaveLength(2);
    t.monitors[1]?.emit("exit", null, "SIGKILL");
    expect(t.logger.lines.at(-1)?.message).toBe("udevadm monitor exited on SIGKILL; restarting it in 2 s");
    t.clock.advance(2 * UDEVADM_RESTART_MIN_MS);
    expect(t.monitors).toHaveLength(3);
    await t.source.stop();
  });

  it("keeps scanning sysfs when udevadm is not installed", async () => {
    let monitor: FakeMonitor | undefined;
    const t = await setup({
      spawnMonitor: () => {
        monitor = new FakeMonitor();
        const m = monitor;
        queueMicrotask(() => m.emit("error", Object.assign(new Error("spawn udevadm ENOENT"), { code: "ENOENT" })));
        return m as unknown as MonitorProcess;
      },
    });
    await t.start();
    expect(t.logger.lines.map((l) => l.message)).toContain(
      "udevadm not found: hotplug events are off, and devices are found by the sysfs scan every 30 s instead",
    );
    t.events.length = 0;
    await unplugCp2102(t.sys);
    t.clock.advance(SYSFS_RESCAN_INTERVAL_MS);
    await vi.waitFor(() => expect(summary(t.events)).toEqual(["removed 1-2.1:3 /dev/ttyUSB0"]));
    expect(monitor).toBeDefined();
    await t.source.stop();
  });

  it("logs what udevadm writes to stderr", async () => {
    const t = await setup();
    await t.start();
    t.monitors[0]?.stderr.write("Failed to receive uevent message: No buffer space available\n");
    await vi.waitFor(() =>
      expect(t.logger.lines.at(-1)).toEqual({
        level: "warn",
        message: "udevadm: Failed to receive uevent message: No buffer space available",
      }),
    );
    await t.source.stop();
  });

  it("reports everything present again when it is started after a stop", async () => {
    const t = await setup();
    await t.start();
    await t.source.stop();
    const again: SourceEvent[] = [];
    await t.source.start((e) => again.push(e));
    expect(summary(again)).toEqual(summary(t.events));
    expect(t.monitors).toHaveLength(2);
    await t.source.stop();
  });

  it("runs a scan asked for during one whose read failed", async () => {
    const t = await setup();
    let calls = 0;
    let release: () => void = () => {};
    const source = new LinuxDeviceSource({
      sysRoot: t.sys,
      clock: t.clock,
      logger: t.logger,
      spawnMonitor: () => new FakeMonitor() as unknown as MonitorProcess,
      read: async (root) => {
        calls++;
        if (calls === 2) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          throw new Error("EIO");
        }
        return readSysfs(root);
      },
    });
    const events: SourceEvent[] = [];
    await source.start((e) => events.push(e));
    events.length = 0;
    const failing = source.scan();
    await vi.waitFor(() => expect(calls).toBe(2));
    await unplugCp2102(t.sys);
    void source.scan();
    release();
    // The scan asked for during the failed read read sysfs, so the topology is current.
    expect(await failing).toBe(true);
    expect(calls).toBe(3);
    expect(summary(events)).toEqual(["removed 1-2.1:3 /dev/ttyUSB0"]);
    expect(t.logger.lines.some((l) => l.level === "error" && l.message === `sysfs scan of ${t.sys} failed:`)).toBe(
      true,
    );
    await source.stop();
  });

  it("resolves a scan whose read failed to false, and one that read sysfs to true", async () => {
    const t = await setup();
    let fail = false;
    const source = new LinuxDeviceSource({
      sysRoot: t.sys,
      clock: t.clock,
      logger: t.logger,
      spawnMonitor: () => new FakeMonitor() as unknown as MonitorProcess,
      read: async (root) => {
        if (fail) throw new Error("EIO");
        return readSysfs(root);
      },
    });
    await source.start(() => {});
    expect(await source.scan()).toBe(true);
    fail = true;
    expect(await source.scan()).toBe(false);
    await source.stop();
    fail = false;
    expect(await source.scan()).toBe(false);
  });

  it("delivers nothing after stop", async () => {
    const t = await setup();
    await t.start();
    await t.source.stop();
    t.events.length = 0;
    await unplugCp2102(t.sys);
    t.clock.advance(SYSFS_RESCAN_INTERVAL_MS);
    expect(t.clock.pending).toBe(0);
    await t.source.scan();
    expect(t.events).toEqual([]);
  });
});
