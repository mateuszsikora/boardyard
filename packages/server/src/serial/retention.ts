// Session log retention and disk usage (plan U30). Documented in docs/features/serial-logs-technical.md.

import { rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { eq } from "drizzle-orm";
import type { Repository } from "../db/repository.ts";
import { lease, logSegment } from "../db/schema.ts";
import { consoleLogger, type Logger } from "../log.ts";
import { DISK_FLOOR_BYTES, DISK_RESUME_MARGIN_BYTES, freeBytesOf } from "./disk-guard.ts";

const DAY_MS = 86_400_000;
/** The defaults of the `logs.*` settings; `longLeaseMaxBytes` caps one board's log in a long lease (plan U27). */
const DEFAULT_LIMITS = { maxAgeDays: 30, maxBytes: 2_000_000_000, longLeaseMaxBytes: 1_000_000_000 };

export function retentionLimits(repo: Repository) {
  function limit(key: keyof typeof DEFAULT_LIMITS) {
    const value = repo.getSetting(`logs.${key}`);
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_LIMITS[key];
  }
  return {
    maxAgeDays: limit("maxAgeDays"),
    maxBytes: limit("maxBytes"),
    longLeaseMaxBytes: limit("longLeaseMaxBytes"),
  };
}

export class LogRetention {
  readonly #repo: Repository;
  readonly #dataDir: string;
  readonly #freeBytes: typeof freeBytesOf;

  readonly #reportedInvalidIds = new Set<string>();
  readonly #logger: Logger;

  constructor(repo: Repository, dataDir: string, logger = consoleLogger, freeBytes = freeBytesOf) {
    this.#logger = logger;
    this.#repo = repo;
    this.#dataDir = dataDir;
    this.#freeBytes = freeBytes;
  }

  async #inventory(busy?: (boardId: string) => boolean) {
    const rows = this.#repo.db
      .select({
        id: logSegment.id,
        leaseId: lease.id,
        endedAt: lease.endedAt,
        boardId: logSegment.boardId,
        path: logSegment.path,
      })
      .from(logSegment)
      .innerJoin(lease, eq(lease.id, logSegment.leaseId))
      .orderBy(lease.endedAt, lease.id)
      .all();
    const sessions = new Map<string, { endedAt: Date | null; bytes: number; boards: Set<string> }>();
    let totalBytes = 0;
    // A sweep has nothing to reclaim when all leases in the index are active.
    if (busy && !rows.some((row) => row.endedAt !== null)) return { sessions, totalBytes };
    for (const row of rows) {
      const session = sessions.get(row.leaseId) ?? { endedAt: row.endedAt, bytes: 0, boards: new Set<string>() };
      sessions.set(row.leaseId, session);
      session.boards.add(row.boardId);
      // Open segments have no final size in SQLite. An indexed file can still be opening or already pruned.
      const canReconcile = row.endedAt !== null && busy !== undefined && !busy(row.boardId);
      try {
        const { size } = await stat(join(this.#dataDir, row.path));
        session.bytes += size;
        totalBytes += size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // A previous sweep can have removed the file immediately before a crash.
        if (canReconcile) this.#repo.db.delete(logSegment).where(eq(logSegment.id, row.id)).run();
      }
    }
    return { sessions, totalBytes };
  }

  async usage() {
    const [{ totalBytes }, freeBytes] = await Promise.all([this.#inventory(), this.#freeBytes(this.#dataDir)]);
    return { totalBytes, freeBytes, ...retentionLimits(this.#repo) };
  }

  async sweep(now: Date, low: boolean, busy: (boardId: string) => boolean) {
    const { sessions, totalBytes } = await this.#inventory(busy);
    const { maxAgeDays, maxBytes } = retentionLimits(this.#repo);
    let remaining = totalBytes;
    const targetFree = DISK_FLOOR_BYTES + DISK_RESUME_MARGIN_BYTES;
    for (const [leaseId, session] of sessions) {
      if (!session.endedAt || [...session.boards].some(busy)) continue;
      if (low) low = (await this.#freeBytes(this.#dataDir)) < targetFree;
      if (!low && remaining <= maxBytes && session.endedAt.getTime() >= now.getTime() - maxAgeDays * DAY_MS) break;
      if (!leaseId || leaseId === "." || leaseId === ".." || leaseId !== basename(leaseId)) {
        if (!this.#reportedInvalidIds.has(leaseId)) {
          this.#reportedInvalidIds.add(leaseId);
          this.#logger.error(`log retention: invalid lease directory ${JSON.stringify(leaseId)} in segment index`);
        }
        continue;
      }
      // The directory belongs to this terminal lease. A crash before the index delete is safe to retry.
      await rm(join(this.#dataDir, "logs", leaseId), { recursive: true, force: true });
      this.#repo.db.delete(logSegment).where(eq(logSegment.leaseId, leaseId)).run();
      remaining -= session.bytes;
    }
  }
}
