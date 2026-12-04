// Where a board is on the hub, and the unplug check (plan U25, R35; docs/features/web-ui-user.md): the board's hub
// drawn as its ports with the board's slot marked, and a check for a board that cannot blink: the owner starts it
// and unplugs the board they suspect; the moment this board's device disappears (the live `board.removed`), its
// slot lights up, which confirms that the unplugged board is this one.

import type { Board, Slot } from "@boardyard/shared";
import { CircleCheck, Unplug } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";

/** Whether a board has an interface plugged in now (an `offline` board has none). */
function plugged(board: Board): boolean {
  return board.status !== "offline" && board.interfaces.some((each) => each.present);
}

export type UnplugState = "idle" | "watching" | "found";

export function UnplugCheck({ board, slots }: { board: Board; slots: readonly Slot[] }) {
  const [state, setState] = useState<UnplugState>("idle");
  const present = plugged(board);
  const slot = slots.find((each) => each.id === board.slot);
  const hub = slot === undefined ? [] : slots.filter((each) => each.hub.path === slot.hub.path);
  hub.sort((a, b) => a.port - b.port);

  useEffect(() => {
    if (state === "watching" && !present) setState("found");
  }, [state, present]);

  return (
    <div className="grid gap-3">
      {slot === undefined ? (
        <p className="text-sm text-muted-foreground">
          {board.slot === null ? "This board has no slot: it is simulated." : `Slot ${board.slot}.`}
        </p>
      ) : (
        <>
          <p className="text-sm">
            Hub <span className="font-mono">{slot.hub.path}</span> ({slot.hub.vid}:{slot.hub.pid}), port{" "}
            <strong>{slot.port}</strong> <span className="font-mono text-xs text-muted-foreground">({slot.id})</span>
            {present ? "" : ", where it was last seen"}.
          </p>
          <ol className="flex flex-wrap gap-2" aria-label="Ports of the hub">
            {hub.map((each) => {
              const mine = each.id === slot.id;
              return (
                <li
                  key={each.id}
                  data-port={each.port}
                  data-mine={mine || undefined}
                  data-found={(mine && state === "found") || undefined}
                  className={cn(
                    "grid size-12 place-items-center rounded-md border text-sm tabular-nums",
                    mine && "border-2 border-primary font-semibold",
                    mine && state === "watching" && "animate-pulse",
                    mine && state === "found" && "border-success bg-success text-white",
                  )}
                  title={mine ? `${board.id} is in this port.` : `Port ${each.port}`}
                >
                  {each.port}
                </li>
              );
            })}
          </ol>
        </>
      )}
      {state === "idle" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setState("watching")}
            disabled={!present || board.slot === null}
            title={present ? undefined : "The board is not plugged in."}
          >
            <Unplug />
            Unplug check
          </Button>
          <span className="text-xs text-muted-foreground">
            For a board that cannot blink: unplug the board you suspect, and this page shows whether it was this one.
          </span>
        </div>
      ) : null}
      {state === "watching" ? (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <span className="text-sm">
            Unplug the board you suspect from the hub. When {board.id} disappears, its port lights up here.
          </span>
          <Button variant="ghost" size="sm" onClick={() => setState("idle")}>
            Cancel
          </Button>
        </div>
      ) : null}
      {state === "found" ? (
        <div className="flex flex-wrap items-center gap-2" role="status" data-unplug="found">
          <CircleCheck className="size-4 text-success" />
          <span className="text-sm font-medium">
            {board.id} disappeared{slot === undefined ? "" : ` from port ${slot.port}`}: the board you unplugged is this
            one. Plug it back in the same port.
          </span>
          <Button variant="ghost" size="sm" onClick={() => setState("idle")}>
            Done
          </Button>
        </div>
      ) : null}
    </div>
  );
}
