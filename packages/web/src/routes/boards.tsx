// The Boards view, the start page (plan U25; docs/spec.md, "UI"; docs/features/web-ui-user.md): the hub's slots as a
// grid, one card per slot in port order, each with the board plugged into it (board, chip, tags, status, holder,
// time to expiry, queue length) and its slot's power verdict, or `Empty`. Simulated boards, which have no slot,
// follow in their own section. The board list is kept current by the live layer.

import type { Board, Slot } from "@boardyard/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { boardsQuery, slotsQuery } from "../api/queries.ts";
import { cannotBlink, ForceReleaseButton, IdentifyToggle, PoolButton } from "../components/board-actions.tsx";
import { BoardStatusBadge, CARD_TONE, statusTone } from "../components/board-status.tsx";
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

/** What follows the holder's name on a card: its lease's label and its mode unless `normal`, in one pair of parentheses. */
export function holderDetail(holder: NonNullable<Board["holder"]>): string {
  const parts = [...(holder.label === null ? [] : [holder.label]), ...(holder.mode === "normal" ? [] : [holder.mode])];
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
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

/**
 * A board's ID, a link to its Board view, and its chip: side by side in the body of a slot's card, whose header names
 * the port; stacked as the header of a simulated board's card, the way a slot's card stacks port and slot ID.
 */
function BoardName({ board, header = false }: { board: Board; header?: boolean }) {
  return (
    <div className={header ? undefined : "flex items-baseline justify-between gap-2"}>
      <Link
        to="/boards/$boardId"
        params={{ boardId: board.id }}
        className={cn("font-mono text-sm hover:underline", header ? "font-semibold" : "font-medium")}
      >
        {board.id}
      </Link>
      <p className={cn("text-muted-foreground", header ? "text-xs" : "text-sm")}>{board.chip ?? board.family}</p>
    </div>
  );
}

/** The power row of a card: the slot's verdict in words (`not available` for `none`), with its backend on hover. */
function PowerRow({ power }: { power: Slot["power"] }) {
  return (
    <>
      <dt className="text-muted-foreground">Power</dt>
      <dd data-field="power" title={`Power backend ${power.backend}`}>
        {formatPowerVerdict(power.verdict)}
      </dd>
    </>
  );
}

/**
 * The board part of a card: what the spec's Boards view lists below the status badge, which the card's header
 * carries, and the quick actions. It fills the rest of its card, and the holder, queue, power and actions sit at the
 * card's bottom, so they line up across the cards of a grid row even when one card has tags or a reason the others
 * lack. `name` false leaves out the ID and chip, for a card whose header names the board; `power` is the slot's.
 */
export function BoardSummary({
  board,
  now,
  name = true,
  power,
}: {
  board: Board;
  now: number;
  name?: boolean;
  power?: Slot["power"];
}) {
  return (
    <div className="flex flex-1 flex-col gap-2">
      {name ? <BoardName board={board} /> : null}
      {board.tags.length === 0 ? null : (
        <div className="flex flex-wrap gap-1">
          {board.tags.map((tag) => (
            <Badge key={tag} variant="secondary" className="font-mono">
              {tag}
            </Badge>
          ))}
        </div>
      )}
      {board.unavailableReason === null || board.unavailableReason.code === "leased" ? null : (
        <p className="text-xs text-muted-foreground">{board.unavailableReason.message}</p>
      )}
      <div className="mt-auto grid gap-2">
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
          <dt className="text-muted-foreground">Holder</dt>
          <dd data-field="holder" className="min-w-0 [overflow-wrap:anywhere]">
            {board.holder === null ? (
              "–"
            ) : (
              <>
                {formatOwner(board.holder.owner)}
                {holderDetail(board.holder)} · <Expiry board={board} now={now} />
              </>
            )}
          </dd>
          <dt className="text-muted-foreground">Queue</dt>
          <dd data-field="queue">{board.queueLength}</dd>
          {power === undefined ? null : <PowerRow power={power} />}
        </dl>
        <div className="flex flex-wrap gap-2 pt-1">
          {cannotBlink(board) === null ? <IdentifyToggle board={board} size="compact" /> : null}
          <PoolButton board={board} size="compact" />
          <ForceReleaseButton board={board} size="compact" />
        </div>
      </div>
    </div>
  );
}

function SlotCard({ slot, boards, now }: { slot: Slot; boards: readonly Board[]; now: number }) {
  const content = slotContent(slot, boards);
  const tone = content.kind === "board" ? statusTone(content.board.status) : undefined;
  return (
    <section
      data-slot-id={slot.id}
      data-empty={content.kind === "board" ? undefined : true}
      data-tone={tone}
      aria-label={`Port ${slot.port}`}
      className={cn(
        "flex flex-col gap-3 rounded-xl border p-4",
        tone === undefined ? "border-dashed" : cn("shadow-sm", CARD_TONE[tone]),
      )}
    >
      <header className="flex items-start justify-between gap-2">
        <div>
          <p className="text-sm font-semibold">Port {slot.port}</p>
          <p className="font-mono text-xs text-muted-foreground">{slot.id}</p>
        </div>
        {content.kind === "board" ? <BoardStatusBadge status={content.board.status} /> : null}
      </header>
      {content.kind === "board" ? <BoardSummary board={content.board} now={now} power={slot.power} /> : null}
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
      {content.kind === "board" ? null : (
        <dl className="mt-auto grid grid-cols-[auto_1fr] gap-x-3 text-xs">
          <PowerRow power={slot.power} />
        </dl>
      )}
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
          <section
            key={board.id}
            data-board={board.id}
            data-tone={statusTone(board.status)}
            className={cn("flex flex-col gap-3 rounded-xl border p-4 shadow-sm", CARD_TONE[statusTone(board.status)])}
          >
            <header className="flex items-start justify-between gap-2">
              <BoardName board={board} header />
              <BoardStatusBadge status={board.status} />
            </header>
            <BoardSummary board={board} now={now} name={false} />
          </section>
        ))}
      </div>
    </section>
  );
}
