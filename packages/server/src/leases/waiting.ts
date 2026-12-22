// What a queued ticket waits for (`waitingFor` and `unservedItems` of `Ticket`): the boards that may serve it with what
// keeps each from it, and the items no board is left for. Pure functions over board snapshots. Documented in
// docs/features/leases-technical.md.

import type { Selector, WaitingFor } from "@boardyard/shared";
import { boardState, type CandidateBoard, isMatchable, reserveBoards } from "./allocator.ts";
import { assignUnderCap, hasRoom, longLeaseRoom } from "./long.ts";

/** A queued ticket as its answer describes it; `longLeaseCap` is the per-chip cap for a long one, null without. */
export interface WaitingTicket {
  readonly id: string;
  readonly selectors: readonly Selector[];
  readonly longLeaseCap: number | null;
}

/**
 * The boards that may serve one of the ticket's selectors (isMatchable), in the order given, each with why the ticket
 * cannot get it now. A board reserved for this ticket is not `reserved` to it. A board that is otherwise free is
 * `long_lease_limit` when the per-chip cap keeps it from the ticket as the queue pass does: its chip has no room, or
 * the cap leaves the whole request no assignment.
 */
export function waitingFor(ticket: WaitingTicket, boards: readonly CandidateBoard[]): WaitingFor[] {
  const { id, selectors, longLeaseCap } = ticket;
  const room = longLeaseRoom(boards, longLeaseCap);
  const matching = boards.filter((board) => selectors.some((selector) => isMatchable(board, selector)));
  // Without a board for every item, that is what the ticket waits for (unservedItems), not the cap.
  const overCap =
    room !== null &&
    unservedItems(selectors, boards).length === 0 &&
    assignUnderCap(selectors, boards, isMatchable, room) === null;
  return matching.map((board) => {
    const state = boardState(board, board.reservedFor !== null && board.reservedFor !== id);
    if (state.unavailableReason !== null || (!overCap && hasRoom(room, board))) return state;
    return {
      ...state,
      unavailableReason: {
        code: "long_lease_limit",
        message: "The farm's limit on long leases of a chip keeps the board from this request.",
      },
    };
  });
}

/**
 * The indexes of the selectors left without a board when as many as possible get one of their own from the boards that
 * may serve them: empty exactly when isSatisfiable, so a ticket with any ends unsatisfiable if it lasts.
 */
export function unservedItems(selectors: readonly Selector[], boards: readonly CandidateBoard[]): number[] {
  return reserveBoards(selectors, boards, [], isMatchable).flatMap((board, item) => (board === null ? [item] : []));
}
