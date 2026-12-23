// Long leases (plan U27, R10, KTD3): the checks of `until` and the optional per-chip cap on boards that long leases
// hold. Pure functions over board snapshots, used by the engine for requests, renewals and queue passes. Documented
// in docs/features/leases-technical.md.

import { BoardyardError, durationText, type Selector } from "@boardyard/shared";
import { type CandidateBoard, comparePreference, type Fits } from "./allocator.ts";

/**
 * Checks a long lease's `until`: after `now`, at most `maxSeconds` after `start` (the grant, or the request for a
 * lease still to be granted), and not after the token's expiry. Throws `invalid_request` naming the field.
 */
export function checkUntil(
  until: Date,
  options: { now: Date; start: Date; maxSeconds: number; tokenExpiresAt: Date | null },
): void {
  const refuse = (message: string) => new BoardyardError("invalid_request", { message, details: { field: "until" } });
  if (until.getTime() <= options.now.getTime()) {
    throw refuse(`until must be in the future; the server's time is ${options.now.toISOString()}.`);
  }
  const latest = new Date(options.start.getTime() + options.maxSeconds * 1000);
  if (until.getTime() > latest.getTime()) {
    throw refuse(
      `until may be at most ${durationText(options.maxSeconds)} after the lease started: ${latest.toISOString()} at the latest.`,
    );
  }
  if (options.tokenExpiresAt !== null && until.getTime() > options.tokenExpiresAt.getTime()) {
    throw refuse(`until may not be after the token expires, at ${options.tokenExpiresAt.toISOString()}.`);
  }
}

/**
 * How many more boards long leases may take per chip under `cap`: the cap minus the boards long leases hold now,
 * by chip. Null when there is no cap. A board without a chip (generic serial) is never capped.
 */
export function longLeaseRoom(boards: readonly CandidateBoard[], cap: number | null): Map<string, number> | null {
  if (cap === null) return null;
  const room = new Map<string, number>();
  for (const board of boards) {
    if (board.chip === null) continue;
    if (!room.has(board.chip)) room.set(board.chip, cap);
    if (board.lease?.mode === "long") room.set(board.chip, (room.get(board.chip) ?? cap) - 1);
  }
  return room;
}

/** Whether a long lease may take `board` under `room` (longLeaseRoom): no cap, no chip, or room left for its chip. */
export function hasRoom(room: ReadonlyMap<string, number> | null, board: CandidateBoard): boolean {
  return room === null || board.chip === null || (room.get(board.chip) ?? 0) > 0;
}

/**
 * Takes the boards `boardIds` out of `room` for a long lease: true, with `room` lowered, when every chip has room for
 * the boards of it; false, with `room` unchanged, when one has not.
 */
export function takeRoom(
  room: Map<string, number> | null,
  boardIds: readonly string[],
  boards: readonly CandidateBoard[],
): boolean {
  if (room === null) return true;
  const wanted = new Map<string, number>();
  for (const id of boardIds) {
    const chip = boards.find((board) => board.id === id)?.chip ?? null;
    if (chip !== null) wanted.set(chip, (wanted.get(chip) ?? 0) + 1);
  }
  for (const [chip, count] of wanted) if ((room.get(chip) ?? 0) < count) return false;
  for (const [chip, count] of wanted) room.set(chip, (room.get(chip) ?? 0) - count);
  return true;
}

/**
 * Assigns a distinct board that `fits` to every selector, all or nothing, taking at most `room` boards of each chip
 * (longLeaseRoom; boards without a chip, and every board when `room` is null, are not limited): the board IDs in
 * selector order, or null when no such assignment exists. Unlike filtering the boards one by one with `hasRoom`, it
 * counts the boards of one chip that the items need together, so two C6 items under a room of one C6 get null. A
 * maximum flow with augmenting paths (items, then boards, then chips), boards tried in preference order
 * (comparePreference); a request has at most 8 items, so it finishes in at most 8 searches of the graph.
 */
export function assignUnderCap(
  selectors: readonly Selector[],
  boards: readonly CandidateBoard[],
  fits: Fits,
  room: ReadonlyMap<string, number> | null,
): string[] | null {
  const ordered = [...boards].sort(comparePreference);
  const chips = [...new Set(ordered.flatMap((board) => (board.chip === null ? [] : [board.chip])))];
  // Nodes: 0 the source, 1 the sink, then the items, the boards and the chips.
  const item = (i: number) => 2 + i;
  const boardNode = (b: number) => 2 + selectors.length + b;
  const chipNode = (c: number) => 2 + selectors.length + ordered.length + c;
  type Edge = { to: number; cap: number; rev: number };
  const graph: Edge[][] = Array.from({ length: 2 + selectors.length + ordered.length + chips.length }, () => []);
  const link = (from: number, to: number, cap: number) => {
    (graph[from] as Edge[]).push({ to, cap, rev: (graph[to] as Edge[]).length });
    (graph[to] as Edge[]).push({ to: from, cap: 0, rev: (graph[from] as Edge[]).length - 1 });
  };
  selectors.forEach((selector, i) => {
    link(0, item(i), 1);
    ordered.forEach((board, b) => {
      if (fits(board, selector, i)) link(item(i), boardNode(b), 1);
    });
  });
  ordered.forEach((board, b) => {
    const limited = room !== null && board.chip !== null;
    link(boardNode(b), limited ? chipNode(chips.indexOf(board.chip as string)) : 1, 1);
  });
  chips.forEach((chip, c) => {
    link(chipNode(c), 1, Math.max(0, room?.get(chip) ?? 0));
  });
  const augment = (node: number, seen: Set<number>): boolean => {
    if (node === 1) return true;
    seen.add(node);
    for (const edge of graph[node] as Edge[]) {
      if (edge.cap === 0 || seen.has(edge.to) || !augment(edge.to, seen)) continue;
      edge.cap -= 1;
      ((graph[edge.to] as Edge[])[edge.rev] as Edge).cap += 1;
      return true;
    }
    return false;
  };
  for (let i = 0; i < selectors.length; i++) if (!augment(0, new Set())) return null;
  return selectors.map((_, i) => {
    const used = (graph[item(i)] as Edge[]).find((edge) => edge.to !== 0 && edge.cap === 0);
    if (used === undefined) throw new Error("assignUnderCap: an item without a board after a full flow");
    return (ordered[used.to - boardNode(0)] as CandidateBoard).id;
  });
}

/** The `long_lease_limit` answer to a long request the per-chip cap refuses (plan R10, KTD17). */
export function longLeaseLimitError(cap: number, room: ReadonlyMap<string, number>): BoardyardError {
  const full = [...room].filter(([, left]) => left <= 0).map(([chip]) => chip);
  return new BoardyardError("long_lease_limit", {
    message: `Long leases may hold at most ${cap} boards of each chip at once${
      full.length === 0
        ? "; the request needs more boards of one chip than the limit leaves"
        : `; the limit is reached for ${full.join(", ")}`
    }.`,
    details: { limit: cap, chips: full },
  });
}
