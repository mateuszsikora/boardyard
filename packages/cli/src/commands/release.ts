// `by release` (plan U17): end a lease, so its boards are cleaned and go back to the pool. Documented in
// docs/features/cli-user.md.

import { BoardyardError, LeaseListSchema, MAX_LEASE_LIST } from "@boardyard/shared";
import { parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { releaseLease } from "../lease.ts";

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
        let lease = await releaseLease(ctx, leaseId);
        if (lease === null) {
          // The ended lease, for --json; listing leases is not activity on them.
          const list = await ctx.client.call("listLeases", LeaseListSchema, {
            query: { owner: "me", active: "false", limit: String(MAX_LEASE_LIST) },
          });
          lease = list.leases.find((each) => each.id === leaseId) ?? null;
          if (lease === null) {
            // Without reason `released`: that is the registry's done answer, which would read as success.
            throw new BoardyardError("lease_ended", {
              message: `Lease ${leaseId} was released long ago; it is not among your newest ${MAX_LEASE_LIST} leases.`,
              details: { endReason: "released" },
            });
          }
          ctx.out.note(`Lease ${leaseId} was already released.`);
        } else ctx.out.note(`Released lease ${leaseId}.`);
        ctx.out.result(lease, () => "");
        return 0;
      },
    };
  },
};
