// The production device source (plan U5, KTD5): sysfs is scanned at startup, after every hotplug event that
// `udevadm monitor` reports for the tty and usb subsystems, and every SYSFS_RESCAN_INTERVAL_MS to catch events
// that were missed; each scan goes through the TopologyTracker, so every path produces the same events. udevadm
// runs as a supervised child process and is restarted when it exits. Documented in
// docs/features/boards-technical.md.

import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { type Clock, systemClock, type TimeoutHandle } from "../clock.ts";
import { consoleLogger, type Logger } from "../log.ts";
import { type DeviceSource, deliver, type SourceListener, TopologyTracker } from "./source.ts";
import { readSysfs, SYSFS_ROOT } from "./sysfs.ts";
import type { Topology, UsbSnapshot } from "./topology.ts";

/** `udevadm` arguments: events after udev's rules ran, with their properties, for ttys and USB devices only. */
export const UDEVADM_MONITOR_ARGS = [
  "monitor",
  "--udev",
  "--property",
  "--subsystem-match=tty",
  "--subsystem-match=usb",
] as const;

/** Full sysfs scan interval, for events udevadm missed or never saw (while it was restarting). */
export const SYSFS_RESCAN_INTERVAL_MS = 30_000;

/** Wait after a hotplug event before scanning, so the events of one plug-in (device, interfaces, tty) need one scan. */
export const SETTLE_MS = 100;

/** First delay before restarting an exited udevadm; doubles up to UDEVADM_RESTART_MAX_MS. */
export const UDEVADM_RESTART_MIN_MS = 1_000;
export const UDEVADM_RESTART_MAX_MS = 30_000;

/** The udevadm child as the source uses it; tests pass a fake. */
export type MonitorProcess = Pick<ChildProcessByStdio<null, Readable, Readable>, "stdout" | "stderr" | "once" | "kill">;

export type LinuxDeviceSourceOptions = {
  /** Where sysfs is mounted; default `/sys`. */
  sysRoot?: string;
  logger?: Logger;
  clock?: Clock;
  /** Starts `udevadm monitor`; default spawns `udevadm` with UDEVADM_MONITOR_ARGS. */
  spawnMonitor?: () => MonitorProcess;
  /** Default SYSFS_RESCAN_INTERVAL_MS. */
  rescanIntervalMs?: number;
  /** Default SETTLE_MS. */
  settleMs?: number;
  /** Reads a snapshot; default `readSysfs(sysRoot)`. */
  read?: (sysRoot: string) => Promise<UsbSnapshot>;
};

/** One event of `udevadm monitor --property`: its `ACTION`, `DEVPATH`, `SUBSYSTEM` and every other property. */
export type UdevEvent = { action: string; devpath: string; subsystem: string; properties: Record<string, string> };

/**
 * Splits the output of `udevadm monitor --property` into events. Each event is a header line
 * (`UDEV  [<time>] <action> <devpath> (<subsystem>)`), then one `KEY=value` line per property, then an empty
 * line; the banner udevadm prints first has no properties and is skipped.
 */
export class UdevMonitorParser {
  #rest = "";
  #properties: Record<string, string> = {};

  /** Feeds a chunk of output; returns the events it completed. */
  push(chunk: string): UdevEvent[] {
    const lines = (this.#rest + chunk).split("\n");
    this.#rest = lines.pop() ?? "";
    const events: UdevEvent[] = [];
    for (const raw of lines) {
      const line = raw.replace(/\r$/, "");
      if (line === "") {
        const p = this.#properties;
        this.#properties = {};
        if (p.ACTION !== undefined && p.DEVPATH !== undefined) {
          events.push({ action: p.ACTION, devpath: p.DEVPATH, subsystem: p.SUBSYSTEM ?? "", properties: p });
        }
        continue;
      }
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (match !== null) this.#properties[match[1] as string] = match[2] as string;
    }
    return events;
  }
}

const defaultSpawn = (): MonitorProcess =>
  spawn("udevadm", UDEVADM_MONITOR_ARGS, { stdio: ["ignore", "pipe", "pipe"] });

export class LinuxDeviceSource implements DeviceSource {
  readonly #sysRoot: string;
  readonly #logger: Logger;
  readonly #clock: Clock;
  readonly #spawnMonitor: () => MonitorProcess;
  readonly #rescanIntervalMs: number;
  readonly #settleMs: number;
  readonly #read: (sysRoot: string) => Promise<UsbSnapshot>;
  readonly #tracker: TopologyTracker;
  #listener: SourceListener | undefined;
  #running = false;
  #monitor: MonitorProcess | undefined;
  #restartDelay = UDEVADM_RESTART_MIN_MS;
  #restartTimer: TimeoutHandle | undefined;
  #settleTimer: TimeoutHandle | undefined;
  #rescanTimer: TimeoutHandle | undefined;
  #scanning: Promise<boolean> | undefined;
  #rescanRequested = false;

  constructor(options: LinuxDeviceSourceOptions = {}) {
    this.#sysRoot = options.sysRoot ?? SYSFS_ROOT;
    this.#logger = options.logger ?? consoleLogger;
    this.#clock = options.clock ?? systemClock;
    this.#spawnMonitor = options.spawnMonitor ?? defaultSpawn;
    this.#rescanIntervalMs = options.rescanIntervalMs ?? SYSFS_RESCAN_INTERVAL_MS;
    this.#settleMs = options.settleMs ?? SETTLE_MS;
    this.#read = options.read ?? readSysfs;
    this.#tracker = new TopologyTracker(this.#logger);
  }

  get topology(): Topology {
    return this.#tracker.topology;
  }

  async start(listener: SourceListener): Promise<void> {
    if (this.#running) throw new Error("LinuxDeviceSource: already started");
    // A scan of an earlier run that is still going must not deliver to this listener.
    await this.#scanning;
    if (this.#running) throw new Error("LinuxDeviceSource: already started");
    this.#running = true;
    this.#listener = listener;
    this.#tracker.reset();
    this.#restartDelay = UDEVADM_RESTART_MIN_MS;
    this.#rescanRequested = false;
    // The monitor first, so nothing that happens during the first scan is missed: its events only trigger a rescan.
    this.#startMonitor();
    await this.scan();
    this.#armRescan();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#listener = undefined;
    for (const timer of [this.#restartTimer, this.#settleTimer, this.#rescanTimer]) {
      if (timer !== undefined) this.#clock.clearTimeout(timer);
    }
    this.#restartTimer = this.#settleTimer = this.#rescanTimer = undefined;
    const monitor = this.#monitor;
    this.#monitor = undefined;
    monitor?.kill();
    await this.#scanning;
  }

  /**
   * Scans sysfs and delivers the events since the last scan. A scan asked for while one runs makes that one run
   * again when it ends, so the last scan always starts after the last request. Resolves when that scan is done:
   * true when it read sysfs and delivered its events, false when the read failed or the source was stopped.
   */
  scan(): Promise<boolean> {
    if (this.#scanning !== undefined) {
      this.#rescanRequested = true;
      return this.#scanning;
    }
    this.#scanning = (async () => {
      let delivered = false;
      do {
        this.#rescanRequested = false;
        delivered = false;
        let snapshot: UsbSnapshot;
        try {
          snapshot = await this.#read(this.#sysRoot);
        } catch (error) {
          this.#logger.error(`sysfs scan of ${this.#sysRoot} failed:`, error);
          // A scan asked for during this one still runs; otherwise the periodic scan tries again.
          continue;
        }
        const listener = this.#listener;
        if (!this.#running || listener === undefined) return false;
        deliver(this.#tracker.apply(snapshot), listener, this.#logger);
        delivered = true;
      } while (this.#rescanRequested && this.#running);
      return delivered;
    })().finally(() => {
      this.#scanning = undefined;
    });
    return this.#scanning;
  }

  #requestScan(): void {
    if (!this.#running || this.#settleTimer !== undefined) return;
    this.#settleTimer = this.#clock.setTimeout(() => {
      this.#settleTimer = undefined;
      void this.scan();
    }, this.#settleMs);
  }

  #armRescan(): void {
    if (!this.#running) return;
    this.#rescanTimer = this.#clock.setTimeout(() => {
      this.#rescanTimer = undefined;
      void this.scan().finally(() => this.#armRescan());
    }, this.#rescanIntervalMs);
  }

  #startMonitor(): void {
    let monitor: MonitorProcess;
    try {
      monitor = this.#spawnMonitor();
    } catch (error) {
      this.#monitorFailed(error);
      return;
    }
    this.#monitor = monitor;
    const parser = new UdevMonitorParser();
    monitor.stdout.setEncoding("utf8");
    monitor.stdout.on("data", (chunk: string) => {
      const events = parser.push(chunk);
      if (events.length === 0) return;
      this.#restartDelay = UDEVADM_RESTART_MIN_MS;
      this.#requestScan();
    });
    monitor.stderr.setEncoding("utf8");
    monitor.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) if (line.trim() !== "") this.#logger.warn(`udevadm: ${line.trim()}`);
    });
    monitor.once("error", (error) => {
      if (this.#monitor === monitor) this.#monitorFailed(error);
    });
    monitor.once("exit", (code, signal) => {
      if (this.#monitor !== monitor) return;
      this.#monitor = undefined;
      if (!this.#running) return;
      const how = signal === null ? `with code ${code}` : `on ${signal}`;
      this.#restartLater(`udevadm monitor exited ${how}`);
    });
  }

  #monitorFailed(error: unknown): void {
    this.#monitor = undefined;
    if (!this.#running) return;
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      this.#logger.warn(
        `udevadm not found: hotplug events are off, and devices are found by the sysfs scan every ` +
          `${this.#rescanIntervalMs / 1000} s instead`,
      );
      return;
    }
    this.#restartLater(`udevadm monitor failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  #restartLater(why: string): void {
    const delay = this.#restartDelay;
    this.#restartDelay = Math.min(delay * 2, UDEVADM_RESTART_MAX_MS);
    this.#logger.warn(`${why}; restarting it in ${delay / 1000} s`);
    this.#restartTimer = this.#clock.setTimeout(() => {
      this.#restartTimer = undefined;
      if (!this.#running) return;
      this.#startMonitor();
      // Whatever happened while no monitor ran.
      this.#requestScan();
    }, delay);
  }
}
