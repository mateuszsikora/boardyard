// Flash health and the odometer (plan R34, KTD24): the writes to `board_health` that cleanup, the lease end and
// server-side flashes make, each inside a scheduler command, and the `board.flash_health` events they store.
// Documented in docs/features/cleanup-technical.md.

import type { Fingerprint } from "@boardyard/shared";
import { and, eq, sql } from "drizzle-orm";
import { cleanupOf, isStrong } from "../boards/identity.ts";
import type { Queryable } from "../db/repository.ts";
import { board, boardHealth, boardSettings, type FlashRange, lease, leaseItem } from "../db/schema.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import type { CommandContext } from "../leases/scheduler.ts";
import { addEraseCycles, maxCycles, RATED_ERASE_CYCLES, toSectors } from "./flash-ranges.ts";
import type { IdleHeartbeat } from "./idle-heartbeat.ts";

/** The share of the rated erase cycles past which a warning is stored once (plan KTD24). */
export const WEAR_WARNING_PERCENT = 80;

/** A self-test failure runs the deep test at most this often, unless a verify failure asks for one (plan KTD24). */
export const DEEP_TEST_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/** How many self-test warnings `board_health.flash_warnings` keeps, newest last. */
export const FLASH_WARNINGS_KEPT = 20;

/** The tag the self-test fills in when the idle firmware reports PSRAM (docs/spec.md, "Idle firmware"). */
export const PSRAM_TAG = "psram";

type HealthRow = typeof boardHealth.$inferSelect;

/** The board's `board_health` row, created when it has none (a simulated board, a board from before plan U6). */
export function healthOf(ctx: CommandContext, boardId: string): HealthRow {
  const row = ctx.tx.select().from(boardHealth).where(eq(boardHealth.boardId, boardId)).get();
  if (row !== undefined) return row;
  const owner = ctx.tx
    .select({ kind: board.fingerprintKind, value: board.fingerprintValue })
    .from(board)
    .where(eq(board.id, boardId))
    .get();
  const fingerprint: Fingerprint = owner ?? { kind: "slot", value: "" };
  return ctx.tx
    .insert(boardHealth)
    .values({ boardId, scope: isStrong(fingerprint) ? "fingerprint" : "slot", since: ctx.now })
    .returning()
    .get();
}

/** Adds `by` to the counter `kind` of the board's failures (`verify`, `no_heartbeat`, `tainted`, …). */
export function recordFailure(ctx: CommandContext, boardId: string, kind: string, by = 1): void {
  const failures = { ...healthOf(ctx, boardId).failures };
  failures[kind] = (failures[kind] ?? 0) + by;
  ctx.tx.update(boardHealth).set({ failures }).where(eq(boardHealth.boardId, boardId)).run();
}

/**
 * One erase cycle for every sector the ranges touch, a sector partly covered included. When the estimate crosses WEAR_WARNING_PERCENT of the rated
 * cycles, stores one `board.flash_health` `wear_warning` notification; the board stays in the pool.
 */
export function recordErase(ctx: CommandContext, boardId: string, ranges: readonly FlashRange[]): void {
  // esptool erases whole sectors, so a write that ends inside one wears all of it.
  const sectors = ranges.map((range) => toSectors(range)).filter((range): range is FlashRange => range !== null);
  if (sectors.length === 0) return;
  const before = healthOf(ctx, boardId).eraseRegions;
  const after = addEraseCycles(before, sectors);
  ctx.tx.update(boardHealth).set({ eraseRegions: after }).where(eq(boardHealth.boardId, boardId)).run();
  const threshold = (RATED_ERASE_CYCLES * WEAR_WARNING_PERCENT) / 100;
  if (maxCycles(before) <= threshold && maxCycles(after) > threshold) {
    ctx.emit({
      type: "board.flash_health",
      level: "warning",
      notification: true,
      boardId,
      data: {
        boardId,
        kind: "wear_warning",
        message: `The farm's estimate of the flash wear passed ${WEAR_WARNING_PERCENT}% of ${RATED_ERASE_CYCLES} erase cycles (lower bound); the board stays in the pool.`,
        sector: null,
      },
    });
  }
}

/**
 * One esptool write: the flash-writes counter, an erase cycle for the written ranges (a write erases first), and
 * the verify result. A failed verify adds to `failures.verify` and stores a `verify_failed` event.
 */
export function recordFlashWrite(
  ctx: CommandContext,
  boardId: string,
  ranges: readonly FlashRange[],
  verified: boolean,
): void {
  healthOf(ctx, boardId);
  ctx.tx
    .update(boardHealth)
    .set({ flashWrites: sql`${boardHealth.flashWrites} + 1`, lastVerifyAt: ctx.now, lastVerifyOk: verified })
    .where(eq(boardHealth.boardId, boardId))
    .run();
  recordErase(ctx, boardId, ranges);
  if (verified) return;
  recordFailure(ctx, boardId, "verify");
  ctx.emit({
    type: "board.flash_health",
    level: "warning",
    boardId,
    data: { boardId, kind: "verify_failed", message: "esptool's MD5 check of a write failed.", sector: null },
  });
}

/**
 * A server-side flash during a lease (`BoardOperations.flash` of plan U13 calls it): its ranges on the lease item,
 * so the cleanup's partial erase covers them even outside every partition, and the write as `recordFlashWrite`
 * counts it. `verified` null: the write failed before esptool's verify said anything, so only the ranges are kept.
 */
export function recordServerFlash(
  ctx: CommandContext,
  leaseId: string,
  boardId: string,
  ranges: readonly FlashRange[],
  verified: boolean | null,
): void {
  const where = and(eq(leaseItem.leaseId, leaseId), eq(leaseItem.boardId, boardId));
  const item = ctx.tx.select({ flashRegions: leaseItem.flashRegions }).from(leaseItem).where(where).get();
  if (item !== undefined) {
    ctx.tx
      .update(leaseItem)
      .set({ flashRegions: [...item.flashRegions, ...ranges] })
      .where(where)
      .run();
  }
  if (verified !== null) recordFlashWrite(ctx, boardId, ranges, verified);
}

/**
 * The self-test of a heartbeat: its results, and the `psram` tag added to the board's tags when PSRAM is reported,
 * with `board.settings`. The tag is never removed here; the owner's tags may drop it.
 */
export function recordSelfTest(ctx: CommandContext, boardId: string, heartbeat: IdleHeartbeat): void {
  healthOf(ctx, boardId);
  ctx.tx
    .update(boardHealth)
    .set({
      lastSelfTestAt: ctx.now,
      lastSelfTestFlash: heartbeat.flash,
      lastSelfTestPsram: heartbeat.psramMb === null ? null : `${heartbeat.psramMb}MB`,
    })
    .where(eq(boardHealth.boardId, boardId))
    .run();
  if (heartbeat.flash === "fail") recordFailure(ctx, boardId, "self_test");
  if (heartbeat.psramMb === null) return;
  const settings = ctx.tx
    .select({
      tags: boardSettings.tags,
      note: boardSettings.note,
      efuseProtection: boardSettings.efuseProtection,
      cleanup: boardSettings.cleanup,
      family: board.family,
    })
    .from(boardSettings)
    .innerJoin(board, eq(board.id, boardSettings.boardId))
    .where(eq(boardSettings.boardId, boardId))
    .get();
  if (settings === undefined || settings.tags.includes(PSRAM_TAG)) return;
  const tags = [...settings.tags, PSRAM_TAG];
  ctx.tx.update(boardSettings).set({ tags, updatedAt: ctx.now }).where(eq(boardSettings.boardId, boardId)).run();
  // As for the owner's own changes, so an open settings form shows the new tag (boards/settings.ts).
  ctx.emit({
    type: "board.settings",
    boardId,
    data: {
      boardId,
      tags,
      note: settings.note,
      efuseWritable: !settings.efuseProtection,
      cleanup: cleanupOf(settings.family, settings.cleanup),
    },
  });
}

/**
 * Whether a failed self-test runs the deep test now: always after a verify failure in the same cleanup, when there
 * was no deep test or the last one failed (a board back from `flash_worn` is tested again), otherwise only when the
 * last passing deep test is DEEP_TEST_INTERVAL_MS old.
 */
export function selfTestDeepTestDue(health: HealthRow, now: Date, verifyFailed: boolean): boolean {
  if (verifyFailed || health.lastDeepTestAt === null || health.lastDeepTestOk !== true) return true;
  return now.getTime() - health.lastDeepTestAt.getTime() >= DEEP_TEST_INTERVAL_MS;
}

/**
 * A deep test's result. A failure counts in `failures.deep_test` and stores a `flash_worn` notification; the caller
 * sets the board `error` with detail `flash_worn`.
 */
export function recordDeepTest(ctx: CommandContext, boardId: string, ok: boolean): void {
  healthOf(ctx, boardId);
  ctx.tx
    .update(boardHealth)
    .set({ lastDeepTestAt: ctx.now, lastDeepTestOk: ok })
    .where(eq(boardHealth.boardId, boardId))
    .run();
  if (ok) return;
  recordFailure(ctx, boardId, "deep_test");
  ctx.emit({
    type: "board.flash_health",
    level: "error",
    notification: true,
    boardId,
    data: {
      boardId,
      kind: "flash_worn",
      message: "The deep flash test read back data that differs from what it wrote; the board is out of the pool.",
      sector: null,
    },
  });
}

/** A self-test failure whose deep test passed: a warning on the tested sector, as a notification. */
export function recordSelfTestWarning(ctx: CommandContext, boardId: string, sector: number | null): void {
  const health = healthOf(ctx, boardId);
  const flashWarnings = [...health.flashWarnings, { sector, at: ctx.now.getTime() }].slice(-FLASH_WARNINGS_KEPT);
  ctx.tx.update(boardHealth).set({ flashWarnings }).where(eq(boardHealth.boardId, boardId)).run();
  const where = sector === null ? "its self-test partition" : `sector ${sector} of its self-test partition`;
  ctx.emit({
    type: "board.flash_health",
    level: "warning",
    notification: true,
    boardId,
    data: {
      boardId,
      kind: "self_test_warning",
      message: `The idle firmware's flash self-test failed on ${where}, but the deep test passed; the board stays in the pool.`,
      sector,
    },
  });
}

/** One more cleanup, and the resets it made. */
export function recordCleanup(ctx: CommandContext, boardId: string, resets: number): void {
  healthOf(ctx, boardId);
  ctx.tx
    .update(boardHealth)
    .set({ cleanups: sql`${boardHealth.cleanups} + 1`, resets: sql`${boardHealth.resets} + ${resets}` })
    .where(eq(boardHealth.boardId, boardId))
    .run();
}

/** One more lease of the board and its leased time, from claim (or grant) to end, in whole seconds. */
export function recordLeaseEnded(ctx: CommandContext, boardId: string, seconds: number): void {
  healthOf(ctx, boardId);
  ctx.tx
    .update(boardHealth)
    .set({
      leases: sql`${boardHealth.leases} + 1`,
      leasedSeconds: sql`${boardHealth.leasedSeconds} + ${Math.max(0, Math.round(seconds))}`,
    })
    .where(eq(boardHealth.boardId, boardId))
    .run();
}

/**
 * Counts every ended lease in the odometer of each of its boards (R34): one lease, and its time from claim (or
 * grant) to end. Returns the unsubscribe function.
 */
export function countLeases(engine: LeaseEngine): () => void {
  return engine.onLeaseEnded(({ leaseId, boardIds, end }) => {
    engine.scheduler.run("countLease", (ctx) => {
      const row = ctx.tx
        .select({ createdAt: lease.createdAt, claimedAt: lease.claimedAt })
        .from(lease)
        .where(eq(lease.id, leaseId))
        .get();
      if (row === undefined) return;
      const seconds = (new Date(end.at).getTime() - (row.claimedAt ?? row.createdAt).getTime()) / 1000;
      for (const boardId of new Set(boardIds)) recordLeaseEnded(ctx, boardId, seconds);
    });
  });
}

/** The board's health row, if any, for a read outside a command. */
export function readHealth(q: Queryable, boardId: string): HealthRow | undefined {
  return q.select().from(boardHealth).where(eq(boardHealth.boardId, boardId)).get();
}
