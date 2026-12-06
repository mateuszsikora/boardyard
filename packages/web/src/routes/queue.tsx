// The Queue view (plan U25; docs/spec.md, "UI"; docs/features/web-ui-user.md): the tickets waiting for boards,
// grouped by what they ask for, each with its position in the queue, its owner and how long it has waited, and
// Remove, which takes it out of the queue after confirmation (`ticket.cancelled`, by `owner`).

import type { SelectorInResponse, Ticket } from "@boardyard/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client.ts";
import { FARM_KEY, ticketsQuery } from "../api/queries.ts";
import { ConfirmAction } from "../components/confirm.tsx";
import { QueryState } from "../components/query-state.tsx";
import { formatAge, formatOwner, formatRemaining, useNow } from "../lib/format.ts";

/** One selector in words: `board c6-a1b2c3`, `esp32c6 #psram via uart`, or `any board`. */
export function describeSelector(selector: SelectorInResponse): string {
  const fields = selector as Record<string, unknown>;
  if (typeof fields.boardId === "string") return `board ${fields.boardId}`;
  const parts: string[] = [];
  if (typeof fields.family === "string") parts.push(fields.family);
  if (typeof fields.chip === "string") parts.push(fields.chip);
  if (Array.isArray(fields.tags)) parts.push(...fields.tags.map((tag) => `#${String(tag)}`));
  if (typeof fields.interface === "string") parts.push(`via ${fields.interface}`);
  const known = new Set(["family", "chip", "tags", "interface", "allowEfuseWritable"]);
  for (const [key, value] of Object.entries(fields)) {
    if (!known.has(key) && value !== undefined) parts.push(`${key}=${JSON.stringify(value)}`);
  }
  const text = parts.length === 0 ? "any board" : parts.join(" ");
  return fields.allowEfuseWritable === true ? `${text} (eFuse-writable allowed)` : text;
}

/** A ticket's selectors in words, one per board it asks for, joined with ` + `. */
export function describeTicket(ticket: Ticket): string {
  return ticket.items.map(describeSelector).join(" + ");
}

function TicketRow({ ticket, now }: { ticket: Ticket; now: number }) {
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api.removeTicket(ticket.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: FARM_KEY }),
  });
  return (
    <tr className="border-t" data-ticket={ticket.id}>
      <td data-label="Position" className="px-4 py-2 tabular-nums">
        {ticket.position ?? "–"}
      </td>
      <td data-label="Token" className="px-4 py-2">
        {formatOwner(ticket.owner)}
      </td>
      <td data-label="Label" className="px-4 py-2">
        {ticket.label ?? "–"}
      </td>
      <td data-label="Waiting" className="px-4 py-2 tabular-nums">
        {formatAge(ticket.createdAt, now)}
      </td>
      <td data-label="State" className="px-4 py-2">
        {ticket.state}
      </td>
      <td data-label="Heartbeat due in" className="px-4 py-2 tabular-nums">
        {ticket.heartbeatExpiresAt === null ? "–" : formatRemaining(ticket.heartbeatExpiresAt, now)}
      </td>
      <td className="px-4 py-2 text-right">
        <ConfirmAction
          title="Remove this ticket?"
          description={
            <>
              The ticket of <strong>{formatOwner(ticket.owner)}</strong> for {describeTicket(ticket)} leaves the queue;
              the agent is told it was cancelled by the owner and gets no board from it.
            </>
          }
          confirm="Remove"
          onConfirm={() => remove.mutateAsync()}
        >
          Remove
        </ConfirmAction>
      </td>
    </tr>
  );
}

export function QueuePage() {
  const tickets = useQuery(ticketsQuery);
  const now = useNow(1_000);
  return (
    <div className="grid gap-4">
      <h1 className="text-xl font-semibold">Queue</h1>
      <QueryState
        query={tickets}
        isEmpty={(list) => list.tickets.length === 0}
        empty="No ticket waits: every request got a board at once."
      >
        {(list) => {
          const groups = new Map<string, Ticket[]>();
          for (const ticket of list.tickets) {
            const key = describeTicket(ticket);
            groups.set(key, [...(groups.get(key) ?? []), ticket]);
          }
          return (
            <div className="grid gap-6">
              {[...groups].map(([selector, group]) => (
                <section key={selector} className="grid gap-2" aria-label={selector}>
                  <h2 className="text-sm font-medium">
                    {selector}{" "}
                    <span className="font-normal text-muted-foreground">
                      ({group.length} {group.length === 1 ? "ticket" : "tickets"})
                    </span>
                  </h2>
                  <div className="relative overflow-x-auto rounded-lg border">
                    <table className="stacked-table w-full text-sm">
                      <thead className="bg-muted/50 text-left text-muted-foreground">
                        <tr>
                          <th className="px-4 py-2 font-medium">Position</th>
                          <th className="px-4 py-2 font-medium">Token</th>
                          <th className="px-4 py-2 font-medium">Label</th>
                          <th className="px-4 py-2 font-medium">Waiting</th>
                          <th className="px-4 py-2 font-medium">State</th>
                          <th className="px-4 py-2 font-medium">Heartbeat due in</th>
                          <th className="px-4 py-2 font-medium">
                            <span className="sr-only">Actions</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.map((ticket) => (
                          <TicketRow key={ticket.id} ticket={ticket} now={now} />
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              ))}
            </div>
          );
        }}
      </QueryState>
    </div>
  );
}
