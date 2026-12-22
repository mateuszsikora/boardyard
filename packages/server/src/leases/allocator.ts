// Which boards can serve a selector, the choice of boards for a lease, and the boards reserved for a starving ticket
// (plan R5, R6, KTD12, U32). Pure functions over board snapshots, so the engine and the tests share them. Documented
// in docs/features/leases-technical.md.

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
  type UnavailableBoard,
} from "@boardyard/shared";
import { unavailableReason } from "./unavailable.ts";

/** A board as the allocator sees it: identity for matching, plus status, pool flags, and its current lease. */
export interface CandidateBoard extends MatchableBoard {
  readonly status: BoardStatus;
  /** The board's `status_detail`, e.g. `flash_worn` on an `error` board. */
  readonly statusDetail: string | null;
  /** When the farm last saw the board, in UTC milliseconds. */
  readonly lastSeenAt: number;
  readonly recoverable: boolean;
  /** Excluded from the pool in its settings. */
  readonly excluded: boolean;
  /** A lease ended and its cleanup has not finished (plan KTD20). */
  readonly needsCleanup: boolean;
  /** The lease that holds the board now, if any. */
  readonly lease: { readonly id: string; readonly mode: LeaseMode } | null;
  /** When the last lease on the board ended, in UTC milliseconds; null if it never had one. */
  readonly lastLeaseEndedAt: number | null;
  /** The starving ticket the board is reserved for (plan U32); null when none is. */
  readonly reservedFor: string | null;
}

/** Whether `board` may serve `selector`, the `item`-th selector of the request or queue pass being matched. */
export type Fits = (board: CandidateBoard, selector: Selector, item: number) => boolean;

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
 * `unidentified` for a generic-serial selector, with no lease, no pending cleanup, not excluded, not reserved for a
 * starving ticket (plan U32), and matching.
 */
export function isAllocatable(board: CandidateBoard, selector: Selector): boolean {
  return board.reservedFor === null && isFreeFor(board, selector);
}

/** isAllocatable for the queued ticket `ticketId`: a board reserved for that ticket counts too (plan U32). */
export function isAllocatableTo(board: CandidateBoard, selector: Selector, ticketId: string): boolean {
  return (board.reservedFor === null || board.reservedFor === ticketId) && isFreeFor(board, selector);
}

function isFreeFor(board: CandidateBoard, selector: Selector): boolean {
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
function candidateLists(selectors: readonly Selector[], ordered: readonly CandidateBoard[], fits: Fits): number[][] {
  return selectors.map((selector, item) =>
    ordered.flatMap((board, index) => (fits(board, selector, item) ? [index] : [])),
  );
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
export function hasAssignment(selectors: readonly Selector[], boards: readonly CandidateBoard[], fits: Fits): boolean {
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
  fits: Fits,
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

/** Whether `board` may serve `selector` for the ticket `ticketId`. */
export type TicketFits = (board: CandidateBoard, selector: Selector, ticketId: string) => boolean;

/** A queued ticket as the allocator sees it. */
export interface QueuedTicket {
  readonly id: string;
  readonly selectors: readonly Selector[];
  /** A multi-item ticket that has waited longer than `starvationTimeout` (plan U32). */
  readonly starving?: boolean;
  /** The board reserved for each item, by position, null for none (plan U32). */
  readonly reserved?: readonly (string | null)[];
}

/**
 * Boards for queued tickets, oldest first (plan KTD12): a ticket is served when its items and those of every
 * older ticket served in this round fit the boards together, so a freed board goes to the oldest ticket it can
 * serve, and a younger ticket is never left waiting because an older one took its board out of preference while
 * another would do. The served tickets' items then get boards by assignBoards over all of them in queue order.
 * `fits` decides per ticket, so a board reserved for one ticket fits only that one. Returns the board IDs of each
 * served ticket, by ticket ID.
 */
export function assignQueue(
  tickets: readonly { id: string; selectors: readonly Selector[] }[],
  boards: readonly CandidateBoard[],
  fits: TicketFits,
): Map<string, string[]> {
  // Each item keeps its ticket, so `fits` is asked for the ticket the item belongs to.
  type Item = { selector: Selector; ticketId: string };
  const selectorsOf = (items: readonly Item[]) => items.map((item) => item.selector);
  const fitsOf =
    (items: readonly Item[]): Fits =>
    (board, selector, index) => {
      const item = items[index];
      if (item === undefined) throw new Error(`assignQueue: no item ${index}`);
      return fits(board, selector, item.ticketId);
    };
  const served: { id: string; count: number }[] = [];
  let items: Item[] = [];
  for (const ticket of tickets) {
    const together = [...items, ...ticket.selectors.map((selector) => ({ selector, ticketId: ticket.id }))];
    if (!hasAssignment(selectorsOf(together), boards, fitsOf(together))) continue;
    served.push({ id: ticket.id, count: ticket.selectors.length });
    items = together;
  }
  const result = new Map<string, string[]>();
  const assignment = served.length === 0 ? [] : assignBoards(selectorsOf(items), boards, fitsOf(items));
  if (assignment === null) throw new Error("assignQueue: no assignment for tickets that fit together");
  let offset = 0;
  for (const ticket of served) {
    result.set(ticket.id, assignment.slice(offset, offset + ticket.count));
    offset += ticket.count;
  }
  return result;
}

/**
 * The boards to reserve for a starving ticket (plan U32): for each item, by position, a distinct board that `fits` it,
 * or null. As many items as possible get one (a maximum bipartite matching with augmenting paths), the boards
 * already reserved in `current` stay reserved while they still fit, and new boards are taken in preference order. An
 * augmenting path only moves a reserved board to another item, so the set of reserved boards never shrinks while
 * they fit.
 */
export function reserveBoards(
  selectors: readonly Selector[],
  boards: readonly CandidateBoard[],
  current: readonly (string | null)[],
  fits: Fits,
): (string | null)[] {
  const ordered = [...boards].sort(comparePreference);
  const lists = candidateLists(selectors, ordered, fits);
  const indexOf = new Map(ordered.map((board, index) => [board.id, index]));
  const itemOfBoard = new Map<number, number>();
  const boardOfItem: (number | null)[] = selectors.map(() => null);
  const match = (item: number, board: number) => {
    itemOfBoard.set(board, item);
    boardOfItem[item] = board;
  };
  selectors.forEach((_, item) => {
    const id = current[item];
    const board = id === null || id === undefined ? undefined : indexOf.get(id);
    if (board === undefined || itemOfBoard.has(board) || !lists[item]?.includes(board)) return;
    match(item, board);
  });
  const augment = (item: number, seen: Set<number>): boolean => {
    for (const board of lists[item] ?? []) {
      if (seen.has(board)) continue;
      seen.add(board);
      const other = itemOfBoard.get(board);
      if (other === undefined || augment(other, seen)) {
        match(item, board);
        return true;
      }
    }
    return false;
  };
  selectors.forEach((_, item) => {
    if (boardOfItem[item] === null) augment(item, new Set());
  });
  return boardOfItem.map((board) => (board === null ? null : (ordered[board] as CandidateBoard).id));
}

/** What one pass over the queue does: the grants, and the boards reserved for the starving ticket. */
export interface QueuePlan {
  /** The board IDs granted to each served ticket, in item order, by ticket ID. */
  readonly grants: Map<string, string[]>;
  /** The reserving ticket and the board reserved for each of its items; null when no ticket reserves any. */
  readonly reservation: { readonly ticketId: string; readonly boards: (string | null)[] } | null;
}

/**
 * One pass over the queue (plan KTD12, U32). The tickets up to the oldest starving one are served as in
 * assignQueue, over the allocatable boards. When that starving ticket is not served, it reserves the boards left
 * that it can use (reserveBoards) and the younger tickets are served from what remains, so single requests no longer
 * overtake it; when it is served, the next starving ticket takes its place. Only one ticket reserves boards at a time,
 * so two starving tickets never split the boards both need: the older one is served first. A board reserved
 * for a ticket is allocatable to that ticket alone, older tickets included; a reservation the snapshot names for
 * another ticket than the oldest starving one is void. `fits` decides which board may serve which ticket,
 * isAllocatableTo by default; the engine narrows it for long tickets under the per-chip cap (plan U27).
 */
export function planQueue(
  tickets: readonly QueuedTicket[],
  boards: readonly CandidateBoard[],
  fits: TicketFits = isAllocatableTo,
): QueuePlan {
  const reserving = tickets.find((ticket) => ticket.starving === true)?.id ?? null;
  let pool = boards.map((board) =>
    board.reservedFor === null || board.reservedFor === reserving ? board : { ...board, reservedFor: null },
  );
  const grants = new Map<string, string[]>();
  let start = 0;
  for (;;) {
    const found = tickets.findIndex((ticket, index) => index >= start && ticket.starving === true);
    const end = found === -1 ? tickets.length : found + 1;
    const served = assignQueue(tickets.slice(start, end), pool, fits);
    const taken = new Set<string>();
    for (const [id, boardIds] of served) {
      grants.set(id, boardIds);
      for (const boardId of boardIds) taken.add(boardId);
    }
    pool = pool.filter((board) => !taken.has(board.id));
    const starving = tickets[found];
    if (starving === undefined) return { grants, reservation: null };
    if (served.has(starving.id)) {
      pool = pool.map((board) => (board.reservedFor === starving.id ? { ...board, reservedFor: null } : board));
      start = end;
      continue;
    }
    const reserved = reserveBoards(starving.selectors, pool, starving.reserved ?? [], (board, selector) =>
      fits(board, selector, starving.id),
    );
    const reservedIds = new Set(reserved.filter((id) => id !== null));
    // A board reserved before that no longer fits the ticket is free for the others.
    pool = pool
      .filter((board) => !reservedIds.has(board.id))
      .map((board) => (board.reservedFor === null ? board : { ...board, reservedFor: null }));
    for (const [id, boardIds] of assignQueue(tickets.slice(end), pool, fits)) grants.set(id, boardIds);
    return { grants, reservation: { ticketId: starving.id, boards: reserved } };
  }
}

/** Whether the selectors could ever be served together by the boards that can be leased, busy ones included (plan KTD12). */
export function isSatisfiable(selectors: readonly Selector[], boards: readonly CandidateBoard[]): boolean {
  return hasAssignment(selectors, boards, isMatchable);
}

/**
 * How many boards `details.unavailable` of a `no_matching_board` error lists, like `nearMisses`;
 * `details.unavailableMore` counts the rest.
 */
const UNAVAILABLE_LIMIT = 3;

/** The hint of a `no_matching_board` error whose `details.unavailable` is not empty. */
export const UNAVAILABLE_HINT =
  "details.unavailable names the boards that match but cannot be leased now, and why; a request does not wait " +
  "for them. Tell the user which board needs the owner (unplugged, in error, tainted …) instead of retrying or " +
  "changing the selector, unless another board will do.";

/**
 * The `no_matching_board` error for selectors that are not satisfiable (plan R22, AE3). It describes the first selector
 * that no eligible board matches on its own; when each matches some board but not all at once, the first selector, with
 * a message that says so. `details` is `NoMatchingBoardDetails` built from the boards eligible for that selector, plus
 * `item`, the selector's index in the request, and `unavailable`, the boards that match that selector but are not
 * eligible (plan KTD12), with `unavailableMore` for those it leaves out. When the selector names such a board by ID,
 * the message names the board and its state; when only such boards match, it counts them by state.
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
  const unavailable = boards.filter((board) => !isEligible(board, selector) && matchesSelector(selector, board));
  return new BoardyardError("no_matching_board", {
    ...(alone === -1
      ? { message: `The farm has too few boards to serve all ${selectors.length} items at once.` }
      : unavailable.length > 0
        ? { message: unavailableMessage(selector, unavailable, selectors.length > 1 ? item : null) }
        : selectors.length > 1
          ? { message: `No board matches item ${item + 1} of the request.` }
          : {}),
    ...(unavailable.length > 0 ? { hint: UNAVAILABLE_HINT } : {}),
    details: {
      ...noMatchingBoardDetails(selector, eligible),
      unavailable: unavailable.slice(0, UNAVAILABLE_LIMIT).map(unavailableBoard),
      unavailableMore: Math.max(0, unavailable.length - UNAVAILABLE_LIMIT),
      item,
    },
  });
}

/** A board of `details.unavailable`, with the reason `GET /boards` gives it. */
function unavailableBoard(board: CandidateBoard): UnavailableBoard {
  return {
    ...boardState(board),
    lastSeenAt: board.status === "offline" ? new Date(board.lastSeenAt).toISOString() : null,
  };
}

/**
 * The board's status and why it cannot be granted now, as `GET /boards` gives them; `reserved` replaces whether it is
 * reserved for any ticket.
 */
export function boardState(
  board: CandidateBoard,
  reserved = board.reservedFor !== null,
): Omit<UnavailableBoard, "lastSeenAt"> {
  return {
    boardId: board.id,
    status: board.status,
    unavailableReason:
      board.excluded && board.lease === null
        ? unavailableReason("disabled")
        : unavailableReason(board.status, {
            detail: board.statusDetail,
            leaseMode: board.lease?.mode ?? null,
            recoverable: board.recoverable,
            reserved,
          }),
  };
}

/**
 * The state of a board that keeps requests from waiting for it: what it "is", and "a request does not wait for …".
 * An excluded board is named by its status when that alone keeps it out (`disabled`, `offline` …), and as excluded
 * from the pool only in a status that would otherwise count.
 */
function unavailableState(board: CandidateBoard): { is: string; board: string } {
  if (board.lease?.mode === "hold") return { is: "held by the owner", board: "a board the owner holds" };
  if (board.excluded && MATCHABLE_STATUSES.has(board.status)) {
    return { is: "excluded from the pool", board: "a board excluded from the pool" };
  }
  if (board.status === "error") return { is: "in error", board: "a board in error" };
  const article = /^[aeiou]/.test(board.status) ? "an" : "a";
  return { is: board.status, board: `${article} ${board.status} board` };
}

/**
 * The message of a `no_matching_board` error when boards match but none is eligible: the named board and its
 * state for a boardId selector, else how many matching boards are in each state. `item` is the selector's index
 * in a request of several items, null for a single one.
 */
function unavailableMessage(selector: Selector, unavailable: readonly CandidateBoard[], item: number | null): string {
  const named = isBoardIdSelector(selector) ? unavailable.find((board) => board.id === selector.boardId) : undefined;
  if (named !== undefined) {
    const state = unavailableState(named);
    const seen = named.status === "offline" ? ` (last seen ${new Date(named.lastSeenAt).toISOString()})` : "";
    // Named by a status that keeps it out by itself, an excluded board still needs the owner to put it back.
    const also =
      named.excluded &&
      named.lease?.mode !== "hold" &&
      !MATCHABLE_STATUSES.has(named.status) &&
      named.status !== "disabled"
        ? " It is also excluded from the pool."
        : "";
    const text = `${named.id} is ${state.is}${seen}; a request does not wait for ${state.board}.${also}`;
    return item === null ? `Board ${text}` : `Item ${item + 1} of the request: board ${text}`;
  }
  const counts = new Map<string, number>();
  for (const board of unavailable) {
    const state = unavailableState(board).is;
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const n = unavailable.length;
  const [only] = counts.keys();
  const why =
    counts.size === 1
      ? `${n} matching ${n === 1 ? "board is" : "boards are"} ${only}`
      : `${n} matching boards cannot be leased now (${[...counts].map(([state, count]) => `${count} ${state}`).join(", ")})`;
  const what = item === null ? "the selector" : `item ${item + 1} of the request`;
  return `No board that can be leased matches ${what}; ${why}.`;
}
