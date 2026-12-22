// `by acquire` (plan U17, U32, U27, KTD11): lease a board that matches a selector, or several boards at once with
// repeated `--item`, or a long lease with `--until`, waiting in the queue when the boards are busy. Documented in
// docs/features/cli-user.md.

import { ACQUIRE_OPTIONS, ITEM_HELP, leaseWish, parseCommand, SELECTOR_HELP, UNTIL_HELP, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { acquire, describeLease, releaseInterrupted } from "../lease.ts";

const HELP = `Usage: by acquire [selector | --item SELECTOR...] [--until TIME] [--wait DURATION] [--json]

Lease a board that matches the selector, or one board per --item, all at once, and print the lease ID (--json:
the lease object). The lease ends after --idle-timeout without activity, or with --until at TIME; end it
yourself with by release LEASE. When by is interrupted or cannot write the ID, it releases the lease itself.
Name a board of a multi-board lease with --board BOARD_ID on attach, monitor, flash, reset and power.

${SELECTOR_HELP}
${ITEM_HELP}
${UNTIL_HELP}`;

export const acquireCommand: Command = {
  name: "acquire",
  summary: "Lease a board (several with --item, a long lease with --until), or wait in the queue; prints the lease ID.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, ACQUIRE_OPTIONS);
    if (parsed.positionals.length > 0) throw usage(`by acquire takes no arguments, not ${parsed.positionals[0]}.`);
    const wish = leaseWish(parsed.values);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const lease = await acquire(ctx, wish);
        ctx.out.note(describeLease(lease));
        // Interrupted before the caller has the lease's ID, e.g. because the reader of the output went away: the
        // caller cannot release the lease, so by does.
        await ctx.out.flushed();
        if (!ctx.signal.aborted) {
          ctx.out.result(lease, () => `${lease.id}\n`);
          await ctx.out.flushed();
        }
        if (ctx.signal.aborted) {
          await releaseInterrupted(ctx, lease.id);
          throw ctx.signal.reason;
        }
        return 0;
      },
    };
  },
};
