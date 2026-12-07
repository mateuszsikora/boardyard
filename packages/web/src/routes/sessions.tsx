// The Sessions view (plan U25, U27, R14; docs/spec.md, "UI"; docs/features/web-ui-user.md): every owner's leases,
// active ones first, then the ended ones with their end reason, newest first, and the serial log of each of their
// boards to download (`GET /api/v1/leases?owner=all`, `GET /api/v1/leases/:id/session-log`). Long leases are
// highlighted with their until, and an active one can be ended (`POST /api/v1/leases/:id/force-release`).

import type { Lease } from "@boardyard/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../api/client.ts";
import { FARM_KEY, leasesQuery, SESSION_LIST_LIMIT } from "../api/queries.ts";
import { ConfirmAction } from "../components/confirm.tsx";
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

/** Ends an active long lease as the owner, after confirmation (reason `revoked_by_user`). */
function EndLongLeaseButton({ lease }: { lease: Lease }) {
  const queryClient = useQueryClient();
  const end = useMutation({
    mutationFn: api.forceRelease,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: FARM_KEY }),
  });
  return (
    <ConfirmAction
      title={`End long lease ${lease.id}?`}
      description={
        <>
          The long lease of <strong>{formatOwner(lease.owner)}</strong> ends now with the reason{" "}
          <code>revoked_by_user</code> instead of at its until, and its boards are cleaned before they return to the
          pool. Its logs are kept.
        </>
      }
      confirm="End lease"
      onConfirm={() => end.mutateAsync(lease.id)}
    >
      End
    </ConfirmAction>
  );
}

function SessionRow({ lease, now }: { lease: Lease; now: number }) {
  const deadline = lease.ended === null ? hardDeadline(lease) : null;
  const long = lease.mode === "long";
  return (
    <tr
      className={long ? "border-t align-top bg-amber-50 dark:bg-amber-950/30" : "border-t align-top"}
      data-lease={lease.id}
      data-mode={lease.mode}
    >
      <td data-label="Lease" className="px-4 py-2 font-mono text-xs">
        {lease.id}
      </td>
      <td data-label="Owner" className="px-4 py-2">
        {formatOwner(lease.owner)}
      </td>
      <td data-label="Mode" className="px-4 py-2">
        {long ? (
          <span className="rounded bg-amber-200 px-1.5 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-800 dark:text-amber-50">
            long
          </span>
        ) : (
          lease.mode
        )}
      </td>
      <td data-label="Label" className="px-4 py-2">
        {lease.label ?? "–"}
      </td>
      <td data-label="Started" className="px-4 py-2">
        {formatTime(lease.createdAt)}
      </td>
      <td data-label="Ended" className="px-4 py-2">
        {lease.ended === null ? (
          <div className="grid justify-items-start gap-1">
            <span className="tabular-nums">
              active
              {deadline === null
                ? ""
                : long
                  ? `, until ${formatTime(deadline)} (in ${formatRemaining(deadline, now)})`
                  : `, ends in ${formatRemaining(deadline, now)} at most`}
            </span>
            {long ? <EndLongLeaseButton lease={lease} /> : null}
          </div>
        ) : (
          formatTime(lease.ended.at)
        )}
      </td>
      <td data-label="End reason" className="px-4 py-2" data-field="end-reason">
        {lease.ended === null ? (
          "–"
        ) : (
          <span>
            <code>{lease.ended.reason}</code>
            {lease.ended.detail === null ? null : (
              <span className="text-muted-foreground"> ({lease.ended.detail})</span>
            )}
          </span>
        )}
      </td>
      <td data-label="Boards and logs" className="px-4 py-2">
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
          <div className="relative overflow-x-auto rounded-lg border">
            <table className="stacked-table w-full text-sm">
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
