// What keeps a lease or a board from starting another operation, and the `board_busy_operation` error that names it:
// flash, reset and power actions run one at a time per lease (docs/decisions/leases.md), so the board a refused
// request names is often not the one that is busy (#215). Documented in docs/features/leases-technical.md.

import { BoardyardError } from "@boardyard/shared";

/**
 * What occupies a board: an operation on it, the capture window that is still open after a power action, a reset its
 * tunnel asked for, or its USB device being away in the registry's re-enumeration window.
 */
export type OccupationKind = "flash" | "reset" | "power" | "power_capture" | "tunnel_reset" | "away";

export type Occupation = {
  readonly kind: OccupationKind;
  /** Null for a flash whose upload has not named its board yet. */
  readonly boardId: string | null;
};

const PER_LEASE = "and a lease runs one operation at a time";

/** The `board_busy_operation` of a request that `occupation` refuses; the table's message when it is not known. */
export function busyError(occupation: Occupation | null): BoardyardError {
  if (occupation === null) return new BoardyardError("board_busy_operation");
  const { kind, boardId } = occupation;
  const busy = (message: string, hint?: string) =>
    new BoardyardError("board_busy_operation", { message, ...(hint === undefined ? {} : { hint }) });
  switch (kind) {
    case "flash":
      return busy(`${boardId === null ? "Another flash" : `A flash of ${boardId}`} is running, ${PER_LEASE}.`);
    case "reset":
      return busy(`A reset of ${boardId} is running, ${PER_LEASE}.`);
    case "power":
      return busy(`A power action on ${boardId} is running, ${PER_LEASE}.`);
    case "power_capture":
      return busy(`The capture of a power action on ${boardId} is still recording, ${PER_LEASE}.`);
    case "tunnel_reset":
      return busy(
        `A reset of ${boardId} through its tunnel is running, and a board runs one operation at a time.`,
        "Try again when the tool connected to the board's tunnel has reset it.",
      );
    case "away":
      return busy(
        `The USB device of ${boardId} has left and not come back yet, and no operation of the lease starts until it does.`,
        "Try again in 10 seconds; a board still away by then counts as unplugged, which ends every lease but an owner's hold.",
      );
  }
}
