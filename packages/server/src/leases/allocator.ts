// Which boards can serve a selector, and the choice of boards for a lease (plan R5, R6, KTD12). Pure functions
// over board snapshots, so the engine and the tests share them. Documented in docs/features/leases-technical.md.

import {
  type BoardStatus,
  BoardyardError,
  compareCodeUnits,
  isBoardIdSelector,
  type LeaseMode,
  type MatchableBoard,
  matchesSelector,
  noMatchingBoardDetails,
  type Selector,
} from "@boardyard/shared";

/** A board as the allocator sees it: identity for matching, plus status, pool flags, and its current lease. */
export interface CandidateBoard extends MatchableBoard {
  readonly status: BoardStatus;
  readonly recoverable: boolean;
  /** Excluded from the pool in its settings. */
  readonly excluded: boolean;
  /** A lease ended and its cleanup has not finished (plan KTD20). */
  readonly needsCleanup: boolean;
  /** The lease that holds the board now, if any. */
  readonly lease: { readonly id: string; readonly mode: LeaseMode } | null;
  /** When the last lease on the board ended, in UTC milliseconds; null if it never had one. */
  readonly lastLeaseEndedAt: number | null;
}

/**
 * Statuses of a present board that keep a request waiting (plan KTD12): the board is free or will be free again
 * after its lease, cleanup, probe or power cycle.
 */
export const MATCHABLE_STATUSES: ReadonlySet<BoardStatus> = new Set<BoardStatus>([
  "free",
  "leased",
  "cleaning",
  "probing",
  "power_cycling",
  "powered_off",
]);

/** `{family: "generic-serial", …}`: the only selectors an `unidentified` board serves (plan KTD12). */
export function isGenericSerialSelector(selector: Selector): boolean {
  return !isBoardIdSelector(selector) && selector.family === "generic-serial";
}

/**
 * Whether the board counts for `no_matching_board` and unsatisfiable tickets, whatever the selector's own fields
 * say (plan KTD12). A board under a manual hold counts, present or unplugged, only for a boardId selector that
 * names it: generic selectors get other boards. A board excluded from the pool never counts, like a `disabled` one,
 * whatever its status. Otherwise a board counts in a status of MATCHABLE_STATUSES, and an `unidentified` one for
 * generic-serial selectors.
 */
export function isEligible(board: CandidateBoard, selector: Selector): boolean {
  if (board.lease?.mode === "hold") return isBoardIdSelector(selector) && selector.boardId === board.id;
  if (board.excluded) return false;
  if (MATCHABLE_STATUSES.has(board.status)) return true;
  return board.status === "unidentified" && isGenericSerialSelector(selector);
}

/** Whether a request for `selector` may wait for this board (plan KTD12). */
export function isMatchable(board: CandidateBoard, selector: Selector): boolean {
  return isEligible(board, selector) && matchesSelector(selector, board);
}

/**
 * Whether the board can be granted for `selector` now: free (or `powered_off`, which counts as free), or
 * `unidentified` for a generic-serial selector, with no lease, no pending cleanup, not excluded, and matching.
 */
export function isAllocatable(board: CandidateBoard, selector: Selector): boolean {
  if (board.lease !== null || board.needsCleanup || board.excluded) return false;
  const free =
    board.status === "free" ||
    board.status === "powered_off" ||
    (board.status === "unidentified" && isGenericSerialSelector(selector));
  return free && matchesSelector(selector, board);
}

/**
 * The order in which free boards are offered (plan KTD12): `recoverable` boards first, then powered-on ones, then
 * the least recently used (a board never leased first), then by ID so the choice is deterministic.
 */
export function comparePreference(a: CandidateBoard, b: CandidateBoard): number {
  if (a.recoverable !== b.recoverable) return a.recoverable ? -1 : 1;
  const aOn = a.status !== "powered_off";
  const bOn = b.status !== "powered_off";
  if (aOn !== bOn) return aOn ? -1 : 1;
  const aUsed = a.lastLeaseEndedAt ?? Number.NEGATIVE_INFINITY;
  const bUsed = b.lastLeaseEndedAt ?? Number.NEGATIVE_INFINITY;
  if (aUsed !== bUsed) return aUsed < bUsed ? -1 : 1;
  return compareCodeUnits(a.id, b.id);
}

/** For each selector, the indices into `ordered` of the boards that fit it, in preference order. */
function candidateLists(
  selectors: readonly Selector[],
  ordered: readonly CandidateBoard[],
  fits: (board: CandidateBoard, selector: Selector) => boolean,
): number[][] {
  return selectors.map((selector) => ordered.flatMap((board, index) => (fits(board, selector) ? [index] : [])));
}

/**
 * Whether every item in `items` can get its own board from `lists`, leaving out the boards in `blocked`: a
 * maximum bipartite matching with augmenting paths (Kuhn's algorithm), O(items × edges).
 */
function matchesAll(lists: readonly number[][], items: readonly number[], blocked: ReadonlySet<number>): boolean {
  const itemOfBoard = new Map<number, number>();
  const augment = (item: number, seen: Set<number>): boolean => {
    for (const board of lists[item] ?? []) {
      if (blocked.has(board) || seen.has(board)) continue;
      seen.add(board);
      const other = itemOfBoard.get(board);
      if (other === undefined || augment(other, seen)) {
        itemOfBoard.set(board, item);
        return true;
      }
    }
    return false;
  };
  return items.every((item) => augment(item, new Set()));
}

/** Whether a distinct board fitting each selector exists, without choosing one. */
export function hasAssignment(
  selectors: readonly Selector[],
  boards: readonly CandidateBoard[],
  fits: (board: CandidateBoard, selector: Selector) => boolean,
): boolean {
  if (selectors.length > boards.length) return false;
  const lists = candidateLists(selectors, boards, fits);
  if (lists.some((list) => list.length === 0)) return false;
  return matchesAll(
    lists,
    lists.map((_, i) => i),
    new Set(),
  );
}

/**
 * Assigns a distinct board to every selector, all or nothing (plan R6): the board IDs in selector order, or null
 * when no assignment exists. `fits` decides whether a board may serve a selector. Each selector in turn gets the
 * most preferred board (comparePreference) that still leaves a full assignment for the selectors after it, checked
 * by bipartite matching, so overlapping selectors (two C6 boards, one of them tagged) are served whenever they can
 * be, in polynomial time: O(selectors² × boards × edges).
 */
export function assignBoards(
  selectors: readonly Selector[],
  boards: readonly CandidateBoard[],
  fits: (board: CandidateBoard, selector: Selector) => boolean,
): string[] | null {
  if (selectors.length > boards.length) return null;
  const ordered = [...boards].sort(comparePreference);
  const lists = candidateLists(selectors, ordered, fits);
  if (lists.some((list) => list.length === 0)) return null;
  const items = lists.map((_, i) => i);
  if (!matchesAll(lists, items, new Set())) return null;
  const used = new Set<number>();
  const chosen: string[] = [];
  for (const item of items) {
    const rest = items.slice(item + 1);
    for (const board of lists[item] ?? []) {
      if (used.has(board)) continue;
      used.add(board);
      if (matchesAll(lists, rest, used)) {
        chosen.push((ordered[board] as CandidateBoard).id);
        break;
      }
      used.delete(board);
    }
  }
  return chosen;
}

/**
 * Boards for queued tickets, oldest first (plan KTD12): a ticket is served when its items and those of every
 * older ticket served in this round fit the boards together, so a freed board goes to the oldest ticket it can
 * serve, and a younger ticket is never left waiting because an older one took its board out of preference while
 * another would do. The served tickets' items then get boards by assignBoards over all of them in queue order.
 * Returns the board IDs of each served ticket, by ticket ID.
 */
export function assignQueue(
  tickets: readonly { id: string; selectors: readonly Selector[] }[],
  boards: readonly CandidateBoard[],
  fits: (board: CandidateBoard, selector: Selector) => boolean,
): Map<string, string[]> {
  const served: { id: string; count: number }[] = [];
  let items: Selector[] = [];
  for (const ticket of tickets) {
    const together = [...items, ...ticket.selectors];
    if (!hasAssignment(together, boards, fits)) continue;
    served.push({ id: ticket.id, count: ticket.selectors.length });
    items = together;
  }
  const result = new Map<string, string[]>();
  const assignment = served.length === 0 ? [] : assignBoards(items, boards, fits);
  if (assignment === null) throw new Error("assignQueue: no assignment for tickets that fit together");
  let offset = 0;
  for (const ticket of served) {
    result.set(ticket.id, assignment.slice(offset, offset + ticket.count));
    offset += ticket.count;
  }
  return result;
}

/** Whether the selectors could ever be served together by the boards that exist (plan KTD12). */
export function isSatisfiable(selectors: readonly Selector[], boards: readonly CandidateBoard[]): boolean {
  return hasAssignment(selectors, boards, isMatchable);
}

/**
 * The `no_matching_board` error for selectors that are not satisfiable (plan R22, AE3). It describes the first
 * selector that no eligible board matches on its own; when each matches some board but not all at once, the
 * first selector, with a message that says so. `details` is `NoMatchingBoardDetails` built from the boards
 * eligible for that selector, plus `item`, the selector's index in the request.
 */
export function noMatchingBoardError(
  selectors: readonly Selector[],
  boards: readonly CandidateBoard[],
): BoardyardError {
  const alone = selectors.findIndex((selector) => !boards.some((board) => isMatchable(board, selector)));
  const item = alone === -1 ? 0 : alone;
  const selector = selectors[item];
  if (selector === undefined) throw new Error("noMatchingBoardError: no selectors");
  const eligible = boards.filter((board) => isEligible(board, selector));
  return new BoardyardError("no_matching_board", {
    ...(alone === -1
      ? { message: `The farm has too few boards to serve all ${selectors.length} items at once.` }
      : selectors.length > 1
        ? { message: `No board matches item ${item + 1} of the request.` }
        : {}),
    details: { ...noMatchingBoardDetails(selector, eligible), item },
  });
}
