// `by release` (plan U17): end a lease, so its boards are cleaned and go back to the pool. Documented in
// docs/features/cli-user.md.

import { parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { releasedLease } from "../lease.ts";

const HELP = `Usage: by release LEASE [--json]

Release the lease: its boards are cleaned and go back to the pool. Releasing a lease that was already
released succeeds too, unless it is no longer among your newest 1000 leases (exit 5). --json prints
the ended lease.
`;

export const releaseCommand: Command = {
  name: "release",
  summary: "Release a lease.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, {});
    const [leaseId, ...rest] = parsed.positionals;
    if (leaseId === undefined) throw usage("by release needs a lease ID.");
    if (rest.length > 0) throw usage(`by release takes one lease ID, not also ${rest[0]}.`);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const { lease, already } = await releasedLease(ctx, leaseId);
        ctx.out.note(already ? `Lease ${leaseId} was already released.` : `Released lease ${leaseId}.`);
        ctx.out.result(lease, () => "");
        return 0;
      },
    };
  },
};
