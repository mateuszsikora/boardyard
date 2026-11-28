// Why a board cannot be granted now (plan R22): the `unavailableReason` of `board.status` events and, from plan
// U11, of board responses. Documented in docs/features/leases-technical.md.

import type { BoardStatus, LeaseMode, UnavailableReason, UnavailableReasonCode } from "@boardyard/shared";

const REASONS: Partial<Record<BoardStatus, [UnavailableReasonCode, string]>> = {
  leased: ["leased", "The board is leased."],
  power_cycling: ["power_cycling", "The board is being power cycled under a lease."],
  cleaning: ["cleaning", "The board is being cleaned after a lease."],
  probing: ["probing", "The board is being identified."],
  disabled: ["disabled", "The board is excluded from the pool."],
  error: ["error", "The board failed a check and is out of the pool."],
  tainted: ["tainted", "The board's eFuses changed after a lease; it is out of the pool."],
  unreachable: ["unreachable", "The board does not respond; hold BOOT and press reset on it."],
  offline: ["offline", "The board is unplugged."],
};

/**
 * The reason for a board in `status`, or null when it can be granted (`free`, `powered_off`, and `unidentified`,
 * which generic-serial selectors can get). `detail` `flash_worn` on an `error` board and a `hold` lease on a
 * leased board give their own codes.
 */
export function unavailableReason(
  status: BoardStatus,
  detail: string | null = null,
  leaseMode: LeaseMode | null = null,
): UnavailableReason | null {
  if (status === "error" && detail === "flash_worn") {
    return { code: "flash_worn", message: "The board's flash looks worn out; it is out of the pool." };
  }
  if (status === "leased" && leaseMode === "hold") return { code: "held", message: "The owner holds the board." };
  const reason = REASONS[status];
  return reason === undefined ? null : { code: reason[0], message: reason[1] };
}
