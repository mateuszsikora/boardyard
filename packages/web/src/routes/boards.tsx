// The Boards view, the start page (plan U25; docs/spec.md, "UI"; docs/features/web-ui-user.md): the hub's slots as a
// grid, one card per slot in port order, each with the board plugged into it (board, chip, tags, status, holder,
// time to expiry, queue length) and its slot's power verdict, or `Empty`. Simulated boards, which have no slot,
// follow in their own section. The board list is kept current by the live layer.

import type { Board, Slot } from "@boardyard/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { boardsQuery, slotsQuery } from "../api/queries.ts";
import { cannotBlink, ForceReleaseButton, IdentifyToggle, PoolButton } from "../components/board-actions.tsx";
import { BoardStatusBadge } from "../components/board-status.tsx";
import { InlineError, QueryState } from "../components/query-state.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { formatOwner, formatPowerVerdict, formatRemaining, hardDeadline, useNow } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";

/** Whether a board has an interface plugged in now. */
export function isPresent(board: Board): boolean {
  return board.interfaces.some((each) => each.present);
}

/** What a slot shows: the board whose tunnel interface is in it, another board's second interface, or nothing. */
export type SlotContent =
  | { kind: "board"; board: Board }
  | { kind: "interface"; board: Board }
  | { kind: "empty"; last: Board | null };

export function slotContent(slot: Slot, boards: readonly Board[]): SlotContent {
  const here = boards.find((board) => board.slot === slot.id && isPresent(board));
  if (here !== undefined) return { kind: "board", board: here };
  const other = boards.find((board) => board.interfaces.some((each) => each.present && each.slot === slot.id));
  if (other !== undefined) return { kind: "interface", board: other };
  return { kind: "empty", last: boards.find((board) => board.slot === slot.id) ?? null };
}

type Hub = { path: string; vid: string; pid: string; slots: Slot[] };

/** The slots grouped by hub, hubs by path, slots by port. */
export function hubsOf(slots: readonly Slot[]): Hub[] {
  const hubs = new Map<string, Hub>();
  for (const slot of slots) {
    const hub = hubs.get(slot.hub.path) ?? { ...slot.hub, slots: [] };
    hub.slots.push(slot);
    hubs.set(slot.hub.path, hub);
  }
  return [...hubs.values()]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((hub) => ({ ...hub, slots: hub.slots.sort((a, b) => a.port - b.port) }));
}

function Expiry({ board, now }: { board: Board; now: number }) {
  if (board.holder === null) return null;
  const deadline = hardDeadline(board.holder);
  return (
    <span
      className="tabular-nums"
      title={deadline === null ? undefined : `${deadline}; it ends sooner after its idle timeout without activity`}
    >
      {deadline === null ? "no deadline" : `ends in ${formatRemaining(deadline, now)} at most`}
    </span>
  );
}

/** The board part of a card: what the spec's Boards view lists, and the quick actions. */
export function BoardSummary({ board, now }: { board: Board; now: number }) {
  return (
    <div className="grid gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <Link
          to="/boards/$boardId"
          params={{ boardId: board.id }}
          className="font-mono text-sm font-medium hover:underline"
        >
          {board.id}
        </Link>
        <span className="text-sm text-muted-foreground">{board.chip ?? board.family}</span>
      </div>
      {board.tags.length === 0 ? null : (
        <div className="flex flex-wrap gap-1">
          {board.tags.map((tag) => (
            <Badge key={tag} variant="secondary" className="font-mono">
              {tag}
            </Badge>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <BoardStatusBadge status={board.status} />
        {board.unavailableReason === null || board.unavailableReason.code === "leased" ? null : (
          <span className="text-xs text-muted-foreground">{board.unavailableReason.message}</span>
        )}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
        <dt className="text-muted-foreground">Holder</dt>
        <dd data-field="holder">
          {board.holder === null ? (
            "–"
          ) : (
            <>
              {formatOwner(board.holder.owner)}
              {board.holder.mode === "normal" ? "" : ` (${board.holder.mode})`} · <Expiry board={board} now={now} />
            </>
          )}
        </dd>
        <dt className="text-muted-foreground">Queue</dt>
        <dd data-field="queue">{board.queueLength}</dd>
      </dl>
      <div className="flex flex-wrap gap-2 pt-1">
        {cannotBlink(board) === null ? <IdentifyToggle board={board} /> : null}
        <PoolButton board={board} />
        <ForceReleaseButton board={board} />
      </div>
    </div>
  );
}

function SlotCard({ slot, boards, now }: { slot: Slot; boards: readonly Board[]; now: number }) {
  const content = slotContent(slot, boards);
  return (
    <section
      data-slot-id={slot.id}
      data-empty={content.kind === "board" ? undefined : true}
      aria-label={`Port ${slot.port}`}
      className={cn(
        "grid content-start gap-3 rounded-xl border p-4",
        content.kind === "board" ? "bg-card shadow-sm" : "border-dashed",
      )}
    >
      <header className="flex items-start justify-between gap-2">
        <div>
          <p className="text-sm font-semibold">Port {slot.port}</p>
          <p className="font-mono text-xs text-muted-foreground">{slot.id}</p>
        </div>
        <span className="text-xs text-muted-foreground" title={`Power backend ${slot.power.backend}`}>
          power: {formatPowerVerdict(slot.power.verdict)}
        </span>
      </header>
      {content.kind === "board" ? <BoardSummary board={content.board} now={now} /> : null}
      {content.kind === "interface" ? (
        <p className="text-sm text-muted-foreground">
          A second interface of{" "}
          <Link to="/boards/$boardId" params={{ boardId: content.board.id }} className="font-mono hover:underline">
            {content.board.id}
          </Link>
          .
        </p>
      ) : null}
      {content.kind === "empty" ? (
        <div className="grid gap-1">
          <p className="text-sm text-muted-foreground">Empty</p>
          {content.last === null ? null : (
            <p className="text-xs text-muted-foreground">
              Last:{" "}
              <Link to="/boards/$boardId" params={{ boardId: content.last.id }} className="font-mono hover:underline">
                {content.last.id}
              </Link>{" "}
              ({content.last.status.replaceAll("_", " ")})
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}

const GRID = "grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4";

export function BoardsPage() {
  const boards = useQuery(boardsQuery);
  const slots = useQuery(slotsQuery);
  const now = useNow(1_000);
  return (
    <div className="grid gap-6">
      <h1 className="text-xl font-semibold">Boards</h1>
      {slots.isError ? (
        <InlineError error={slots.error} onRetry={() => void slots.refetch()} retrying={slots.isFetching} />
      ) : null}
      <QueryState
        query={boards}
        isEmpty={(list) => list.boards.length === 0 && (slots.data?.slots.length ?? 0) === 0}
        empty="No boards yet. Plug a board into the hub and it shows here."
      >
        {(list) => {
          const hubs = hubsOf(slots.data?.slots ?? []);
          const known = new Set(hubs.flatMap((hub) => hub.slots.map((slot) => slot.id)));
          const simulated = list.boards.filter((board) => board.slot === null);
          const elsewhere = list.boards.filter((board) => board.slot !== null && !known.has(board.slot));
          return (
            <div className="grid gap-8">
              {hubs.map((hub) => (
                <section key={hub.path} className="grid gap-3" aria-label={`Hub ${hub.path}`}>
                  <h2 className="text-sm font-medium text-muted-foreground">
                    Hub <span className="font-mono">{hub.path}</span> ({hub.vid}:{hub.pid}), {hub.slots.length}{" "}
                    {hub.slots.length === 1 ? "slot" : "slots"}
                  </h2>
                  <div className={GRID}>
                    {hub.slots.map((slot) => (
                      <SlotCard key={slot.id} slot={slot} boards={list.boards} now={now} />
                    ))}
                  </div>
                </section>
              ))}
              {simulated.length === 0 ? null : <BoardGroup title="Simulated boards" boards={simulated} now={now} />}
              {elsewhere.length === 0 ? null : (
                <BoardGroup
                  title={slots.data === undefined ? "Boards" : "Boards in slots of no known hub"}
                  boards={elsewhere}
                  now={now}
                />
              )}
            </div>
          );
        }}
      </QueryState>
    </div>
  );
}

function BoardGroup({ title, boards, now }: { title: string; boards: readonly Board[]; now: number }) {
  return (
    <section className="grid gap-3" aria-label={title}>
      <h2 className="text-sm font-medium text-muted-foreground">{title}</h2>
      <div className={GRID}>
        {boards.map((board) => (
          <section key={board.id} data-board={board.id} className="rounded-xl border bg-card p-4 shadow-sm">
            <BoardSummary board={board} now={now} />
          </section>
        ))}
      </div>
    </section>
  );
}
