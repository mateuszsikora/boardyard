// `by boards` (plan U17): the farm's boards, their state, and why one cannot be leased now. Documented in
// docs/features/cli-user.md.

import { type Board, BoardListSchema } from "@boardyard/shared";
import { parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { chipOf, printable, table } from "../output.ts";

const HELP = `Usage: by boards [--json]

List the farm's boards: ID, chip and its silicon revision, slot, interfaces, what a power cycle does, status, queue
length and tags, and who holds each (with the lease's label, if it has one) or why it cannot be leased now. POWER is
the board's capabilities.power_cycle: "real" where its slot cuts power, so a cycle is a power-on; "emulated" where
it cannot, so a cycle is at most a reset; "none" where the board cannot be reset either. The note says "keeps firmware"
on a board whose cleanup after a lease only resets it: it is not erased, so the next user gets your firmware and
flash as you left them. --json prints {"boards": [...]}, the answer of GET /api/v1/boards, with each board's
cleanup ("full", "reset", or null for a generic-serial board) in "cleanup" and its hardware (chip model, package,
revision, features, crystal, MAC and flash) in "hardware".
`;

/** The note of a board whose cleanup after a lease is a reset only: the next user gets its firmware and flash. */
export const KEEPS_FIRMWARE = "keeps firmware";

/**
 * Who holds the board or why it cannot be leased, and `keeps firmware` where its cleanup only resets it; the
 * reason's closing full stop goes, so the two read `… out of the pool; keeps firmware`.
 */
function note(board: Board): string {
  const reason = state(board);
  if (board.cleanup !== "reset") return reason;
  return reason === "" ? KEEPS_FIRMWARE : `${reason.replace(/\.$/, "")}; ${KEEPS_FIRMWARE}`;
}

function state(board: Board): string {
  if (board.holder !== null) {
    const until = board.holder.idleExpiresAt ?? board.holder.until ?? board.holder.hardExpiresAt;
    const label = board.holder.label === null ? "" : ` (${printable(board.holder.label)})`;
    return `held by ${board.holder.owner.name}${label}${until === null ? "" : ` until ${until}`}`;
  }
  return board.unavailableReason?.message ?? "";
}

export function boardsTable(boards: readonly Board[]): string {
  const rows = [["BOARD", "CHIP", "SLOT", "INTERFACES", "POWER", "STATUS", "QUEUE", "TAGS", "NOTE"]];
  for (const board of boards) {
    rows.push([
      board.id,
      chipOf(board),
      board.slot ?? "-",
      board.interfaces.map((i) => i.type).join(",") || "-",
      board.capabilities.power_cycle,
      board.status,
      String(board.queueLength),
      board.tags.join(",") || "-",
      note(board),
    ]);
  }
  return table(rows);
}

export const boardsCommand: Command = {
  name: "boards",
  summary: "List the boards and their state.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, {});
    if (parsed.positionals.length > 0) throw usage(`by boards takes no arguments, not ${parsed.positionals[0]}.`);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const list = await ctx.client.call("listBoards", BoardListSchema);
        ctx.out.result(list, () => (list.boards.length === 0 ? "" : boardsTable(list.boards)));
        if (list.boards.length === 0) ctx.out.note("The farm has no boards.");
        return 0;
      },
    };
  },
};
