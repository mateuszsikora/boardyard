// The version check (plan U28, R27): at most once a day the server asks GitHub Releases for the newest release of
// boardyard, and stores one `server.new_version` notification for each release newer than itself. The owner turns
// it off in the host settings. Documented in docs/features/api-technical.md.

import { compareVersions, isSemver } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Clock, TimeoutHandle } from "../clock.ts";
import { setting } from "../db/schema.ts";
import type { Scheduler } from "../leases/scheduler.ts";
import { consoleLogger, type Logger } from "../log.ts";
import { readHostSettings } from "./host-health.ts";

/**
 * The releases of the repository, newest first. Not `/releases/latest`: a `0.x` release is published as a GitHub
 * prerelease (docs/guides/development.md, "Releases"), which `/releases/latest` never returns.
 */
export const RELEASES_URL = "https://api.github.com/repos/mateuszsikora/boardyard/releases?per_page=20";

/** At most one check a day. */
export const VERSION_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The first check after a start waits this long at least, so a server that restarts in a loop asks rarely. */
export const VERSION_CHECK_FIRST_DELAY_MS = 60_000;

/** A request that has not answered after this long has failed. */
export const VERSION_CHECK_TIMEOUT_MS = 15_000;

/** The `setting` keys of the check's own state. */
export const VERSION_CHECK_KEYS = {
  /** When the last check started (ISO), answered or not: the next one waits a day from it. */
  checkedAt: "versionCheck.checkedAt",
  /** When the last check answered (ISO), and the newest release it found. */
  answeredAt: "versionCheck.answeredAt",
  latest: "versionCheck.latest",
  /** The last version a notification was stored for, so each release is announced once. */
  notified: "versionCheck.notified",
} as const;

const ReleasesSchema = z.array(
  z.object({ tag_name: z.string(), html_url: z.string(), draft: z.boolean().optional() }).loose(),
);

/** What the check reads of GitHub's answer: the newest release, or null when there is none. */
export type Release = { version: string; url: string };

/**
 * The newest release in a GitHub Releases answer: tags `v<semver>` or `<semver>`, no drafts, and no semantic
 * prerelease (`1.0.0-rc.1`) unless `current` is one itself. Throws when the answer is not a release list.
 */
export function newestRelease(body: unknown, current: string): Release | null {
  const withPrereleases = isSemver(current) && current.includes("-");
  let newest: Release | null = null;
  for (const release of ReleasesSchema.parse(body)) {
    const version = release.tag_name.replace(/^v/, "");
    // The UI opens the release's page: one that is not on https is no release this check reports.
    if (release.draft === true || !isSemver(version) || !release.html_url.startsWith("https://")) continue;
    if (version.split("+")[0]?.includes("-") && !withPrereleases) continue;
    if (newest === null || compareVersions(version, newest.version) > 0) newest = { version, url: release.html_url };
  }
  return newest;
}

export type VersionCheckOptions = {
  scheduler: Scheduler;
  clock: Clock;
  /** The version this server runs. */
  current: string;
  /** `fetch` by default; tests pass a fake. */
  fetch?: typeof fetch;
  logger?: Logger;
  url?: string;
};

/** What one check did. */
export type VersionCheckResult = "disabled" | "unversioned" | "failed" | "current" | "notified" | "stopped";

/**
 * Asks GitHub Releases once a day, from VERSION_CHECK_FIRST_DELAY_MS after the start (or a day after the last check
 * of an earlier run, whichever is later), and stores a `server.new_version` notification (level `info`) the first
 * time a release newer than `current` appears. A server that does not run a semantic version (`dev`) never
 * notifies and makes no request. While the host settings turn the check off, no request is made. A check that fails (no internet, an
 * answer that is not a release list) stores nothing and logs one warning until a check answers again.
 */
export class VersionCheck {
  readonly #options: VersionCheckOptions;
  readonly #fetch: typeof fetch;
  readonly #logger: Logger;
  #timer: TimeoutHandle | undefined;
  #running = false;
  #stopped = false;
  #failing = false;

  constructor(options: VersionCheckOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#logger = options.logger ?? consoleLogger;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#arm();
  }

  stop(): void {
    this.#running = false;
    this.#stopped = true;
    if (this.#timer !== undefined) this.#options.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /**
   * Arms the next check again from the stored time of the last one, after the owner turned the check on: a day
   * after the last check, at the earliest VERSION_CHECK_FIRST_DELAY_MS from now.
   */
  rearm(): void {
    if (!this.#running) return;
    if (this.#timer !== undefined) this.#options.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#arm();
  }

  /** The newest release the last answered check found, and when it answered. */
  latest(): { version: string | null; answeredAt: string | null } {
    const repo = this.#options.scheduler.repo;
    const version = repo.getSetting(VERSION_CHECK_KEYS.latest);
    const answeredAt = repo.getSetting(VERSION_CHECK_KEYS.answeredAt);
    return {
      version: typeof version === "string" ? version : null,
      answeredAt: typeof answeredAt === "string" ? answeredAt : null,
    };
  }

  #arm(): void {
    const { clock, scheduler } = this.#options;
    const last = scheduler.repo.getSetting(VERSION_CHECK_KEYS.checkedAt);
    const since = typeof last === "string" ? clock.now().getTime() - Date.parse(last) : Number.NaN;
    // A last check "in the future" (the clock was wrong then or is now) waits a day at most.
    const wait = Number.isFinite(since) ? Math.min(VERSION_CHECK_INTERVAL_MS, VERSION_CHECK_INTERVAL_MS - since) : 0;
    this.#schedule(Math.max(VERSION_CHECK_FIRST_DELAY_MS, wait));
  }

  /** Checks in `ms`, then every VERSION_CHECK_INTERVAL_MS. */
  #schedule(ms: number): void {
    this.#timer = this.#options.clock.setTimeout(() => {
      this.#timer = undefined;
      void this.check()
        .catch((error: unknown) => this.#logger.error("version check:", error))
        .finally(() => {
          if (this.#running && this.#timer === undefined) this.#schedule(VERSION_CHECK_INTERVAL_MS);
        });
    }, ms);
  }

  /** Checks once now, unless the host settings turn the check off. */
  async check(): Promise<VersionCheckResult> {
    const { scheduler, clock, current } = this.#options;
    const repo = scheduler.repo;
    if (this.#stopped) return "stopped";
    if (!readHostSettings(repo).versionCheck) return "disabled";
    // A server that runs no release (`dev`) would never notify: it does not ask.
    if (!isSemver(current)) return "unversioned";
    scheduler.run("versionCheckStarted", (ctx) =>
      repo.setSetting(VERSION_CHECK_KEYS.checkedAt, ctx.now.toISOString(), ctx.now, ctx.tx),
    );
    let release: Release | null;
    try {
      const response = await this.#fetch(this.#options.url ?? RELEASES_URL, {
        headers: { accept: "application/vnd.github+json", "user-agent": `boardyard/${current}` },
        signal: AbortSignal.timeout(VERSION_CHECK_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      release = newestRelease(await response.json(), current);
    } catch (error) {
      if (!this.#failing) {
        const why = error instanceof Error ? error.message : String(error);
        this.#logger.warn(`version check: no answer from GitHub Releases (${why}); trying again in a day.`);
      }
      this.#failing = true;
      return "failed";
    }
    this.#failing = false;
    // An answer that arrives after a shutdown stores nothing: the database may be closed.
    if (this.#stopped) return "stopped";
    const newer = release !== null && compareVersions(release.version, current) > 0;
    const notify = newer && repo.getSetting(VERSION_CHECK_KEYS.notified) !== release?.version;
    scheduler.run("versionCheckAnswered", (ctx) => {
      repo.setSetting(VERSION_CHECK_KEYS.answeredAt, clock.now().toISOString(), ctx.now, ctx.tx);
      // An answer without a release clears an older finding, so the Settings view says it found none.
      if (release !== null) repo.setSetting(VERSION_CHECK_KEYS.latest, release.version, ctx.now, ctx.tx);
      else ctx.tx.delete(setting).where(eq(setting.key, VERSION_CHECK_KEYS.latest)).run();
      if (!notify || release === null) return;
      repo.setSetting(VERSION_CHECK_KEYS.notified, release.version, ctx.now, ctx.tx);
      ctx.emit({
        type: "server.new_version",
        notification: true,
        data: {
          version: release.version,
          current,
          url: release.url,
          message: `boardyard ${release.version} is available; this server runs ${current}.`,
        },
      });
    });
    return notify ? "notified" : "current";
  }
}
