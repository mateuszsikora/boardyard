// `by power` (plan U17, KTD14): switch a leased board's slot power off or on, or power-cycle it. Documented in
// docs/features/cli-user.md.

import { PowerActionSchema, PowerResultSchema } from "@boardyard/shared";
import { parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";

const HELP = `Usage: by power LEASE off|on|cycle [--board BOARD_ID] [--json]

Switch the power of the leased board's slot off or on, or cycle it. On a slot that cannot cut its power, cycle
resets the board through RTS instead, and the result says so (emulated). --json prints the power result.

  --board BOARD_ID    The board of a lease that holds several.
`;

export const powerCommand: Command = {
  name: "power",
  summary: "Power a leased board off, on, or cycle it.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, { board: { type: "string" } });
    const [leaseId, actionText, ...rest] = parsed.positionals;
    if (leaseId === undefined || actionText === undefined)
      throw usage("by power needs a lease ID and off, on or cycle.");
    if (rest.length > 0) throw usage(`by power takes a lease ID and an action, not also ${rest[0]}.`);
    const action = PowerActionSchema.safeParse(actionText);
    if (!action.success) throw usage(`The power action is off, on or cycle, not ${actionText}.`);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const result = await ctx.client.call("powerBoard", PowerResultSchema, {
          params: { id: leaseId },
          json: { action: action.data, ...(parsed.values.board === undefined ? {} : { board: parsed.values.board }) },
        });
        const emulated = result.emulated
          ? " (emulated: the slot cannot cut power, so the board was reset through RTS)"
          : "";
        ctx.out.note(`Power ${result.action} on ${result.boardId} done${emulated}; power is ${result.state}.`);
        ctx.out.result(result, () => "");
        return 0;
      },
    };
  },
};
