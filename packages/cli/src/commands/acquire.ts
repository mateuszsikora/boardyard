// `by acquire` (plan U17, KTD11): lease a board that matches a selector, waiting for one in the queue when every
// matching board is busy. Documented in docs/features/cli-user.md.

import { leaseWish, parseCommand, SELECTOR_HELP, SELECTOR_OPTIONS, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { acquire, describeLease } from "../lease.ts";

const HELP = `Usage: by acquire [selector] [--wait DURATION] [--json]

Lease a board that matches the selector and print the lease ID (--json: the lease object). The lease ends after
--idle-timeout without activity; end it yourself with by release LEASE.

${SELECTOR_HELP}`;

export const acquireCommand: Command = {
  name: "acquire",
  summary: "Lease a board, or wait in the queue for one; prints the lease ID.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, SELECTOR_OPTIONS);
    if (parsed.positionals.length > 0) throw usage(`by acquire takes no arguments, not ${parsed.positionals[0]}.`);
    const wish = leaseWish(parsed.values);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const lease = await acquire(ctx, wish);
        ctx.out.note(describeLease(lease));
        ctx.out.result(lease, () => `${lease.id}\n`);
        return 0;
      },
    };
  },
};
