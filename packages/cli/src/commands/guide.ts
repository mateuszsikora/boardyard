// `by guide` (plan U34, R25): prints the agent instructions of this version of `by`, which the boardyard skill sends
// the agent to. Needs no server. Documented in docs/features/cli-user.md and docs/guides/agent-instructions.md.

import packageJson from "../../package.json" with { type: "json" };
import { parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { GUIDE } from "../guide.ts";

const HELP = `Usage: by guide [--json]

Print the instructions for a coding agent that uses the farm through by or by mcp: how to choose, lease,
flash and release a board, keep a lease alive, read its serial output, and which errors not to retry.
They are written for this version of by. It needs neither the server nor a token. --json prints
{"version", "guide"}. To let an agent find them by itself, run by skill install.
`;

export const guideCommand: Command = {
  name: "guide",
  summary: "Print the instructions for coding agents.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, {});
    if (parsed.positionals.length > 0) throw usage(`by guide takes no arguments, not ${parsed.positionals[0]}.`);
    return {
      globals: parsed.values,
      local: async (ctx) => {
        ctx.out.result({ version: packageJson.version, guide: GUIDE }, () => GUIDE);
        return 0;
      },
    };
  },
};
