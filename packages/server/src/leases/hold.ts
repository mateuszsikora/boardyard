// Manual holds (docs/spec.md, "Manual hold from the UI"; plan R9, U26, KTD12): which boards the owner can hold, and
// what placing a hold does to a lease the board has. The lease engine's `placeHold` writes the hold; this module
// decides. A hold is a lease of the owner with mode `hold` and no idle or maxDuration deadline; there are no priority
// tickets, so a board an agent holds is taken only by force release. Documented in
// docs/features/leases-technical.md.

import { type BoardStatus, BoardyardError, HOLDABLE_STATUSES, type LeaseMode, type Owner } from "@boardyard/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { Queryable } from "../db/repository.ts";
import { lease, leaseItem } from "../db/schema.ts";
import type { LeaseRow } from "./store.ts";

/** The end detail of a lease the owner force-released to hold its board. */
export const HOLD_DETAIL = "hold";

/** Statuses of a board under a lease whose lease a hold can take over. */
const HANDOVER_STATUSES: ReadonlySet<BoardStatus> = new Set<BoardStatus>(["leased", "offline"]);

/** What `placeHold` does: answer the hold already there, or end the board's lease (if any) and hold the board. */
export type HoldDecision =
  | { kind: "existing"; leaseId: string }
  | { kind: "new"; end: { leaseId: string; reason: "released" | "revoked_by_user" } | null };

/** The active lease that holds `boardId`, if any. */
export function activeLeaseOn(q: Queryable, boardId: string): LeaseRow | undefined {
  return q
    .select({ lease })
    .from(leaseItem)
    .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
    .where(and(eq(leaseItem.boardId, boardId), isNull(lease.endedAt)))
    .get()?.lease;
}

const describeOwner = (owner: Owner) => (owner.kind === "owner" ? "the owner" : `token ${owner.name}`);

/**
 * Decides a hold on `boardId` for `caller` (plan U26). A board already held is answered with its hold. A board under
 * the caller's own lease (a ticket of the owner was granted) hands that lease over: it ends `released`. A board under
 * another owner's lease needs `forceRelease`, and that lease ends `revoked_by_user`; without it the request is
 * refused, since there are no priority tickets (plan KTD12). A board without a lease must be in HOLDABLE_STATUSES
 * (`free`, `unidentified`, `disabled`, `powered_off`, `offline`): a board being cleaned, probed or power-cycled has to
 * finish first, and one in `error`, `tainted` or `unreachable` has to be recovered first, because a hold would hide
 * why it left the pool. A free board reserved for a starving ticket (plan U32) can be held; the queue then reserves
 * another board for that ticket.
 * Refusals are `board_unavailable`.
 */
export function decideHold(
  target: { boardId: string; status: BoardStatus; active: { id: string; mode: LeaseMode; owner: Owner } | null },
  caller: Owner,
  forceRelease: boolean,
): HoldDecision {
  const { boardId, status, active } = target;
  const refuse = (message: string, hint: string) =>
    new BoardyardError("board_unavailable", { message, hint, details: { status } });
  if (active?.mode === "hold") return { kind: "existing", leaseId: active.id };
  if (active !== null) {
    if (!HANDOVER_STATUSES.has(status)) {
      throw refuse(`Board ${boardId} cannot be held now: it is ${status}.`, "Try again once it has finished.");
    }
    const own = active.owner.kind === caller.kind && active.owner.name === caller.name;
    if (own) return { kind: "new", end: { leaseId: active.id, reason: "released" } };
    if (!forceRelease) {
      throw refuse(
        `Board ${boardId} is leased by ${describeOwner(active.owner)}.`,
        `Force release and hold it (forceRelease: true ends that lease, revoked_by_user), or queue a ticket for the board ({"selector": {"boardId": "${boardId}"}}) and hold it once it is granted.`,
      );
    }
    return { kind: "new", end: { leaseId: active.id, reason: "revoked_by_user" } };
  }
  if (HOLDABLE_STATUSES.has(status)) return { kind: "new", end: null };
  if (status === "tainted") {
    throw refuse(`Board ${boardId} cannot be held: it is tainted.`, "Re-baseline the board first.");
  }
  if (status === "error" || status === "unreachable") {
    throw refuse(`Board ${boardId} cannot be held: it is ${status}.`, "Retry the board first.");
  }
  throw refuse(`Board ${boardId} cannot be held now: it is ${status}.`, "Try again once it has finished.");
}
