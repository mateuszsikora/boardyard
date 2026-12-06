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
 * The `unreachable` message of a board with a UART bridge (`recoverable`): esptool's auto-reset reaches download
 * mode through DTR and RTS by itself, so something holds EN or GPIO0, or the board has no auto-reset circuit.
 */
const UNREACHABLE_UART_MESSAGE =
  "The board does not enter download mode; release EN and GPIO0 (or whatever holds them), then retry the board. " +
  "Only a board without auto-reset needs BOOT held while it resets.";

/** The `status_detail` of a board that is `probing` while the power verification tests its slot (plan U29). */
export const POWER_VERIFICATION = "power_verification";

/**
 * What else about a board decides its reason: its `status_detail`, its holder's lease mode, `recoverable`, and
 * whether it is reserved for a starving ticket (plan U32).
 */
export interface UnavailableContext {
  readonly detail?: string | null;
  readonly leaseMode?: LeaseMode | null;
  readonly recoverable?: boolean;
  readonly reserved?: boolean;
}

/** Statuses in which a board reserved for a starving ticket waits for it. */
const RESERVABLE: ReadonlySet<BoardStatus> = new Set(["free", "powered_off", "unidentified"]);

/**
 * The reason for a board in `status`, or null when it can be granted (`free`, `powered_off`, and `unidentified`,
 * which generic-serial selectors can get). `detail` `flash_worn` on an `error` board, `power_verification` on a `probing` one, and a `hold` lease on a
 * leased board give their own codes; an `unreachable` board that is `recoverable` gets the UART bridge's message;
 * a board that could be granted but is reserved for a starving ticket is `reserved`.
 */
export function unavailableReason(status: BoardStatus, context: UnavailableContext = {}): UnavailableReason | null {
  if (context.reserved === true && RESERVABLE.has(status)) {
    return { code: "reserved", message: "The board is reserved for a multi-item request that has waited too long." };
  }
  if (status === "error" && context.detail === "flash_worn") {
    return { code: "flash_worn", message: "The board's flash looks worn out; it is out of the pool." };
  }
  if (status === "probing" && context.detail === POWER_VERIFICATION) {
    return { code: "probing", message: "The farm is testing whether the board's slot can cut its power." };
  }
  if (status === "leased" && context.leaseMode === "hold") {
    return { code: "held", message: "The owner holds the board." };
  }
  if (status === "unreachable" && context.recoverable === true) {
    return { code: "unreachable", message: UNREACHABLE_UART_MESSAGE };
  }
  const reason = REASONS[status];
  return reason === undefined ? null : { code: reason[0], message: reason[1] };
}
