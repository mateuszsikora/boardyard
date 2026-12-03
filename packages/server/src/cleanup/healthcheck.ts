// The healthcheck of free boards (plan U15; docs/spec.md, "Idle firmware" and "Reliability"): a free board running
// the idle firmware is checked by listening to its heartbeat, without a reset; a missing heartbeat gets one idle
// re-flash (a cleanup in mode `idle`), whose failure makes the board `error`. A board without idle firmware (a
// reset-only ESP board, a chip the firmware is not built for) is probed every 10 min instead; a failed probe gets a
// reset and a second probe, then `error`. Generic-serial boards need nothing: the port being there is their health.
// The healthcheck also owns each board's console, so identify (plan R35) never talks over a check. Documented in
// docs/features/cleanup-technical.md.

import { SIM_FAMILY } from "@boardyard/shared";
import { and, eq } from "drizzle-orm";
import type { Clock, TimeoutHandle } from "../clock.ts";
import type { Repository } from "../db/repository.ts";
import { board, boardSettings } from "../db/schema.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import type { Logger } from "../log.ts";
import { recordFailure } from "./flash-health.ts";
import { waitForHeartbeat } from "./idle-console.ts";
import type { IdleImages } from "./idle-firmware.ts";
import type { CleanupBoards, CleanupPipeline } from "./pipeline.ts";

/** How often the free boards with idle firmware are listened to. */
export const HEARTBEAT_CHECK_INTERVAL_MS = 60_000;

/** How often a free board without idle firmware is probed (docs/spec.md, "Reliability": every 10 min). */
export const PROBE_CHECK_INTERVAL_MS = 10 * 60_000;

/** How long a healthcheck probe may take (plan R33). */
export const PROBE_CHECK_TIMEOUT_MS = 30_000;

export type HealthcheckOptions = {
  repo: Repository;
  engine: LeaseEngine;
  pipeline: Pick<CleanupPipeline, "request">;
  boards: Pick<CleanupBoards, "console" | "operate">;
  images: IdleImages;
  /** Whether the board has an interface present now; an absent board is not checked. */
  present: (boardId: string) => boolean;
  clock: Clock;
  logger: Logger;
  intervalMs?: number;
  probeIntervalMs?: number;
};

/** How a board is checked, if at all. */
export type CheckKind = "heartbeat" | "probe" | null;

type BoardRow = Pick<typeof board.$inferSelect, "family" | "chip"> & { cleanup: string | null };

/**
 * Whether a free board runs the idle firmware (heartbeat), runs firmware of its own (probe), or needs no check
 * (generic-serial, simulated boards): an ESP board whose cleanup is `full` and whose chip has an idle image runs it.
 */
export function checkKind(row: BoardRow, images: IdleImages): CheckKind {
  // A simulated board's simulator stops after its cleanup, so a free one has nothing to listen to.
  if (row.family === "generic-serial" || row.family === SIM_FAMILY) return null;
  if (row.family === "esp" && (row.cleanup ?? "full") === "full" && images.supports(row.chip)) return "heartbeat";
  return "probe";
}

export class FreeBoardHealthcheck {
  readonly #options: HealthcheckOptions;
  readonly #intervalMs: number;
  readonly #probeIntervalMs: number;
  /**
   * Who uses each board's port now: a heartbeat check, a probe check (`check`), or identify. One at a time per
   * board; a lease start, a cleanup (`release`) and a shutdown stop them all.
   */
  readonly #consoles = new Map<string, { abort: AbortController; done: Promise<unknown>; check: boolean }>();
  /** Monotonic time of each board's last probe check. */
  readonly #probedAt = new Map<string, number>();
  /**
   * Until when, on the monotonic clock, each board blinks after `identify on`: its heartbeat check waits until
   * then, because on a board that restarts when its port opens (a UART that holds EN low while RTS is asserted,
   * #86) the check would end the blink.
   */
  readonly #blinkingUntil = new Map<string, number>();
  readonly #unsubscribe: () => void;
  #timer: TimeoutHandle | undefined;
  #round: Promise<void> | undefined;
  #stopped = false;

  constructor(options: HealthcheckOptions) {
    this.#options = options;
    this.#intervalMs = options.intervalMs ?? HEARTBEAT_CHECK_INTERVAL_MS;
    this.#probeIntervalMs = options.probeIntervalMs ?? PROBE_CHECK_INTERVAL_MS;
    // A grant takes the board's port: a check or an identify gives it up at once (identify sends `identify off`).
    this.#unsubscribe = options.engine.onLeaseStarted(({ boardIds }) => {
      for (const boardId of boardIds) {
        this.#blinkingUntil.delete(boardId);
        this.#consoles.get(boardId)?.abort.abort(new Error("the board was leased"));
      }
    });
  }

  /** Checks the free boards every interval from now on. */
  start(): void {
    if (this.#stopped || this.#timer !== undefined) return;
    this.#timer = this.#options.clock.setTimeout(() => {
      this.#timer = undefined;
      this.#round = this.checkAll()
        .catch((error: unknown) => this.#options.logger.error("healthcheck:", error))
        .finally(() => {
          this.#round = undefined;
          this.start();
        });
    }, this.#intervalMs);
  }

  /** Stops the timer and the running checks; resolves once they have returned. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== undefined) this.#options.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#unsubscribe();
    for (const running of this.#consoles.values()) running.abort.abort(new Error("the server is stopping"));
    await this.#round;
  }

  /** One round: every free, present board in turn, one at a time. */
  async checkAll(): Promise<void> {
    const { repo } = this.#options;
    const rows = repo.db
      .select({ id: board.id })
      .from(board)
      .where(and(eq(board.status, "free"), eq(board.needsCleanup, false)))
      .all();
    for (const { id } of rows) {
      if (this.#stopped) return;
      await this.check(id);
    }
  }

  /** Checks one board if it is free and present now; a board leased meanwhile is left alone. */
  async check(boardId: string): Promise<void> {
    const row = this.#row(boardId);
    if (row === undefined || row.status !== "free" || row.needsCleanup || !this.#options.present(boardId)) return;
    if (this.#consoles.has(boardId)) return;
    const kind = checkKind(row, this.#options.images);
    if (kind === "heartbeat" && this.#blinks(boardId)) return;
    if (kind === "heartbeat") await this.#heartbeat(boardId);
    else if (kind === "probe") await this.#probe(boardId);
  }

  /**
   * Identify turned the board's blink on for `seconds` (`blinking(id, seconds)`), or off (`blinking(id, null)`).
   * Its heartbeat check is skipped while it blinks: identify has just heard the board. A board that is no longer
   * free (a lease started as identify returned) is not remembered.
   */
  blinking(boardId: string, seconds: number | null): void {
    if (seconds === null || this.#row(boardId)?.status !== "free") this.#blinkingUntil.delete(boardId);
    else this.#blinkingUntil.set(boardId, this.#options.clock.monotonic() + seconds * 1000);
  }

  #blinks(boardId: string): boolean {
    const until = this.#blinkingUntil.get(boardId);
    if (until === undefined) return false;
    if (this.#options.clock.monotonic() < until) return true;
    this.#blinkingUntil.delete(boardId);
    return false;
  }

  /**
   * Runs `use` with the board's console to itself: a running check is stopped first, and no check starts until
   * `use` is done. Identify uses it.
   */
  async withConsole<T>(boardId: string, use: (signal: AbortSignal) => Promise<T>): Promise<T> {
    for (let running = this.#consoles.get(boardId); running !== undefined; running = this.#consoles.get(boardId)) {
      if (running.check) running.abort.abort(new Error("the console is needed"));
      await running.done.catch(() => {});
    }
    return this.#own(boardId, false, use);
  }

  /**
   * Stops whatever uses the board's port (a check, identify) and resolves once the port is closed. A cleanup calls
   * it before its first step, so esptool never meets a port the healthcheck holds.
   */
  async release(boardId: string): Promise<void> {
    // A cleanup flashes the board, which ends a blink.
    this.#blinkingUntil.delete(boardId);
    for (let running = this.#consoles.get(boardId); running !== undefined; running = this.#consoles.get(boardId)) {
      running.abort.abort(new Error("the board is being cleaned"));
      await running.done.catch(() => {});
    }
  }

  async #own<T>(boardId: string, check: boolean, use: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    const done = use(abort.signal);
    const entry = { abort, done, check };
    this.#consoles.set(boardId, entry);
    try {
      return await done;
    } finally {
      if (this.#consoles.get(boardId) === entry) this.#consoles.delete(boardId);
    }
  }

  async #heartbeat(boardId: string): Promise<void> {
    const { boards, clock, logger, pipeline, engine } = this.#options;
    let heartbeat: Awaited<ReturnType<typeof waitForHeartbeat>>;
    try {
      heartbeat = await this.#own(boardId, true, (signal) =>
        waitForHeartbeat({ open: boards.console(boardId), clock, signal }),
      );
    } catch {
      return; // Leased, needed by identify or a cleanup, or the server stops.
    }
    if (heartbeat !== null) return;
    const row = this.#row(boardId);
    if (row?.status !== "free" || row.needsCleanup || !this.#options.present(boardId)) return;
    logger.warn(`healthcheck: no heartbeat from free board ${boardId}; flashing the idle firmware again`);
    engine.scheduler.run("healthcheckFailure", (ctx) => recordFailure(ctx, boardId, "healthcheck_heartbeat"));
    // The re-flash is a cleanup in mode `idle`: the board is out of the pool meanwhile, and a failure is `error`.
    // The round does not wait for it, so a shutdown is never held up by a re-flash.
    try {
      void pipeline.request(boardId, "idle");
    } catch (error) {
      logger.warn(`healthcheck: re-flash of ${boardId} not started: ${error instanceof Error ? error.message : error}`);
    }
  }

  async #probe(boardId: string): Promise<void> {
    const { clock } = this.#options;
    const last = this.#probedAt.get(boardId);
    if (last !== undefined && clock.monotonic() - last < this.#probeIntervalMs) return;
    this.#probedAt.set(boardId, clock.monotonic());
    await this.#own(boardId, true, (signal) => this.#probeOwned(boardId, signal)).catch(() => {});
  }

  /** The probe check while it holds the board's port; a lease, a cleanup or a shutdown aborts it. */
  async #probeOwned(boardId: string, signal: AbortSignal): Promise<void> {
    const { boards, logger, engine } = this.#options;
    const stillFree = () => !signal.aborted && this.#row(boardId)?.status === "free" && this.#options.present(boardId);
    const probe = () =>
      boards.operate(
        boardId,
        "healthcheck",
        PROBE_CHECK_TIMEOUT_MS,
        (driver, target, call) => driver.probe(target, call),
        signal,
      );
    try {
      await probe();
      return;
    } catch (error) {
      if (!stillFree()) return;
      logger.warn(
        `healthcheck: probe of free board ${boardId} failed: ${error instanceof Error ? error.message : error}`,
      );
    }
    try {
      await boards.operate(
        boardId,
        "healthcheck",
        PROBE_CHECK_TIMEOUT_MS,
        (driver, target, call) => driver.reset(target, call),
        signal,
      );
      await probe();
      return;
    } catch (error) {
      if (!stillFree()) return;
      logger.warn(
        `healthcheck: free board ${boardId} still fails after a reset: ${error instanceof Error ? error.message : error}`,
      );
    }
    engine.scheduler.run("healthcheckFailure", (ctx) => {
      // Read again in the command: nothing may have granted the board since.
      const now = ctx.tx.select({ status: board.status }).from(board).where(eq(board.id, boardId)).get();
      if (now?.status !== "free") return;
      recordFailure(ctx, boardId, "healthcheck_probe");
      engine.transitionBoard(ctx, boardId, "error", "healthcheck_failed");
    });
  }

  #row(boardId: string) {
    return this.#options.repo.db
      .select({
        status: board.status,
        needsCleanup: board.needsCleanup,
        family: board.family,
        chip: board.chip,
        cleanup: boardSettings.cleanup,
      })
      .from(board)
      .leftJoin(boardSettings, eq(boardSettings.boardId, board.id))
      .where(eq(board.id, boardId))
      .get();
  }
}
