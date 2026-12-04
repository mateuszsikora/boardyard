// The owner's board actions of plan U15 (KTD23): the way out of `error`, `tainted` and `unreachable` before the UI
// exists, and identify (R35). `boardyard admin board …` and the owner routes of api/board-actions.ts call them.
// Documented in docs/features/cleanup-user.md and docs/features/cleanup-technical.md.

import {
  BoardyardError,
  type CleanMode,
  type IdentifyRequest,
  type IdentifyResult,
  SIM_FAMILY,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { GENERIC_SERIAL } from "../boards/identity.ts";
import type { Clock } from "../clock.ts";
import type { Repository } from "../db/repository.ts";
import { board, boardSettings, slot } from "../db/schema.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import type { CommandContext } from "../leases/scheduler.ts";
import type { FreeBoardHealthcheck } from "./healthcheck.ts";
import { checkKind } from "./healthcheck.ts";
import { IdleCommandError, waitForHeartbeat } from "./idle-console.ts";
import type { IdleImages } from "./idle-firmware.ts";
import type { CleanResult, CleanupBoards, CleanupPipeline } from "./pipeline.ts";

/** How long identify waits for the heartbeat that shows the new state (one heartbeat per second). */
export const IDENTIFY_TIMEOUT_MS = 5_000;

/** How long the idle firmware blinks after `identify on` without seconds (docs/idle-heartbeat-v1.md). */
export const IDENTIFY_DEFAULT_SECONDS = 60;

/** Statuses `disable` turns into `disabled` and `enable` turns back. */
const POOL_STATUSES = new Set(["free", "unidentified"]);

export type BoardActionsOptions = {
  repo: Repository;
  engine: LeaseEngine;
  pipeline: Pick<CleanupPipeline, "request">;
  healthcheck: Pick<FreeBoardHealthcheck, "withConsole" | "blinking">;
  boards: Pick<CleanupBoards, "console">;
  images: IdleImages;
  clock: Clock;
};

export class BoardActions {
  readonly #options: BoardActionsOptions;

  constructor(options: BoardActionsOptions) {
    this.#options = options;
  }

  /** Probes the board again and cleans it (`retry`): for a board in `error` or `unreachable`. */
  retry(boardId: string): Promise<CleanResult> {
    return this.#options.pipeline.request(boardId, "full");
  }

  /**
   * Takes the eFuses as they are now as the board's baseline and cleans it (`rebaseline`): the way out of
   * `tainted`, once the owner has checked the board.
   */
  rebaseline(boardId: string): Promise<CleanResult> {
    return this.#options.pipeline.request(boardId, "full", { rebaseline: true });
  }

  /** A cleanup by hand in `mode`, or the board's cleanup setting. */
  clean(boardId: string, mode?: CleanMode): Promise<CleanResult> {
    const setting = this.#settings(boardId)?.cleanup ?? "full";
    return this.#options.pipeline.request(boardId, mode ?? setting);
  }

  /**
   * The deep flash test on demand (plan KTD24), then the idle firmware again; resolves when it has ended. Only an
   * ESP or simulated board has the flash the test reads and writes.
   */
  flashTest(boardId: string): Promise<CleanResult> {
    const row = this.#row(boardId);
    if (row.family !== "esp" && row.family !== SIM_FAMILY) {
      throw new BoardyardError("board_unavailable", {
        message: `Board ${boardId} is a ${row.family} board: the flash test needs an ESP board.`,
        details: { status: row.status },
      });
    }
    return this.#options.pipeline.request(boardId, "flash-test");
  }

  /** Excludes the board from the pool; a board in the pool becomes `disabled` at once, any other when it returns. */
  disable(boardId: string): void {
    const { engine } = this.#options;
    engine.scheduler.run("disableBoard", (ctx) => {
      const row = this.#row(boardId);
      this.#setExcluded(ctx, boardId, true);
      if (POOL_STATUSES.has(row.status)) engine.transitionBoard(ctx, boardId, "disabled");
    });
  }

  /** Returns the board to the pool: a `disabled` board becomes `free` (`unidentified` for generic-serial). */
  enable(boardId: string): void {
    const { engine } = this.#options;
    engine.scheduler.run("enableBoard", (ctx) => {
      const row = this.#row(boardId);
      this.#setExcluded(ctx, boardId, false);
      if (row.status === "disabled") {
        engine.transitionBoard(ctx, boardId, row.family === GENERIC_SERIAL ? "unidentified" : "free");
      }
    });
  }

  /**
   * Sends `identify on [seconds] led=<led>` or `identify off` to a free board running the idle firmware, and answers
   * the state the next heartbeat reports (R35). A board that is not free, runs no idle firmware or has `led=none`
   * is refused with `board_unavailable`, whose message names the board's slot as the fallback.
   */
  async identify(boardId: string, request: IdentifyRequest): Promise<IdentifyResult> {
    const { images, healthcheck, boards, clock } = this.#options;
    const row = this.#row(boardId);
    const settings = this.#settings(boardId);
    const place = this.#place(row.lastSlotId);
    const refuse = (why: string, status: string = row.status) =>
      new BoardyardError("board_unavailable", {
        message: `Board ${boardId} cannot blink: ${why}`,
        hint:
          row.lastSlotId === null
            ? "Unplug the board you suspect: its board goes offline at once."
            : `It is in slot ${row.lastSlotId} (${place}); unplug the board you suspect there and check that this board goes offline.`,
        details: { status, slot: row.lastSlotId },
      });
    if (row.status !== "free" || row.needsCleanup) throw refuse(`it is ${row.status}, and only a free board blinks.`);
    const kind = checkKind({ family: row.family, chip: row.chip, cleanup: settings?.cleanup ?? "full" }, images);
    if (kind !== "heartbeat") throw refuse("it does not run the idle firmware.");
    const led = settings?.led ?? "auto";
    if (led === "none") throw refuse("its LED setting is none.");
    const state = request.on ? "on" : "off";
    const command = request.on
      ? `identify on${request.seconds === undefined ? "" : ` ${request.seconds}`} led=${led}`
      : "identify off";
    let heartbeat: Awaited<ReturnType<typeof waitForHeartbeat>>;
    try {
      heartbeat = await healthcheck.withConsole(boardId, async (signal) => {
        // Read again now that the port is ours: waiting for it, the board may have been leased or sent to cleanup.
        const now = this.#row(boardId);
        if (now.status !== "free" || now.needsCleanup) {
          throw refuse(`it is ${now.status}, and only a free board blinks.`, now.status);
        }
        const answer = await waitForHeartbeat({
          open: boards.console(boardId),
          clock,
          signal,
          command,
          ...(request.on ? { onAbort: "identify off" } : {}),
          timeoutMs: IDENTIFY_TIMEOUT_MS,
          match: (each) => each.identify === state,
        });
        // Told while identify still holds the port, so the serial preview, which waits for it, never opens the port
        // of a board that blinks (on some boards that restarts the chip and ends the blink).
        if (answer !== null) {
          healthcheck.blinking(boardId, request.on ? (request.seconds ?? IDENTIFY_DEFAULT_SECONDS) : null);
        }
        return answer;
      });
    } catch (error) {
      if (error instanceof IdleCommandError) {
        throw new BoardyardError("operation_failed", { message: `The idle firmware refused: ${error.message}` });
      }
      throw error;
    }
    if (heartbeat === null) {
      throw new BoardyardError("operation_failed", {
        message: `Board ${boardId} sent no heartbeat with identify=${state} within ${IDENTIFY_TIMEOUT_MS / 1000} s.`,
      });
    }
    return { boardId, identify: state, led, slot: row.lastSlotId };
  }

  /** Writes `excluded`, creating the settings row a board may lack (a simulated board has none). */
  #setExcluded(ctx: CommandContext, boardId: string, excluded: boolean): void {
    ctx.tx
      .insert(boardSettings)
      .values({ boardId, excluded, updatedAt: ctx.now })
      .onConflictDoUpdate({ target: boardSettings.boardId, set: { excluded, updatedAt: ctx.now } })
      .run();
  }

  #row(boardId: string) {
    const row = this.#options.repo.db.select().from(board).where(eq(board.id, boardId)).get();
    if (row === undefined) throw new BoardyardError("not_found", { message: `No board ${boardId}.` });
    return row;
  }

  #settings(boardId: string) {
    return this.#options.repo.db.select().from(boardSettings).where(eq(boardSettings.boardId, boardId)).get();
  }

  /** `hub <path> port <n>` for a slot, as the hub is labelled. */
  #place(slotId: string | null): string {
    if (slotId === null) return "no slot known";
    const row = this.#options.repo.db.select().from(slot).where(eq(slot.id, slotId)).get();
    return row === undefined ? `slot ${slotId}` : `hub ${row.hubPath}, port ${row.port}`;
  }
}
