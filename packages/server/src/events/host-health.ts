// Host health (plan U28, R27): the use of the data partition and the Raspberry Pi's temperature, read every minute
// and compared with the owner's thresholds in the host settings; passing one stores a `server.host_health`
// notification. Documented in docs/features/api-technical.md.

import { readFile, statfs } from "node:fs/promises";
import {
  HOST_SETTING_DEFAULTS,
  HOST_THRESHOLD_BOUNDS,
  type HostSettings,
  type HostSettingsUpdate,
} from "@boardyard/shared";
import type { Clock, TimeoutHandle } from "../clock.ts";
import type { Queryable, Repository } from "../db/repository.ts";
import type { Scheduler } from "../leases/scheduler.ts";
import { consoleLogger, type Logger } from "../log.ts";

/** How often the host is read. */
export const HOST_CHECK_INTERVAL_MS = 60_000;

/** Where Linux shows the SoC's temperature in millidegrees Celsius; the container sees the host's sysfs. */
export const THERMAL_ZONE_PATH = "/sys/class/thermal/thermal_zone0/temp";

/**
 * How far a reading must fall below its threshold before passing it again stores a new notification: 5 points of
 * disk use, 5 degrees. A reading that hovers at the threshold does not notify every minute.
 */
export const HOST_HYSTERESIS = { disk: 5, temperature: 5 } as const;

/** The `setting` keys of the host settings. */
export const HOST_SETTING_KEYS: Record<keyof HostSettings, string> = {
  diskUsagePercent: "host.diskUsagePercent",
  temperatureCelsius: "host.temperatureCelsius",
  versionCheck: "versionCheck.enabled",
};

/** The host settings in force: the stored ones, or HOST_SETTING_DEFAULTS where none (or no valid one) is stored. */
export function readHostSettings(repo: Repository, q: Queryable = repo.db): HostSettings {
  const threshold = (key: keyof typeof HOST_THRESHOLD_BOUNDS) => {
    const value = repo.getSetting(HOST_SETTING_KEYS[key], q);
    const { min, max } = HOST_THRESHOLD_BOUNDS[key];
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
      ? value
      : HOST_SETTING_DEFAULTS[key];
  };
  const versionCheck = repo.getSetting(HOST_SETTING_KEYS.versionCheck, q);
  return {
    diskUsagePercent: threshold("diskUsagePercent"),
    temperatureCelsius: threshold("temperatureCelsius"),
    versionCheck: typeof versionCheck === "boolean" ? versionCheck : HOST_SETTING_DEFAULTS.versionCheck,
  };
}

/** Stores the changed host settings in one command. */
export function updateHostSettings(scheduler: Scheduler, changes: HostSettingsUpdate): void {
  const repo = scheduler.repo;
  scheduler.run("updateHostSettings", (ctx) => {
    for (const [key, value] of Object.entries(changes) as [keyof HostSettings, number | boolean | undefined][]) {
      if (value !== undefined) repo.setSetting(HOST_SETTING_KEYS[key], value, ctx.now, ctx.tx);
    }
  });
}

export type DiskUsage = { usedPercent: number; freeBytes: number; totalBytes: number };

const oneDecimal = (value: number) => Math.round(value * 10) / 10;

/**
 * The use of the file system of `path`, as `df` counts it: used blocks over used plus those available to
 * unprivileged users, so the blocks reserved for root count as unavailable.
 */
export async function diskUsageOf(path: string): Promise<DiskUsage> {
  const stats = await statfs(path);
  const used = (stats.blocks - stats.bfree) * stats.bsize;
  const free = stats.bavail * stats.bsize;
  return {
    usedPercent: used + free === 0 ? 0 : oneDecimal((used / (used + free)) * 100),
    freeBytes: free,
    totalBytes: stats.blocks * stats.bsize,
  };
}

/** The temperature in `path` (millidegrees Celsius) in degrees, or null where there is no such sensor. */
export async function readTemperature(path = THERMAL_ZONE_PATH): Promise<number | null> {
  try {
    const value = Number((await readFile(path, "utf8")).trim());
    return Number.isFinite(value) ? oneDecimal(value / 1000) : null;
  } catch {
    return null;
  }
}

export type HostReading = { disk: DiskUsage | null; temperature: number | null };

export type HostHealthOptions = {
  scheduler: Scheduler;
  clock: Clock;
  /** The data directory, on the data partition. */
  dataDir: string;
  logger?: Logger;
  /** Replace the readers in tests. */
  diskUsage?: (path: string) => Promise<DiskUsage>;
  temperature?: () => Promise<number | null>;
  intervalMs?: number;
};

/**
 * Reads the host every HOST_CHECK_INTERVAL_MS and stores a `server.host_health` notification (level `warning`)
 * when a reading reaches its threshold. Once notified, a reading notifies again only after it fell HOST_HYSTERESIS
 * below the threshold, or once the owner changed the threshold; a restart forgets that, and the hour of
 * notifications.ts folds the repeat into the unread notification.
 */
export class HostHealth {
  readonly #options: HostHealthOptions;
  readonly #logger: Logger;
  readonly #diskUsage: (path: string) => Promise<DiskUsage>;
  readonly #temperature: () => Promise<number | null>;
  /** The threshold each reading last notified at, or null while it may notify. */
  readonly #notifiedAt: { disk: number | null; temperature: number | null } = { disk: null, temperature: null };
  #timer: TimeoutHandle | undefined;
  #running = false;
  #stopped = false;
  #diskFailed = false;

  constructor(options: HostHealthOptions) {
    this.#options = options;
    this.#logger = options.logger ?? consoleLogger;
    this.#diskUsage = options.diskUsage ?? diskUsageOf;
    this.#temperature = options.temperature ?? (() => readTemperature());
  }

  /** Reads the host now and then every interval, until `stop`. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    void this.#tick();
  }

  stop(): void {
    this.#running = false;
    this.#stopped = true;
    if (this.#timer !== undefined) this.#options.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** What the host reads now; a reading that fails is null. */
  async read(): Promise<HostReading> {
    const [disk, temperature] = await Promise.all([
      this.#diskUsage(this.#options.dataDir).then(
        (usage) => {
          this.#diskFailed = false;
          return usage;
        },
        (error: unknown) => {
          // Logged once until a reading works again: a broken mount would otherwise log every minute.
          if (!this.#diskFailed) this.#logger.error("host health: the data partition could not be read", error);
          this.#diskFailed = true;
          return null;
        },
      ),
      this.#temperature().catch(() => null),
    ]);
    return { disk, temperature };
  }

  /** Reads the host once and stores the notifications its readings call for. */
  async check(): Promise<void> {
    const { disk, temperature } = await this.read();
    // A reading that ends after a shutdown stores nothing: the database may be closed.
    if (this.#stopped) return;
    const settings = readHostSettings(this.#options.scheduler.repo);
    if (disk !== null) {
      this.#compare("disk", disk.usedPercent, settings.diskUsagePercent, (value, threshold) => {
        return `The data partition is ${value}% full (threshold ${threshold}%); free space for the database and the session logs.`;
      });
    }
    if (temperature !== null) {
      this.#compare("temperature", temperature, settings.temperatureCelsius, (value, threshold) => {
        return `The Raspberry Pi is at ${value} °C (threshold ${threshold} °C); check its cooling.`;
      });
    }
  }

  #compare(
    kind: "disk" | "temperature",
    value: number,
    threshold: number,
    message: (value: number, threshold: number) => string,
  ): void {
    // A threshold the owner changed since the notification starts over: a reading above the new one notifies.
    if (this.#notifiedAt[kind] !== null && this.#notifiedAt[kind] !== threshold) this.#notifiedAt[kind] = null;
    if (this.#notifiedAt[kind] !== null) {
      if (value < threshold - HOST_HYSTERESIS[kind]) this.#notifiedAt[kind] = null;
      return;
    }
    if (value < threshold) return;
    this.#notifiedAt[kind] = threshold;
    this.#options.scheduler.run("hostHealth", (ctx) =>
      ctx.emit({
        type: "server.host_health",
        level: "warning",
        notification: true,
        data: { kind, value, threshold, message: message(value, threshold) },
      }),
    );
  }

  async #tick(): Promise<void> {
    try {
      await this.check();
    } catch (error) {
      this.#logger.error("host health:", error);
    }
    if (!this.#running) return;
    this.#timer = this.#options.clock.setTimeout(() => {
      this.#timer = undefined;
      void this.#tick();
    }, this.#options.intervalMs ?? HOST_CHECK_INTERVAL_MS);
  }
}
