// The healthcheck of free boards (plan U15; docs/spec.md, "Idle firmware" and "Reliability"): a free board running
// the idle firmware is checked by listening to its heartbeat, without a reset; a missing heartbeat gets one idle
// re-flash (a cleanup in mode `idle`), whose failure makes the board `error`. A board without idle firmware (a
// reset-only ESP board, a chip the firmware is not built for) is probed every 10 min instead; a failed probe gets a
// reset and a second probe, then `error`. Generic-serial boards need nothing: the port being there is their health.
// The healthcheck also owns each board's console, so identify (plan R35) never talks over a check, and the owner's
// serial preview of a board no lease holds (plan U25) reads the console only while nothing else needs it; a
// heartbeat check then listens to the preview's bytes instead of opening the port again. Documented in
// docs/features/cleanup-technical.md.

import { SIM_FAMILY } from "@boardyard/shared";
import { and, eq } from "drizzle-orm";
import type { Clock, TimeoutHandle } from "../clock.ts";
import type { Repository } from "../db/repository.ts";
import { board, boardSettings, DEFAULT_CLEANUP } from "../db/schema.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import type { Logger } from "../log.ts";
import { recordFailure } from "./flash-health.ts";
import { HEARTBEAT_TIMEOUT_MS, waitForHeartbeat } from "./idle-console.ts";
import type { IdleImages } from "./idle-firmware.ts";
import { type IdleHeartbeat, parseIdleHeartbeat } from "./idle-heartbeat.ts";
import { type CleanupBoards, type CleanupPipeline, recordProbe } from "./pipeline.ts";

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

/**
 * Who holds a board's console: a check (heartbeat or probe), identify, or the owner's serial preview. A check and
 * the preview give way to identify; the preview gives way to a probe check; a lease start, a cleanup and a shutdown
 * stop every one of them.
 */
export type ConsoleKind = "check" | "identify" | "preview";

/** What the serial preview hears from the console it holds (`FreeBoardHealthcheck.preview`). */
export type PreviewHandlers = {
  /** The port is open and the preview holds it. */
  opened(): void;
  /** Bytes from the board. */
  data(chunk: Uint8Array): void;
};

type ConsoleEntry = {
  abort: AbortController;
  done: Promise<unknown>;
  kind: ConsoleKind;
  /** The preview's bytes, for a heartbeat check that listens to them instead of opening the port. */
  taps: Set<(chunk: Uint8Array) => void>;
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
  if (row.family === "esp" && (row.cleanup ?? DEFAULT_CLEANUP) === "full" && images.supports(row.chip))
    return "heartbeat";
  return "probe";
}

export class FreeBoardHealthcheck {
  readonly #options: HealthcheckOptions;
  readonly #intervalMs: number;
  readonly #probeIntervalMs: number;
  /**
   * Who uses each board's port now (ConsoleKind). One at a time per board; a lease start, a cleanup (`release`) and
   * a shutdown stop them all.
   */
  readonly #consoles = new Map<string, ConsoleEntry>();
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
    const kind = checkKind(row, this.#options.images);
    if (kind === "heartbeat" && this.#blinks(boardId)) return;
    const running = this.#consoles.get(boardId);
    if (running !== undefined) {
      // A check or identify already uses the port. The preview's console carries the heartbeat a check listens for;
      // a probe needs the port to itself, and the preview opens it again afterwards.
      if (running.kind !== "preview" || kind === null) return;
      if (kind === "heartbeat") {
        await this.#heartbeatFromPreview(boardId, running);
        return;
      }
      if (!this.#probeDue(boardId)) return;
      running.abort.abort(new Error("a probe check needs the port"));
      await running.done.catch(() => {});
      if (this.#consoles.has(boardId)) return;
    }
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

  /** Whether the board blinks for identify now (`blinking`); the serial preview leaves its port alone meanwhile. */
  isBlinking(boardId: string): boolean {
    return this.#blinks(boardId);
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
      if (running.kind !== "identify") running.abort.abort(new Error("the console is needed"));
      await running.done.catch(() => {});
    }
    return this.#own(boardId, "identify", use);
  }

  /**
   * The owner's serial preview of a board no lease holds (plan U25): waits, without stopping them, for a check or
   * identify that uses the port to finish, then, if `allowed()` still holds, opens the board's console and passes
   * its bytes to `handlers` until `signal` aborts, the port goes away, or someone who needs the port takes it
   * (identify, a probe check, a cleanup's `release`, a lease start, `stop`). Resolves once the port is closed again;
   * never rejects. A heartbeat check meanwhile reads the heartbeat from these bytes.
   */
  async preview(
    boardId: string,
    handlers: PreviewHandlers,
    signal: AbortSignal,
    allowed: () => boolean = () => true,
  ): Promise<void> {
    for (let running = this.#consoles.get(boardId); running !== undefined; running = this.#consoles.get(boardId)) {
      if (signal.aborted || this.#stopped) return;
      await Promise.race([running.done.catch(() => {}), abortedPromise(signal)]);
    }
    if (signal.aborted || this.#stopped || !allowed()) return;
    const taps = new Set<(chunk: Uint8Array) => void>();
    await this.#own(
      boardId,
      "preview",
      (own) => this.#previewOwned(boardId, handlers, taps, AbortSignal.any([own, signal])),
      taps,
    ).catch(() => {});
  }

  /** Holds the board's console for the preview until `signal` aborts or the port closes on its own. */
  #previewOwned(
    boardId: string,
    handlers: PreviewHandlers,
    taps: Set<(chunk: Uint8Array) => void>,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      let closed = false;
      const transport = this.#options.boards.console(boardId)({
        data(chunk) {
          if (closed) return;
          handlers.data(chunk);
          for (const tap of [...taps]) tap(chunk);
        },
        closed() {
          closed = true;
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      });
      const onAbort = () => {
        void transport.then(
          (open) => open.close(),
          () => {},
        );
      };
      transport.then(
        () => {
          if (signal.aborted) onAbort();
          else if (!closed) handlers.opened();
        },
        () => {
          closed = true;
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      );
      signal.addEventListener("abort", onAbort, { once: true });
    });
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

  async #own<T>(
    boardId: string,
    kind: ConsoleKind,
    use: (signal: AbortSignal) => Promise<T>,
    taps: Set<(chunk: Uint8Array) => void> = new Set(),
  ): Promise<T> {
    const abort = new AbortController();
    const done = use(abort.signal);
    const entry: ConsoleEntry = { abort, done, kind, taps };
    this.#consoles.set(boardId, entry);
    try {
      return await done;
    } finally {
      if (this.#consoles.get(boardId) === entry) this.#consoles.delete(boardId);
    }
  }

  async #heartbeat(boardId: string): Promise<void> {
    const { boards, clock } = this.#options;
    let heartbeat: Awaited<ReturnType<typeof waitForHeartbeat>>;
    try {
      heartbeat = await this.#own(boardId, "check", (signal) =>
        waitForHeartbeat({ open: boards.console(boardId), clock, signal }),
      );
    } catch {
      return; // Leased, needed by identify or a cleanup, or the server stops.
    }
    if (heartbeat === null) this.#noHeartbeat(boardId);
  }

  /**
   * The heartbeat check of a board whose console the preview holds: listens to the preview's bytes for up to
   * HEARTBEAT_TIMEOUT_MS instead of opening the port. A preview that ends first skips this round.
   */
  async #heartbeatFromPreview(boardId: string, preview: ConsoleEntry): Promise<void> {
    const { clock } = this.#options;
    const heartbeat = await new Promise<IdleHeartbeat | null | "ended">((resolve) => {
      let pending = "";
      let settled = false;
      const finish = (outcome: IdleHeartbeat | null | "ended") => {
        if (settled) return;
        settled = true;
        clock.clearTimeout(deadline);
        preview.taps.delete(tap);
        resolve(outcome);
      };
      const tap = (chunk: Uint8Array) => {
        pending += Buffer.from(chunk).toString("latin1");
        for (let end = pending.indexOf("\n"); end >= 0 && !settled; end = pending.indexOf("\n")) {
          const found = parseIdleHeartbeat(pending.slice(0, end));
          pending = pending.slice(end + 1);
          if (found !== null) finish(found);
        }
        if (pending.length > 4096) pending = pending.slice(-512);
      };
      const deadline = clock.setTimeout(() => finish(null), HEARTBEAT_TIMEOUT_MS);
      preview.taps.add(tap);
      void preview.done.catch(() => {}).finally(() => finish("ended"));
    });
    if (heartbeat === null) this.#noHeartbeat(boardId);
  }

  /** A free board sent no heartbeat: count the failure and re-flash the idle firmware, unless it changed meanwhile. */
  #noHeartbeat(boardId: string): void {
    const { logger, pipeline, engine } = this.#options;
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

  /** Whether the board's probe check is due: its last one was PROBE_CHECK_INTERVAL_MS ago or longer. */
  #probeDue(boardId: string): boolean {
    const last = this.#probedAt.get(boardId);
    return last === undefined || this.#options.clock.monotonic() - last >= this.#probeIntervalMs;
  }

  async #probe(boardId: string): Promise<void> {
    if (!this.#probeDue(boardId)) return;
    this.#probedAt.set(boardId, this.#options.clock.monotonic());
    await this.#own(boardId, "check", (signal) => this.#probeOwned(boardId, signal)).catch(() => {});
  }

  /** The probe check while it holds the board's port; a lease, a cleanup or a shutdown aborts it. */
  async #probeOwned(boardId: string, signal: AbortSignal): Promise<void> {
    const { boards, logger, engine } = this.#options;
    const stillFree = () => !signal.aborted && this.#row(boardId)?.status === "free" && this.#options.present(boardId);
    const probe = async () => {
      const probed = await boards.operate(
        boardId,
        "healthcheck",
        PROBE_CHECK_TIMEOUT_MS,
        (driver, target, call) => driver.probe(target, call),
        signal,
      );
      // The probe's chip and flash refresh the board's `hardware` too. A failed write is the server's, not the
      // board's, so it is logged and the board stays free.
      try {
        recordProbe(engine, boardId, probed);
      } catch (error) {
        logger.warn(
          `healthcheck: storing the probe of ${boardId} failed: ${error instanceof Error ? error.message : error}`,
        );
      }
    };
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

/** Resolves when `signal` aborts (at once if it has). */
function abortedPromise(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
