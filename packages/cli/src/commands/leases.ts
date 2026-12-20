// `by leases` (#162): the token's active leases and its tickets waiting in the queue, so an agent finds a lease
// again without its printed ID and sees that nothing is left held before it finishes. Each lease is marked whether
// this agent session requested it, as list_my_leases marks it (docs/decisions/leases.md). Listing is not activity.
// Documented in docs/features/cli-user.md.

import { type Lease, LeaseListSchema, MAX_LEASE_LIST, type Ticket, TicketListSchema } from "@boardyard/shared";
import { itemText, parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { printable, table } from "../output.ts";

const HELP = `Usage: by leases [--json]

List your token's active leases and its tickets waiting in the queue. A lease row has its ID, boards, mode, state
("unclaimed" while a lease granted from the queue waits for its first call), when it ends without activity
(IDLE-END), when it ends at the latest (LATEST-END: maxDuration, or the --until of a long lease), whether this
agent session requested it (THIS-SESSION) and its label; "-" where there is no such time. Other agent sessions
on this machine usually share your token, so the list can hold their leases: THIS-SESSION is "yes" only for a
lease requested with this session's BOARDYARD_SESSION or harness session ID (CLAUDE_CODE_SESSION_ID), and "no"
for every lease when by has neither. Use or release only a lease whose ID you kept or whose label you set.
A ticket row has its ID, place in the queue, state, mode, one selector per board
in the --item form (";" between boards), and its label; a ticket lives only while the by acquire, by run, by exec
or by mcp that waits with it sends heartbeats. Listing is not activity: it keeps no lease alive. With nothing
held, stdout stays empty and a note says so. --json prints {"session": ..., "leases": [...], "tickets": [...]}:
the session by sends (null without one), the leases of GET /api/v1/leases?owner=me&active=true each with
"thisSession", and the tickets of GET /api/v1/tickets?owner=me.
`;

/** The message when the caller holds no lease and waits in no queue. */
export const NOTHING_HELD = "You hold no leases and have no tickets in the queue.";

function leaseState(lease: Lease): string {
  return lease.claimedAt === null ? `${lease.state} (unclaimed)` : lease.state;
}

/** A lease of the token, marked whether this agent session requested it. */
export type MyLease = Lease & { thisSession: boolean };

/** Marks each lease whether `session`, the agent session `by` sends, requested it; none when `session` is null. */
export function markSession(leases: readonly Lease[], session: string | null): MyLease[] {
  return leases.map((lease) => ({ ...lease, thisSession: session !== null && lease.session === session }));
}

export function leasesTable(leases: readonly MyLease[]): string {
  const rows = [["LEASE", "BOARDS", "MODE", "STATE", "IDLE-END", "LATEST-END", "THIS-SESSION", "LABEL"]];
  for (const lease of leases) {
    rows.push([
      lease.id,
      lease.items.map((item) => item.board.id).join(","),
      lease.mode,
      leaseState(lease),
      lease.idleExpiresAt ?? "-",
      lease.until ?? lease.hardExpiresAt ?? "-",
      lease.thisSession ? "yes" : "no",
      lease.label === null ? "-" : printable(lease.label),
    ]);
  }
  return table(rows);
}

export function ticketsTable(tickets: readonly Ticket[]): string {
  const rows = [["TICKET", "POSITION", "STATE", "MODE", "ITEMS", "LABEL"]];
  for (const ticket of tickets) {
    rows.push([
      ticket.id,
      ticket.position === null ? "-" : String(ticket.position),
      ticket.state,
      ticket.mode,
      ticket.items.map(itemText).join(";"),
      ticket.label === null ? "-" : printable(ticket.label),
    ]);
  }
  return table(rows);
}

export const leasesCommand: Command = {
  name: "leases",
  summary: "List your active leases and your tickets in the queue.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, {});
    if (parsed.positionals.length > 0) throw usage(`by leases takes no arguments, not ${parsed.positionals[0]}.`);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        // Tickets first, then leases: a ticket granted between the two reads shows in both lists rather than in
        // neither, so a check that nothing is left held never misses the lease it got.
        const { tickets } = await ctx.client.call("listTickets", TicketListSchema, { query: { owner: "me" } });
        const list = await ctx.client.call("listLeases", LeaseListSchema, {
          query: { owner: "me", active: "true", limit: String(MAX_LEASE_LIST) },
        });
        const session = ctx.client.agentSession;
        const leases = markSession(list.leases, session);
        ctx.out.result({ session, leases, tickets }, () =>
          [leases.length > 0 ? leasesTable(leases) : "", tickets.length > 0 ? ticketsTable(tickets) : ""]
            .filter((part) => part !== "")
            .join("\n"),
        );
        if (leases.length === 0 && tickets.length === 0) ctx.out.note(NOTHING_HELD);
        return 0;
      },
    };
  },
};
