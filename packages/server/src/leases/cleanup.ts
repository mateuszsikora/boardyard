// The seam between the lease engine and the post-lease cleanup (plan U9, U15): the engine hands every board of
// an ended lease to the registered handler and returns the board to the pool by the handler's outcome.
// Documented in docs/features/leases-technical.md.

import type { BoardStatus } from "@boardyard/shared";

/** What the engine tells the handler about a board to clean. */
export type CleanupRequest = {
  boardId: string;
  /** The lease that ended, or null when cleanup restarts at startup for a board left `needs_cleanup`. */
  leaseId: string | null;
};

/**
 * How cleanup ended: `free` returns the board to the pool, `unidentified` returns it as a board only generic-serial
 * selectors get (a probe after the reset failed), and any other status takes it out (`error`, `tainted`,
 * `unreachable`), with `detail` refining it (e.g. `flash_worn`). Only `free` and `unidentified` clear
 * `needs_cleanup`. A board excluded from the pool meanwhile becomes `disabled` instead.
 */
export type CleanupOutcome =
  | { status: "free" | "unidentified" }
  | { status: Extract<BoardStatus, "error" | "tainted" | "unreachable">; detail?: string };

/**
 * A cleanup a shutdown aborted: not an outcome of the board. The engine applies nothing, even while it still runs,
 * so the board keeps `cleaning` with `needs_cleanup` and its cleanup runs again from the start after the restart.
 */
export type CleanupAborted = { status: "aborted" };

export interface CleanupHandler {
  /** Cleans one board. A rejection counts as `error` with detail `cleanup_failed`. */
  clean(request: CleanupRequest): Promise<CleanupOutcome | CleanupAborted>;
}

/**
 * The stand-in until plan U15 registers the real pipeline: a reset-only cleanup that calls `reset` (none until
 * drivers exist, plan U6) and returns the board as `free`. It never answers `unidentified`, so a board that was
 * `unidentified` before its lease comes back `free`; telling the two apart needs the probe of plan U15.
 */
export function resetOnlyCleanup(reset: (boardId: string) => Promise<void> = async () => {}): CleanupHandler {
  return {
    async clean({ boardId }) {
      await reset(boardId);
      return { status: "free" };
    },
  };
}
