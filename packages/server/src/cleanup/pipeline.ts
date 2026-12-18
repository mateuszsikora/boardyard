// The post-lease cleanup pipeline (plan U15, R8, R15, R34, KTD20, KTD24): the lease engine's cleanup handler.
// For an ESP board: step zero re-reads the fingerprint, step one diffs the eFuses with the baseline, then the erase
// (partial, or a full `erase-flash`), the idle firmware with esptool's verify, and its heartbeat with the self-test;
// the deep flash test runs only after a failure signal. The owner's board actions (retry, rebaseline, clean,
// flash-test) run through the same pipeline, as a cleanup the engine starts. Documented in
// docs/features/cleanup-technical.md and docs/features/cleanup-user.md.

import { BoardyardError, type CleanMode, type Fingerprint, SIM_FAMILY } from "@boardyard/shared";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { GENERIC_SERIAL, hardwareOf } from "../boards/identity.ts";
import type { Clock } from "../clock.ts";
import type { Repository } from "../db/repository.ts";
import { board, boardSettings, DEFAULT_CLEANUP, type FlashRange, lease, leaseItem } from "../db/schema.ts";
import { type Driver, type DriverCall, DriverError, type DriverTarget, type ProbeResult } from "../drivers/contract.ts";
import type { CleanupAborted, CleanupHandler, CleanupOutcome, CleanupRequest } from "../leases/cleanup.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import type { Logger } from "../log.ts";
import {
  readHealth,
  recordCleanup,
  recordDeepTest,
  recordErase,
  recordFailure,
  recordFlashWrite,
  recordSelfTest,
  recordSelfTestWarning,
  selfTestDeepTestDue,
} from "./flash-health.ts";
import { mergeRanges, totalBytes } from "./flash-ranges.ts";
import { type ConsoleOpener, HEARTBEAT_TIMEOUT_MS, waitForHeartbeat } from "./idle-console.ts";
import type { IdleImages } from "./idle-firmware.ts";
import type { IdleHeartbeat } from "./idle-heartbeat.ts";
import {
  erasePlan,
  PARTITION_TABLE_LENGTH,
  PARTITION_TABLE_OFFSET,
  type PartitionTableRead,
  parsePartitionTable,
} from "./partition-table.ts";

/** Each step's own timeout (plan R33, U15). */
export const STEP_TIMEOUTS = {
  fingerprint: 30_000,
  efuse: 30_000,
  readTable: 30_000,
  /** The partial erase, all ranges together. */
  erase: 120_000,
  /** `erase-flash` of up to 16 MB. */
  fullErase: 180_000,
  idleFlash: 120_000,
  reset: 30_000,
  heartbeat: HEARTBEAT_TIMEOUT_MS,
  /** Write, read back and erase the region in use. */
  deepTest: 900_000,
} as const;

export type StepTimeouts = { -readonly [K in keyof typeof STEP_TIMEOUTS]: number };

/** The region the deep test covers when the board has no usable partition table: the first 4 MB at most. */
export const DEEP_TEST_FALLBACK_BYTES = 4 * 1024 * 1024;

/**
 * What one cleanup does: `full` (fingerprint, eFuse diff, erase, idle firmware, heartbeat), `reset` (fingerprint,
 * eFuse diff, reset: the per-board reset-only setting), `idle` (idle firmware and heartbeat: the healthcheck's
 * re-flash and the owner's manual one), `flash-test` (the deep test, then idle firmware and heartbeat).
 */
export type PipelineMode = CleanMode | "flash-test";

/** What the pipeline needs from the rest of the server to reach a board. */
export interface CleanupBoards {
  /** Runs a driver call on the board with a deadline `timeoutMs` away (BoardRegistry.operate for USB boards). */
  operate<T>(
    boardId: string,
    operation: string,
    timeoutMs: number,
    run: (driver: Driver, target: DriverTarget, call: DriverCall) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  /** Opens the board's console, without a reset, to read the idle firmware. */
  console(boardId: string): ConsoleOpener;
  /**
   * Called before the first step: resolves once the lease's serial recording and the healthcheck (a heartbeat
   * check, identify) have given the port up (a simulated board's simulator runs by then), and keeps re-enumerations of the board waiting until the returned function is
   * called after the last step.
   */
  begin(boardId: string): Promise<() => Promise<void>>;
  /** Step zero found another board behind the board's interfaces: they are probed again as a new device (KTD20). */
  replaced(boardId: string): void;
}

export type CleanupPipelineOptions = {
  repo: Repository;
  engine: LeaseEngine;
  boards: CleanupBoards;
  images: IdleImages;
  clock: Clock;
  logger: Logger;
  timeouts?: Partial<StepTimeouts>;
};

/**
 * What an owner's request got: the cleanup's outcome (`aborted` when a shutdown stopped it) and, for `flash-test`,
 * the deep test's result. `interrupted`: the board left `cleaning` meanwhile (unplugged), so the engine ignored the
 * outcome; the request's mode runs again when the board comes back.
 */
export type CleanResult = {
  outcome: CleanupOutcome | CleanupAborted;
  deepTest: { ok: boolean; bytes: number } | null;
  interrupted: boolean;
};

type Requested = { mode: PipelineMode; rebaseline: boolean; done: (result: CleanResult) => void };

/** A step that failed, and the outcome it gives the cleanup. */
class StepFailure extends Error {
  readonly outcome: CleanupOutcome;
  constructor(outcome: CleanupOutcome, message: string) {
    super(message);
    this.outcome = outcome;
  }
}

/** The state of one cleanup run. */
type Run = {
  boardId: string;
  chip: string | null;
  flashSize: number | null;
  resets: number;
  /** Set once an esptool verify failed during this cleanup, so a failed self-test runs the deep test regardless. */
  verifyFailed: boolean;
  deepTest: { ok: boolean; bytes: number } | null;
};

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether an eFuse dump differs from the baseline, and which eFuses changed. */
export function efuseChanges(baseline: unknown, dump: unknown): string[] {
  if (typeof baseline !== "object" || baseline === null || typeof dump !== "object" || dump === null) {
    return JSON.stringify(baseline) === JSON.stringify(dump) ? [] : ["(dump)"];
  }
  const before = baseline as Record<string, unknown>;
  const after = dump as Record<string, unknown>;
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((name) => JSON.stringify(before[name]) !== JSON.stringify(after[name])).sort();
}

/**
 * Whether a probe found the board's own fingerprint. A simulated board's fingerprint is its `sim-mac`, while the esp
 * driver, which drives it, reports the chip's MAC as `mac`: the same MAC is the same board.
 */
export function sameBoard(
  row: { fingerprintKind: Fingerprint["kind"]; fingerprintValue: string },
  probed: Fingerprint,
): boolean {
  if (probed.value.toLowerCase() !== row.fingerprintValue.toLowerCase()) return false;
  return probed.kind === row.fingerprintKind || (row.fingerprintKind === "sim-mac" && probed.kind === "mac");
}

/**
 * Stores what a probe of the board read, in its own command: a new flash size, and the chip and flash as `hardware`
 * (`hardwareOf`, stamped with the time of the write). Nothing when the probe found another board's fingerprint, so
 * a board swapped in the slot never lends its hardware to the one it replaced.
 */
export function recordProbe(engine: LeaseEngine, boardId: string, probed: ProbeResult): void {
  engine.scheduler.run("recordProbe", (ctx) => {
    const row = ctx.tx.select().from(board).where(eq(board.id, boardId)).get();
    if (row === undefined || !sameBoard(row, probed.fingerprint)) return;
    const resized = probed.flashSize !== null && probed.flashSize !== row.flashSize;
    if (!resized && probed.hardware === null) return;
    ctx.tx
      .update(board)
      .set({
        flashSize: probed.flashSize ?? row.flashSize,
        ...(probed.hardware === null ? {} : { hardware: hardwareOf(probed, ctx.now) }),
      })
      .where(eq(board.id, boardId))
      .run();
  });
}

/** A pattern no flash holds by chance: xorshift32 seeded by the offset, so every sector's content differs. */
export function deepTestPattern(offset: number, size: number): Uint8Array {
  const data = new Uint8Array(size);
  let x = (offset ^ 0x9e3779b9) >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    data[i] = x & 0xff;
  }
  return data;
}

export class CleanupPipeline implements CleanupHandler {
  readonly #repo: Repository;
  readonly #engine: LeaseEngine;
  readonly #boards: CleanupBoards;
  readonly #images: IdleImages;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #timeouts: StepTimeouts;
  readonly #requested = new Map<string, Requested>();
  readonly #stopping = new AbortController();

  constructor(options: CleanupPipelineOptions) {
    this.#repo = options.repo;
    this.#engine = options.engine;
    this.#boards = options.boards;
    this.#images = options.images;
    this.#clock = options.clock;
    this.#logger = options.logger;
    this.#timeouts = { ...STEP_TIMEOUTS, ...options.timeouts };
  }

  /**
   * Aborts the running steps. From now on every cleanup, running or started later, ends as `aborted`, which the
   * engine never applies, whether or not it has stopped by then: the board keeps `cleaning` with `needs_cleanup`.
   */
  stop(): void {
    this.#stopping.abort();
  }

  // --- Owner requests ---------------------------------------------------------------------------------------

  /**
   * Runs a cleanup on the owner's request (plan U15: `retry`, `rebaseline`, `clean`, `flash-test`): the board gets
   * `needs_cleanup` and goes to `cleaning` through the engine, so no ticket can get it meanwhile, and the result
   * resolves once the cleanup has ended. Refused with `board_unavailable` for a board that is leased, being
   * cleaned, offline, powered off or being probed, and for a `tainted` board unless `rebaseline` is set: only a new
   * eFuse baseline clears it. A refusal throws at once; the returned promise only resolves.
   */
  request(boardId: string, mode: PipelineMode, options: { rebaseline?: boolean } = {}): Promise<CleanResult> {
    const rebaseline = options.rebaseline ?? false;
    let resolve: (result: CleanResult) => void = () => {};
    const done = new Promise<CleanResult>((settle) => {
      resolve = settle;
    });
    this.#engine.scheduler.run("requestCleanup", (ctx) => {
      const row = ctx.tx.select().from(board).where(eq(board.id, boardId)).get();
      if (row === undefined) throw new BoardyardError("not_found", { message: `No board ${boardId}.` });
      const refused = (why: string, hint: string) =>
        new BoardyardError("board_unavailable", {
          message: `Board ${boardId} is ${row.status}: ${why}`,
          hint,
          details: { status: row.status },
        });
      if (row.status === "offline" || row.status === "powered_off") {
        // A request an unplug interrupted waits here for the board to come back (see `clean`).
        const waiting = this.#requested.has(boardId)
          ? " The cleanup asked for before it went runs when it comes back."
          : "";
        throw refused("it is not present.", `Plug the board in (or power its slot on) first.${waiting}`);
      }
      if (["leased", "power_cycling", "cleaning", "probing"].includes(row.status) || this.#requested.has(boardId)) {
        throw refused("it is busy.", "Try again once the lease or the running cleanup has ended.");
      }
      if (row.status === "tainted" && !rebaseline) {
        throw refused(
          "its eFuses changed after a lease.",
          "Check the board, then boardyard admin board rebaseline takes the eFuses as they are now.",
        );
      }
      ctx.tx.update(board).set({ needsCleanup: true }).where(eq(board.id, boardId)).run();
      ctx.commit(() => this.#requested.set(boardId, { mode, rebaseline, done: resolve }));
      // `free` with needs_cleanup is `cleaning` with its cleanup started (plan KTD20).
      this.#engine.transitionBoard(ctx, boardId, row.family === GENERIC_SERIAL ? "unidentified" : "free");
    });
    return done;
  }

  // --- The cleanup ------------------------------------------------------------------------------------------

  async clean(request: CleanupRequest): Promise<CleanupOutcome | CleanupAborted> {
    const { boardId } = request;
    const requested = this.#requested.get(boardId);
    this.#requested.delete(boardId);
    const result: CleanResult = {
      outcome: { status: "error", detail: "cleanup_failed" },
      deepTest: null,
      interrupted: false,
    };
    try {
      if (this.#stopping.signal.aborted) {
        // A cleanup the engine starts after a shutdown began runs nothing.
        result.outcome = { status: "aborted" };
      } else {
        try {
          result.outcome = await this.#clean(request, requested, result);
        } catch (error) {
          if (!this.#stopping.signal.aborted) throw error;
          // Once a shutdown began, a failure is not the board's. A step's failure never reaches here (`#clean`
          // turns it into `aborted`); what does comes from outside the steps (`begin`, the board's row, the record
          // of the cleanup). A driver call the shutdown aborted there is expected; anything else is logged. The
          // cleanup runs again from the start after the restart.
          if (!(error instanceof DriverError && error.kind === "aborted")) {
            this.#logger.error(
              `cleanup of ${boardId} failed during the shutdown; it runs again after the restart`,
              error,
            );
          }
          result.outcome = { status: "aborted" };
        }
      }
      if (result.outcome.status === "aborted") return result.outcome;
      // The engine applies an outcome only to a board still `cleaning`. One that left it (unplugged) is cleaned
      // again from the start when it comes back: that cleanup keeps the owner's mode (and `rebaseline`, the only
      // way out of `tainted`). A replaced board is another board; its request ends here.
      const status = this.#repo.db.select({ status: board.status }).from(board).where(eq(board.id, boardId)).get();
      const replaced = "detail" in result.outcome && result.outcome.detail === "board_replaced";
      if (requested !== undefined && status?.status !== "cleaning") {
        result.interrupted = true;
        if (!replaced && !this.#requested.has(boardId)) {
          this.#requested.set(boardId, { mode: requested.mode, rebaseline: requested.rebaseline, done: () => {} });
        }
      }
      return result.outcome;
    } finally {
      // After the engine has applied the outcome (it does when this promise settles), so the caller sees it.
      if (requested !== undefined) setImmediate(() => requested.done(result));
    }
  }

  async #clean(
    request: CleanupRequest,
    requested: Requested | undefined,
    result: CleanResult,
  ): Promise<CleanupOutcome | CleanupAborted> {
    const { boardId } = request;
    const row = this.#repo.db.select().from(board).where(eq(board.id, boardId)).get();
    if (row === undefined) throw new Error(`no board ${boardId}`);
    if (row.family === GENERIC_SERIAL) {
      // No driver opens a generic-serial board: the port being there is its healthcheck (docs/spec.md).
      this.#engine.scheduler.run("recordCleanup", (ctx) => recordCleanup(ctx, boardId, 0));
      return { status: "unidentified" } as const;
    }
    const settings = this.#repo.db.select().from(boardSettings).where(eq(boardSettings.boardId, boardId)).get();
    const mode: PipelineMode = requested?.mode ?? settings?.cleanup ?? DEFAULT_CLEANUP;
    const esp = row.family === "esp" || row.family === SIM_FAMILY;
    const run: Run = {
      boardId,
      chip: row.chip,
      flashSize: row.flashSize,
      resets: 0,
      verifyFailed: false,
      deepTest: null,
    };
    const release = await this.#boards.begin(boardId);
    let outcome: CleanupOutcome | undefined;
    try {
      // A shutdown during `begin` (waiting for the board's interface): no step runs.
      if (this.#stopping.signal.aborted) outcome = undefined;
      else if (esp) {
        outcome = await this.#esp(
          run,
          request,
          mode,
          requested?.rebaseline ?? false,
          settings?.efuseProtection ?? true,
        );
      } else outcome = await this.#other(run);
    } catch (error) {
      if (error instanceof StepFailure) {
        // A step a shutdown aborted did not fail.
        if (!this.#stopping.signal.aborted) this.#logger.warn(`cleanup of ${boardId}: ${error.message}`);
        outcome = error.outcome;
      } else throw error;
    } finally {
      result.deepTest = run.deepTest;
      await release().catch((error: unknown) => this.#logger.error(`cleanup of ${boardId}: release failed`, error));
    }
    // A shutdown aborted the steps, or `begin`: whatever they returned (an aborted step fails), the board was
    // neither cleaned nor found broken. Nothing is recorded, and its cleanup runs again from the start after the
    // restart. Checked here, where the cleanup is recorded otherwise, so `aborted` and "nothing recorded" go together.
    if (this.#stopping.signal.aborted || outcome === undefined) return { status: "aborted" };
    const ended = outcome;
    this.#engine.scheduler.run("recordCleanup", (ctx) => {
      recordCleanup(ctx, boardId, run.resets);
      const detail = "detail" in ended ? ended.detail : undefined;
      // A replaced board was counted as `replaced` by step zero already.
      if (ended.status !== "free" && ended.status !== "unidentified" && detail !== "board_replaced") {
        recordFailure(ctx, boardId, ended.status === "error" ? (detail ?? "error") : ended.status);
      }
    });
    if (outcome.status === "free") this.#logger.info(`cleanup of ${boardId} (${mode}): done`);
    return outcome;
  }

  /** A family with a driver but without idle firmware: a reset, and a probe as its healthcheck (docs/spec.md). */
  async #other(run: Run): Promise<CleanupOutcome> {
    await this.#reset(run);
    const probed = await this.#step(run, "fingerprint", this.#timeouts.fingerprint, (driver, target, call) =>
      driver.probe(target, call),
    );
    recordProbe(this.#engine, run.boardId, probed);
    return { status: "free" };
  }

  async #esp(
    run: Run,
    request: CleanupRequest,
    mode: PipelineMode,
    rebaseline: boolean,
    efuseProtection: boolean,
  ): Promise<CleanupOutcome> {
    if (mode === "full" || mode === "reset" || rebaseline) {
      const replaced = await this.#fingerprint(run);
      if (replaced) return { status: "error", detail: "board_replaced" };
      const tainted = await this.#efuse(run, rebaseline, efuseProtection);
      if (tainted !== null) return tainted;
    }
    if (mode === "reset") {
      await this.#reset(run);
      return { status: "free" };
    }
    if (mode === "flash-test") {
      const deep = await this.#deepTest(run);
      if (!deep.ok) return { status: "error", detail: "flash_worn" };
    }
    if (mode === "full") await this.#erase(run, request.leaseId);
    if (!this.#images.supports(run.chip)) {
      // A chip the idle firmware is not built for: erased, reset, and back to the pool without a heartbeat.
      await this.#reset(run);
      return { status: "free" };
    }
    return this.#idle(run);
  }

  // --- Steps ------------------------------------------------------------------------------------------------

  /**
   * Runs one driver step with its own timeout. A chip that does not answer in download mode makes the cleanup
   * `unreachable` (docs/spec.md: its hint depends on `recoverable`); any other failure `error` with detail `cleanup_<step>`.
   */
  async #step<T>(
    run: Run,
    step: string,
    timeoutMs: number,
    call: (driver: Driver, target: DriverTarget, call: DriverCall) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.#boards.operate(run.boardId, step, timeoutMs, call, this.#stopping.signal);
    } catch (error) {
      throw this.#failure(step, error);
    }
  }

  #failure(step: string, error: unknown): StepFailure {
    if (error instanceof StepFailure) return error;
    const message = `${step} failed: ${describe(error)}`;
    if (error instanceof DriverError && error.failure === "connect") {
      return new StepFailure({ status: "unreachable", detail: "download_mode" }, message);
    }
    return new StepFailure({ status: "error", detail: `cleanup_${step}` }, message);
  }

  /** Step zero (KTD20): the fingerprint read now must be the board's; another one means the board was replaced. */
  async #fingerprint(run: Run): Promise<boolean> {
    const probed = await this.#step(run, "fingerprint", this.#timeouts.fingerprint, (driver, target, call) =>
      driver.probe(target, call),
    );
    const row = this.#repo.db.select().from(board).where(eq(board.id, run.boardId)).get();
    if (row === undefined) throw new StepFailure({ status: "error", detail: "cleanup_fingerprint" }, "board is gone");
    if (!sameBoard(row, probed.fingerprint)) {
      this.#logger.warn(
        `cleanup of ${run.boardId}: the board in its slot is ${probed.fingerprint.kind} ${probed.fingerprint.value}; ` +
          "it was replaced, and the new one is probed as a new board",
      );
      this.#engine.scheduler.run("boardReplaced", (ctx) => recordFailure(ctx, run.boardId, "replaced"));
      this.#boards.replaced(run.boardId);
      return true;
    }
    if (probed.flashSize !== null) run.flashSize = probed.flashSize;
    recordProbe(this.#engine, run.boardId, probed);
    return false;
  }

  /**
   * Step one (R15, AE6): the eFuse dump against the baseline, in every mode that runs it. A difference makes the
   * board `tainted` with the eFuses that changed in its detail; with eFuse protection off (the agent was allowed to
   * write eFuses) the dump becomes the new baseline. `rebaseline` takes the dump as the baseline without a diff.
   */
  async #efuse(run: Run, rebaseline: boolean, protection: boolean): Promise<CleanupOutcome | null> {
    const dump = await this.#step(run, "efuse", this.#timeouts.efuse, async (driver, target, call) => {
      if (driver.readEfuse === undefined) return undefined;
      return driver.readEfuse(target, call);
    });
    if (dump === undefined) return null;
    const row = this.#repo.db.select().from(board).where(eq(board.id, run.boardId)).get();
    const baseline = row?.efuseBaseline ?? null;
    const changed = baseline === null ? [] : efuseChanges(baseline, dump);
    if (baseline === null || rebaseline || (changed.length > 0 && !protection)) {
      this.#engine.scheduler.run("efuseBaseline", (ctx) =>
        ctx.tx
          .update(board)
          .set({ efuseBaseline: dump ?? null, efuseBaselineAt: ctx.now })
          .where(eq(board.id, run.boardId))
          .run(),
      );
      if (changed.length > 0 && !rebaseline) {
        this.#logger.info(`cleanup of ${run.boardId}: eFuses ${changed.join(", ")} changed; protection is off`);
      }
      return null;
    }
    if (changed.length === 0) return null;
    this.#logger.warn(`cleanup of ${run.boardId}: eFuses changed after the lease: ${changed.join(", ")}`);
    return { status: "tainted", detail: `efuse_changed: ${changed.slice(0, 8).join(", ")}` };
  }

  /** The erase step: the flash in use, or the whole flash (plan U15). */
  async #erase(run: Run, leaseId: string | null): Promise<void> {
    const item = this.#leaseItem(run.boardId, leaseId);
    let table: PartitionTableRead = { ok: false, reason: "the agent flashed through the tunnel" };
    if (!item.tunnelFlashed) table = await this.#readTable(run);
    const plan = erasePlan({
      tunnelFlashed: item.tunnelFlashed,
      table,
      flashSize: run.flashSize,
      serverWrites: item.flashRegions,
    });
    if (plan.kind === "full") {
      this.#logger.info(`cleanup of ${run.boardId}: erase-flash, because ${plan.reason}`);
      await this.#step(run, "erase", this.#timeouts.fullErase, async (driver, target, call) => {
        if (driver.erase === undefined) throw new Error(`the ${driver.family} driver cannot erase`);
        await driver.erase(target, call);
      });
      const whole = run.flashSize === null ? [] : [{ offset: 0, size: run.flashSize }];
      this.#engine.scheduler.run("recordErase", (ctx) => recordErase(ctx, run.boardId, whole));
      return;
    }
    this.#logger.info(
      `cleanup of ${run.boardId}: erasing ${plan.ranges.length} ranges, ${totalBytes(plan.ranges)} bytes in use`,
    );
    await this.#step(run, "erase", this.#timeouts.erase, async (driver, target, call) => {
      const eraseRegion = driver.eraseRegion;
      if (eraseRegion === undefined) throw new Error(`the ${driver.family} driver cannot erase a region`);
      for (const range of plan.ranges) await eraseRegion.call(driver, target, range.offset, range.size, call);
    });
    this.#engine.scheduler.run("recordErase", (ctx) => recordErase(ctx, run.boardId, plan.ranges));
  }

  /** The table the agent left at 0x8000; a read that fails for another reason than the chip is a missing table. */
  async #readTable(run: Run): Promise<PartitionTableRead> {
    try {
      const bytes = await this.#boards.operate(
        run.boardId,
        "readTable",
        this.#timeouts.readTable,
        async (driver, target, call) => {
          if (driver.readFlash === undefined) throw new Error(`the ${driver.family} driver cannot read flash`);
          return driver.readFlash(target, PARTITION_TABLE_OFFSET, PARTITION_TABLE_LENGTH, call);
        },
        this.#stopping.signal,
      );
      return parsePartitionTable(bytes, run.flashSize);
    } catch (error) {
      if (error instanceof DriverError && error.failure === "connect") throw this.#failure("readTable", error);
      return { ok: false, reason: `the partition table could not be read (${describe(error)})` };
    }
  }

  /**
   * The lease item that decides the erase: the lease's, or for a cleanup without one (a restart, an owner's
   * request) the board's most recent ended lease's. No lease at all: nothing flashed through the tunnel.
   */
  #leaseItem(boardId: string, leaseId: string | null): { tunnelFlashed: boolean; flashRegions: FlashRange[] } {
    const columns = { tunnelFlashed: leaseItem.tunnelFlashed, flashRegions: leaseItem.flashRegions };
    const item =
      leaseId === null
        ? this.#repo.db
            .select(columns)
            .from(leaseItem)
            .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
            .where(and(eq(leaseItem.boardId, boardId), isNotNull(lease.endedAt)))
            .orderBy(desc(lease.endedAt))
            .get()
        : this.#repo.db
            .select(columns)
            .from(leaseItem)
            .where(and(eq(leaseItem.leaseId, leaseId), eq(leaseItem.boardId, boardId)))
            .get();
    return item ?? { tunnelFlashed: false, flashRegions: [] };
  }

  /** A reset into the firmware, counted in the odometer. */
  async #reset(run: Run): Promise<void> {
    await this.#step(run, "reset", this.#timeouts.reset, (driver, target, call) => driver.reset(target, call));
    run.resets++;
  }

  /**
   * The idle firmware and its heartbeat (plan KTD24): a verify failure is retried once, a second one runs the deep
   * test; a self-test `flash=fail` runs it when due (selfTestDeepTestDue). A deep test that passes after a failed
   * self-test leaves a warning and flashes the idle firmware again, since the test erased it.
   */
  async #idle(run: Run): Promise<CleanupOutcome> {
    await this.#flashIdle(run);
    const heartbeat = await this.#heartbeat(run);
    if (heartbeat.flash === "ok") return { status: "free" };
    const health = readHealth(this.#repo.db, run.boardId);
    const due = health === undefined || selfTestDeepTestDue(health, this.#clock.now(), run.verifyFailed);
    if (!due) {
      this.#logger.warn(
        `cleanup of ${run.boardId}: self-test failed again on sector ${heartbeat.flashSector ?? "none"}; ` +
          "the last deep test is less than a week old, so none runs",
      );
      return { status: "free" };
    }
    const deep = run.deepTest ?? (await this.#deepTest(run));
    if (!deep.ok) return { status: "error", detail: "flash_worn" };
    this.#engine.scheduler.run("selfTestWarning", (ctx) =>
      recordSelfTestWarning(ctx, run.boardId, heartbeat.flashSector),
    );
    await this.#flashIdle(run);
    await this.#heartbeat(run);
    return { status: "free" };
  }

  async #flashIdle(run: Run): Promise<void> {
    const chip = run.chip as string;
    let image: Uint8Array;
    try {
      image = await this.#images.image(chip);
    } catch (error) {
      throw new StepFailure({ status: "error", detail: "idle_firmware_missing" }, describe(error));
    }
    const range = [{ offset: 0, size: image.length }];
    const write = async (): Promise<boolean> => {
      try {
        await this.#boards.operate(
          run.boardId,
          "idleFlash",
          this.#timeouts.idleFlash,
          (driver, target, call) => driver.flash(target, { parts: [{ offset: 0, data: image }] }, call),
          this.#stopping.signal,
        );
      } catch (error) {
        if (!(error instanceof DriverError) || error.failure !== "verify") throw this.#failure("idle_flash", error);
        this.#logger.warn(`cleanup of ${run.boardId}: ${describe(error)}`);
        this.#engine.scheduler.run("recordFlashWrite", (ctx) => recordFlashWrite(ctx, run.boardId, range, false));
        run.verifyFailed = true;
        return false;
      }
      this.#engine.scheduler.run("recordFlashWrite", (ctx) => recordFlashWrite(ctx, run.boardId, range, true));
      return true;
    };
    if ((await write()) || (await write())) return;
    // Two verify failures in a row: the deep test decides whether the flash is worn (plan KTD24).
    const deep = run.deepTest ?? (await this.#deepTest(run));
    if (!deep.ok) throw new StepFailure({ status: "error", detail: "flash_worn" }, "the deep flash test failed");
    if (!(await write())) {
      throw new StepFailure({ status: "error", detail: "cleanup_idle_flash" }, "the idle firmware does not verify");
    }
  }

  /** The first heartbeat after the idle flash, within 15 s, and its self-test; none is `error` `no_heartbeat`. */
  async #heartbeat(run: Run): Promise<IdleHeartbeat> {
    const heartbeat = await waitForHeartbeat({
      open: this.#boards.console(run.boardId),
      clock: this.#clock,
      timeoutMs: this.#timeouts.heartbeat,
      signal: this.#stopping.signal,
    }).catch((error: unknown) => {
      throw this.#failure("heartbeat", error);
    });
    if (heartbeat === null) {
      throw new StepFailure(
        { status: "error", detail: "no_heartbeat" },
        `no idle firmware heartbeat within ${this.#timeouts.heartbeat / 1000} s`,
      );
    }
    if (run.chip !== null && heartbeat.chip !== run.chip) {
      this.#logger.warn(`cleanup of ${run.boardId}: the heartbeat says chip ${heartbeat.chip}, the board ${run.chip}`);
    }
    this.#engine.scheduler.run("recordSelfTest", (ctx) => recordSelfTest(ctx, run.boardId, heartbeat));
    return heartbeat;
  }

  /**
   * The deep test (plan KTD24): writes a pattern over the flash in use (the ranges of the current partition table,
   * which after an idle flash include the self-test partition; without a usable table the first 4 MB), reads it
   * back with `read-flash`, compares, and erases it. A verify failure of the write counts as a mismatch. The flash
   * is left erased: the caller flashes the idle firmware afterwards.
   */
  async #deepTest(run: Run): Promise<{ ok: boolean; bytes: number }> {
    const table = await this.#readTable(run);
    const plan = erasePlan({ tunnelFlashed: false, table, flashSize: run.flashSize, serverWrites: [] });
    const ranges =
      plan.kind === "partial"
        ? plan.ranges
        : mergeRanges([
            { offset: 0, size: Math.min(run.flashSize ?? DEEP_TEST_FALLBACK_BYTES, DEEP_TEST_FALLBACK_BYTES) },
          ]);
    const bytes = totalBytes(ranges);
    this.#logger.warn(`cleanup of ${run.boardId}: deep flash test over ${bytes} bytes`);
    const ok = await this.#step(run, "deep_test", this.#timeouts.deepTest, async (driver, target, call) => {
      const { readFlash, eraseRegion } = driver;
      if (readFlash === undefined || eraseRegion === undefined) {
        throw new Error(`the ${driver.family} driver cannot read or erase flash regions`);
      }
      const parts = ranges.map((range) => ({ offset: range.offset, data: deepTestPattern(range.offset, range.size) }));
      let same = true;
      try {
        await driver.flash(target, { parts }, call);
      } catch (error) {
        if (!(error instanceof DriverError) || error.failure !== "verify") throw error;
        same = false;
      }
      for (const part of parts) {
        if (!same) break;
        const read = await readFlash.call(driver, target, part.offset, part.data.length, call);
        same = Buffer.from(read).equals(Buffer.from(part.data));
      }
      for (const range of ranges) await eraseRegion.call(driver, target, range.offset, range.size, call);
      return same;
    });
    run.deepTest = { ok, bytes };
    this.#engine.scheduler.run("recordDeepTest", (ctx) => {
      // The pattern write and the erase afterwards: two cycles of every sector tested.
      recordErase(ctx, run.boardId, ranges);
      recordErase(ctx, run.boardId, ranges);
      recordDeepTest(ctx, run.boardId, ok);
    });
    return run.deepTest;
  }
}
