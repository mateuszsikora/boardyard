// The Sessions view (plan U25, R14; docs/spec.md, "UI"; docs/features/web-ui-user.md): every owner's leases, active
// ones first, then the ended ones with their end reason, newest first, and the serial log of each of their boards
// to download (`GET /api/v1/leases?owner=all`, `GET /api/v1/leases/:id/session-log`).

import type { Lease } from "@boardyard/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { leasesQuery, SESSION_LIST_LIMIT } from "../api/queries.ts";
import { DownloadLogButton } from "../components/download-log.tsx";
import { QueryState } from "../components/query-state.tsx";
import { formatOwner, formatRemaining, formatTime, hardDeadline, useNow } from "../lib/format.ts";

/** Active leases first, then ended ones, each newest first. */
export function sessionOrder(leases: readonly Lease[]): Lease[] {
  const newest = (a: Lease, b: Lease) => b.createdAt.localeCompare(a.createdAt);
  return [
    ...leases.filter((lease) => lease.ended === null).sort(newest),
    ...leases.filter((lease) => lease.ended !== null).sort(newest),
  ];
}

function SessionRow({ lease, now }: { lease: Lease; now: number }) {
  const deadline = lease.ended === null ? hardDeadline(lease) : null;
  return (
    <tr className="border-t align-top" data-lease={lease.id}>
      <td className="px-4 py-2 font-mono text-xs">{lease.id}</td>
      <td className="px-4 py-2">{formatOwner(lease.owner)}</td>
      <td className="px-4 py-2">{lease.mode}</td>
      <td className="px-4 py-2">{lease.label ?? "–"}</td>
      <td className="px-4 py-2">{formatTime(lease.createdAt)}</td>
      <td className="px-4 py-2">
        {lease.ended === null ? (
          <span className="tabular-nums">
            active{deadline === null ? "" : `, ends in ${formatRemaining(deadline, now)} at most`}
          </span>
        ) : (
          formatTime(lease.ended.at)
        )}
      </td>
      <td className="px-4 py-2" data-field="end-reason">
        {lease.ended === null ? (
          "–"
        ) : (
          <>
            <code>{lease.ended.reason}</code>
            {lease.ended.detail === null ? null : (
              <span className="text-muted-foreground"> ({lease.ended.detail})</span>
            )}
          </>
        )}
      </td>
      <td className="px-4 py-2">
        <ul className="grid gap-1">
          {lease.items.map((item) => (
            <li key={item.board.id} className="flex items-center gap-2">
              <Link
                to="/boards/$boardId"
                params={{ boardId: item.board.id }}
                className="font-mono text-xs hover:underline"
              >
                {item.board.id}
              </Link>
              <DownloadLogButton leaseId={lease.id} boardId={item.board.id} label="Log" />
            </li>
          ))}
        </ul>
      </td>
    </tr>
  );
}

export function SessionsPage() {
  const leases = useQuery(leasesQuery);
  const now = useNow(1_000);
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-xl font-semibold">Sessions</h1>
        <p className="text-sm text-muted-foreground">The newest {SESSION_LIST_LIMIT} leases of every token.</p>
      </div>
      <QueryState query={leases} isEmpty={(list) => list.leases.length === 0} empty="No lease yet.">
        {(list) => (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Lease</th>
                  <th className="px-4 py-2 font-medium">Owner</th>
                  <th className="px-4 py-2 font-medium">Mode</th>
                  <th className="px-4 py-2 font-medium">Label</th>
                  <th className="px-4 py-2 font-medium">Started</th>
                  <th className="px-4 py-2 font-medium">Ended</th>
                  <th className="px-4 py-2 font-medium">End reason</th>
                  <th className="px-4 py-2 font-medium">Boards and logs</th>
                </tr>
              </thead>
              <tbody>
                {sessionOrder(list.leases).map((lease) => (
                  <SessionRow key={lease.id} lease={lease} now={now} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </QueryState>
    </div>
  );
}
