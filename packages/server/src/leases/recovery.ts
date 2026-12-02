// Restart recovery (plan U10): starts the lease engine with the restart grace and the absolute deadlines of
// restored leases from an earlier boot held until the system clock can be trusted (plan KTD3), and after the first
// device scan ends the leases whose board is missing. Documented in docs/features/leases-technical.md.

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { SIM_FAMILY } from "@boardyard/shared";
import { eq, isNull } from "drizzle-orm";
import type { TimeoutHandle } from "../clock.ts";
import { board, lease, leaseItem } from "../db/schema.ts";
import { consoleLogger, type Logger } from "../log.ts";
import type { LeaseEngine } from "./engine.ts";

/** Restored idle deadlines and ticket heartbeats are at least this long after the start (docs/spec.md, R7). */
export const RESTART_GRACE_MS = 2 * 60_000;

/** The longest wait for the `synchronized` file before the clock is trusted as it is (plan KTD3). */
export const CLOCK_SYNC_MAX_WAIT_MS = 15 * 60_000;

/** The wait before the clock is trusted when the timesync directory is absent (another NTP client, plan KTD3). */
export const CLOCK_SYNC_FALLBACK_MS = 2 * 60_000;

/** How often the timesync directory is checked for the `synchronized` file. */
export const CLOCK_SYNC_POLL_MS = 1000;

/** The file systemd-timesyncd creates in its directory after the first synchronization. */
export const SYNCHRONIZED_FILE = "synchronized";

/** The warning when the mounted timesync directory was removed on the host, for example by a restart of timesyncd. */
export function timesyncRemovedMessage(dir: string): string {
  return `clock: ${dir} was removed on the host (systemd-timesyncd restarted?); its mount shows the clock synchronization again only after the container restarts`;
}

/** `end.detail` of a lease ended `server_restart` because its board was not found after the restart. */
export const BOARD_MISSING_DETAIL = "board_missing";

/**
 * How restart recovery came to trust the clock: the `synchronized` file appeared (`synchronized`), it did not
 * within CLOCK_SYNC_MAX_WAIT_MS (`timeout`), or the timesync directory does not exist (`no_timesync`).
 */
export type ClockTrust = "synchronized" | "timeout" | "no_timesync";

/**
 * The message of the `server.clock_unsynchronized` notification and of the server's warning when restored lease
 * deadlines waited for the clock. Its "15 minutes" is CLOCK_SYNC_MAX_WAIT_MS; the documents quote it, so it is a
 * literal, and a test checks that the two agree.
 */
export const CLOCK_UNSYNCHRONIZED_MESSAGE =
  "The system clock did not synchronize within 15 minutes of the server start; lease deadlines from before the restart are enforced on the clock as it is, which may lag behind.";

/**
 * The same message when no restored deadline waited for the clock (no lease from an earlier boot): the deadlines
 * this boot stored are armed exactly, but the times the server shows and stores may still lag.
 */
export const CLOCK_UNSYNCHRONIZED_NO_WAIT_MESSAGE =
  "The system clock did not synchronize within 15 minutes of the server start; times the server shows and stores may lag behind.";

export type RestartRecoveryOptions = {
  engine: LeaseEngine;
  /** The host's systemd-timesyncd directory as the container sees it (`Config.timesyncDir`). */
  timesyncDir: string;
  /** Whether the first device scan found the board (`BoardRegistry.isPresent`). */
  present: (boardId: string) => boolean;
  logger?: Logger;
  /** RESTART_GRACE_MS by default. */
  graceMs?: number;
  /** `existsSync` by default; tests replace the file system with it. */
  exists?: (path: string) => boolean;
  /**
   * Whether the directory was removed on the host while this process sees it (a bind mount of a directory that was
   * deleted: its link count is 0). By default from `statSync`; tests replace it.
   */
  removed?: (path: string) => boolean;
};

/**
 * Restart recovery. `start` replaces `engine.start()`: the engine rebuilds leases and tickets with the grace and
 * the absolute deadlines deferred, and the clock watch begins. `checkBoards` runs once the device source's first
 * scan has been handled, before the API accepts requests. `stop` ends the clock watch on shutdown.
 */
export class RestartRecovery {
  readonly #engine: LeaseEngine;
  readonly #timesyncDir: string;
  readonly #present: (boardId: string) => boolean;
  readonly #logger: Logger;
  readonly #graceMs: number;
  readonly #exists: (path: string) => boolean;
  readonly #removed: (path: string) => boolean;
  #warnedRemoved = false;
  #timer: TimeoutHandle | undefined;
  #stopped = false;
  #trusted: ClockTrust | undefined;

  constructor(options: RestartRecoveryOptions) {
    this.#engine = options.engine;
    this.#timesyncDir = options.timesyncDir;
    this.#present = options.present;
    this.#logger = options.logger ?? consoleLogger;
    this.#graceMs = options.graceMs ?? RESTART_GRACE_MS;
    this.#exists = options.exists ?? existsSync;
    // A diagnostic only: like existsSync, it never throws (EACCES, ELOOP, EIO count as not removed).
    this.#removed =
      options.removed ??
      ((path) => {
        try {
          return statSync(path, { throwIfNoEntry: false })?.nlink === 0;
        } catch {
          return false;
        }
      });
  }

  /** How the clock came to be trusted, or undefined while restored absolute deadlines still wait for it. */
  get clockTrust(): ClockTrust | undefined {
    return this.#trusted;
  }

  /**
   * Starts the engine with the grace, deferred absolute deadlines (those this boot wrote are armed from their
   * kernel anchor at once) and grants held until `checkBoards`, then watches the clock: with the `synchronized`
   * file present the deadlines are armed at once; otherwise the directory is checked every CLOCK_SYNC_POLL_MS, the
   * clock is trusted as it is after CLOCK_SYNC_MAX_WAIT_MS, and the checks go on until the file appears, when the
   * engine arms again the leases stored with a synchronized clock (`clockSynchronized`) and writes its deadlines
   * again (`persistDeadlines`). A directory that does not exist is trusted after CLOCK_SYNC_FALLBACK_MS.
   */
  start(): void {
    this.#engine.start({ graceMs: this.#graceMs, deferAbsoluteDeadlines: true, holdGrants: true });
    const clock = this.#engine.scheduler.clock;
    // Deadlines this boot wrote are armed already: say that something waits only when something does.
    const waiting = this.#engine.deferredDeadlineCount > 0;
    if (!this.#exists(this.#timesyncDir)) {
      if (waiting) {
        this.#logger.info(
          `clock: ${this.#timesyncDir} does not exist; lease deadlines from before the restart are enforced in ${CLOCK_SYNC_FALLBACK_MS / 1000} s`,
        );
      }
      this.#timer = clock.setTimeout(() => this.#trust("no_timesync"), CLOCK_SYNC_FALLBACK_MS);
      return;
    }
    const startedAt = clock.monotonic();
    const synchronized = join(this.#timesyncDir, SYNCHRONIZED_FILE);
    const poll = () => {
      this.#timer = undefined;
      if (this.#stopped) return;
      if (this.#exists(synchronized)) {
        this.#synchronized();
        return;
      }
      if (!this.#warnedRemoved && this.#removed(this.#timesyncDir)) {
        // systemd-timesyncd removes its RuntimeDirectory when it stops and creates a new one when it starts; a
        // bind mount keeps showing the removed one, where the file never appears.
        this.#warnedRemoved = true;
        this.#logger.warn(timesyncRemovedMessage(this.#timesyncDir));
      }
      const waited = clock.monotonic() - startedAt;
      if (waited >= CLOCK_SYNC_MAX_WAIT_MS) this.#trust("timeout");
      const left = CLOCK_SYNC_MAX_WAIT_MS - waited;
      this.#timer = clock.setTimeout(poll, left > 0 ? Math.min(CLOCK_SYNC_POLL_MS, left) : CLOCK_SYNC_POLL_MS);
    };
    poll();
    if (this.#trusted === undefined && waiting) {
      this.#logger.info(`clock: waiting for ${synchronized} before enforcing lease deadlines from before the restart`);
    }
  }

  /**
   * Ends, with `server_restart`, every active lease (not a hold) with a board the first scan did not find: the
   * board becomes `offline` first, so it keeps `needs_cleanup` and is cleaned when it comes back. A simulated board
   * and a board whose slot the lease switched off (its power target) are not looked for. The leases whose boards
   * are all present stay as they are: a leased board is matched by slot and USB serial, never probed (plan KTD20).
   * Each lease's boards and its end are one command. Then the queue gets the boards that are free now
   * (`releaseGrants`). Returns the IDs of the leases it ended.
   */
  checkBoards(): string[] {
    try {
      return this.#endMissing();
    } finally {
      this.#engine.releaseGrants();
    }
  }

  #endMissing(): string[] {
    const rows = this.#engine.scheduler.repo.db
      .select({
        leaseId: lease.id,
        mode: lease.mode,
        boardId: leaseItem.boardId,
        family: board.family,
        powerSlotId: leaseItem.powerSlotId,
      })
      .from(leaseItem)
      .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
      .innerJoin(board, eq(board.id, leaseItem.boardId))
      .where(isNull(lease.endedAt))
      .orderBy(lease.createdAt, lease.id, leaseItem.position)
      .all();
    const missing = new Map<string, string[]>();
    for (const { leaseId, mode, boardId, family, powerSlotId } of rows) {
      if (boardId === null || mode === "hold" || family === SIM_FAMILY || powerSlotId !== null) continue;
      if (this.#present(boardId)) continue;
      missing.set(leaseId, [...(missing.get(leaseId) ?? []), boardId]);
    }
    const ended: string[] = [];
    for (const [leaseId, boardIds] of missing) {
      try {
        const [first = null] = boardIds;
        const done = this.#engine.scheduler.run("restartBoardMissing", (ctx) => {
          for (const boardId of boardIds) this.#engine.transitionBoard(ctx, boardId, "offline");
          return this.#engine.endLeaseIn(ctx, leaseId, "server_restart", {
            boardId: first,
            detail: BOARD_MISSING_DETAIL,
          });
        });
        if (done) {
          ended.push(leaseId);
          this.#logger.warn(`lease ${leaseId} ends: board ${boardIds.join(", ")} was not found after the restart`);
        }
      } catch (error) {
        this.#logger.error(`restart recovery of lease ${leaseId} failed`, error);
      }
    }
    return ended;
  }

  /** Ends the clock watch; the deferred deadlines stay unarmed. */
  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) this.#engine.scheduler.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #trust(trust: ClockTrust): void {
    this.#timer = undefined;
    if (this.#stopped || this.#trusted !== undefined) return;
    this.#trusted = trust;
    const armed = this.#engine.enforceAbsoluteDeadlines();
    if (trust === "timeout") {
      const message = armed > 0 ? CLOCK_UNSYNCHRONIZED_MESSAGE : CLOCK_UNSYNCHRONIZED_NO_WAIT_MESSAGE;
      this.#logger.warn(message);
      try {
        this.#engine.scheduler.run("clockUnsynchronized", (ctx) =>
          ctx.emit({
            type: "server.clock_unsynchronized",
            level: "warning",
            notification: true,
            data: { waitedSeconds: CLOCK_SYNC_MAX_WAIT_MS / 1000, message },
          }),
        );
      } catch (error) {
        this.#logger.error("clock: the notification could not be stored", error);
      }
    }
    this.#logger.info(`clock: trusted (${trust}); deadlines of ${armed} restored leases enforced`);
  }

  /**
   * The `synchronized` file appeared: the engine learns it first, so after a `timeout` it arms again from their
   * stored `hard_expires_at` the restored leases a synchronized clock wrote in an earlier boot. The others stay
   * armed as they were, from the lagging clock: a lease another boot stored with a lagging clock ends late by the
   * step, the safe way (plan KTD3), and one this boot stored was armed from its kernel anchor. Then the clock is
   * trusted, if it was not yet, and the deadlines written while the clock lagged are written again from the
   * monotonic ones.
   */
  #synchronized(): void {
    const rearmed = this.#engine.clockSynchronized();
    if (rearmed > 0) {
      this.#logger.info(
        `clock: synchronized after the wait; ${rearmed} restored leases armed again from their stored deadline`,
      );
    }
    this.#trust("synchronized");
    try {
      const written = this.#engine.persistDeadlines();
      this.#logger.info(`clock: synchronized; deadlines of ${written} active leases written again`);
    } catch (error) {
      this.#logger.error("clock: the deadlines could not be written again", error);
    }
  }
}
