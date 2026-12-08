// `by boards` (plan U17): the farm's boards, their state, and why one cannot be leased now. Documented in
// docs/features/cli-user.md.

import { type Board, BoardListSchema } from "@boardyard/shared";
import { parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { chipOf, table } from "../output.ts";

const HELP = `Usage: by boards [--json]

List the farm's boards: ID, chip and its silicon revision, slot, interfaces, status, queue length and tags, and who
holds each or why it cannot be leased now. --json prints {"boards": [...]}, the answer of GET /api/v1/boards, with
each board's hardware (chip model, package, revision, features, crystal, MAC and flash) in "hardware".
`;

function note(board: Board): string {
  if (board.holder !== null) {
    const until = board.holder.idleExpiresAt ?? board.holder.until ?? board.holder.hardExpiresAt;
    return `held by ${board.holder.owner.name}${until === null ? "" : ` until ${until}`}`;
  }
  return board.unavailableReason?.message ?? "";
}

export function boardsTable(boards: readonly Board[]): string {
  const rows = [["BOARD", "CHIP", "SLOT", "INTERFACES", "STATUS", "QUEUE", "TAGS", "NOTE"]];
  for (const board of boards) {
    rows.push([
      board.id,
      chipOf(board),
      board.slot ?? "-",
      board.interfaces.map((i) => i.type).join(",") || "-",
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
