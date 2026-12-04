// Shared helpers of the server tests: a running server in a temporary data directory, boards inserted the way the
// board registry (plan U6) will, and a logger that keeps what the server logged.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BoardStatus } from "@boardyard/shared";
import { afterEach } from "vitest";
import type { Principal, PrincipalResolver } from "../src/auth/principal.ts";
import { loadConfig } from "../src/config.ts";
import type { Repository } from "../src/db/repository.ts";
import { board, boardInterface, boardSettings, hub, slot } from "../src/db/schema.ts";
import { resetOnlyCleanup } from "../src/leases/cleanup.ts";
import type { Logger } from "../src/log.ts";
import { type RunningServer, type StartOptions, startServer } from "../src/main.ts";
import { tempDir } from "./db/helpers.ts";

/** A logger that keeps every line. */
export class MemoryLogger implements Logger {
  readonly lines: { level: "info" | "warn" | "error"; message: string; error?: unknown }[] = [];

  info(message: string): void {
    this.lines.push({ level: "info", message });
  }

  warn(message: string): void {
    this.lines.push({ level: "warn", message });
  }

  error(message: string, error?: unknown): void {
    this.lines.push({ level: "error", message, error });
  }
}

const running: RunningServer[] = [];
afterEach(async () => {
  for (const server of running.splice(0)) await server.close();
});

/**
 * The caller of every request to a test server that does not test authentication: one agent token named
 * `development` with owner scope too, so tests of other features reach agent and owner routes without credentials.
 */
export const TEST_PRINCIPAL: Principal = Object.freeze<Principal>({
  kind: "token",
  owner: { kind: "token", name: "development" },
  scopes: new Set(["agent", "owner"] as const),
});

export const testResolver: PrincipalResolver = () => TEST_PRINCIPAL;

/** The version check's `fetch` in test servers: no network, so no test asks GitHub. */
export const offlineFetch: typeof fetch = () => Promise.reject(new TypeError("fetch failed: tests are offline"));

/** Host readings of test servers: a disk far from full and no temperature sensor, whatever the machine reads. */
export const QUIET_HOST = {
  diskUsage: async () => ({ usedPercent: 10, freeBytes: 9_000_000_000, totalBytes: 10_000_000_000 }),
  temperature: async () => null,
};

/** A timesync directory whose clock has synchronized: it holds the `synchronized` file. */
export function synchronizedTimesyncDir(): string {
  const dir = tempDir("boardyard-timesync-");
  writeFileSync(join(dir, "synchronized"), "");
  return dir;
}

/**
 * A server on 127.0.0.1 whose every caller is TEST_PRINCIPAL (`realAuth` keeps Better Auth's sessions and tokens
 * instead), on a free port unless `port` names one, in a temporary data directory (or
 * `dataDir`, to start it again on the same state), closed after the test. Its cleanup is the reset-only stand-in
 * unless `pipeline` is set or a `cleanup` is given, so tests of other features need no idle firmware and no
 * heartbeat. Its clock counts as synchronized unless `timesyncDir` names another directory.
 */
export async function startTestServer(
  options: Omit<StartOptions, "logger"> & {
    dataDir?: string;
    pipeline?: boolean;
    timesyncDir?: string;
    port?: number;
    realAuth?: boolean;
    /** More BOARDYARD_* variables, e.g. BOARDYARD_TRUSTED_PROXY. */
    env?: Record<string, string>;
  } = {},
) {
  const dataDir = options.dataDir ?? tempDir("boardyard-srv-");
  const logger = new MemoryLogger();
  const config = loadConfig({
    ...options.env,
    BOARDYARD_DATA_DIR: dataDir,
    BOARDYARD_HOST: "127.0.0.1",
    BOARDYARD_PORT: String(options.port ?? 0),
    BOARDYARD_TIMESYNC_DIR: options.timesyncDir ?? synchronizedTimesyncDir(),
  });
  const { pipeline, timesyncDir: _timesyncDir, port: _port, realAuth, env: _env, ...rest } = options;
  const cleanup = rest.cleanup ?? (pipeline === true ? undefined : resetOnlyCleanup());
  const resolve = rest.resolve ?? (realAuth === true ? undefined : testResolver);
  const server = await startServer(config, {
    fetch: offlineFetch,
    hostReadings: QUIET_HOST,
    ...rest,
    ...(cleanup === undefined ? {} : { cleanup }),
    ...(resolve === undefined ? {} : { resolve }),
    logger,
  });
  running.push(server);
  return { server, config, logger, dataDir };
}

/** Inserts a free ESP32-C6 (or what `spec` says) on hub 1-2, port `port`. */
export function insertBoard(repo: Repository, spec: { id: string; port: number; status?: BoardStatus }): void {
  const now = new Date("2026-11-27T10:00:00Z");
  repo.db.insert(hub).values({ path: "1-2", vid: "0bda", pid: "5411", firstSeenAt: now }).onConflictDoNothing().run();
  const slotId = `1-2:${spec.port}`;
  repo.db.insert(slot).values({ id: slotId, hubPath: "1-2", port: spec.port, firstSeenAt: now }).run();
  repo.db
    .insert(board)
    .values({
      id: spec.id,
      family: "esp",
      chip: "esp32c6",
      fingerprintKind: "mac",
      fingerprintValue: `mac-${spec.id}`,
      status: spec.status ?? "free",
      recoverable: true,
      lastSlotId: slotId,
      firstSeenAt: now,
      lastSeenAt: now,
    })
    .run();
  repo.db
    .insert(boardSettings)
    .values({ boardId: spec.id, tags: ["psram"], updatedAt: now })
    .run();
  repo.db
    .insert(boardInterface)
    .values({ boardId: spec.id, type: "uart", slotId, vid: "10c4", pid: "ea60", lastSeenAt: now })
    .run();
}

/** Polls `check` until it returns true, for state that changes after a cleanup promise settles. */
export async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
