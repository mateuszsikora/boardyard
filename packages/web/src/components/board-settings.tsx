// The owner's manual hold and the board settings form of the Board view (plan U26; docs/features/web-ui-user.md).
// Hold: "Hold for me" on a board without a lease, "Release hold" on a held one, and on a board an agent leases
// "Force release and hold" or an ordinary ticket for the board (there are no priority tickets, plan KTD12). Settings:
// tags, note, the cleanup after a lease, the LED identify blinks, eFuse protection and "don't power off"; the pool is
// the Exclude button of the actions. Every change calls an owner route; the server checks it again, an LED pin
// included, and a refusal is a toast.

import {
  type Board,
  type BoardSettings,
  type BoardSettingsUpdate,
  type CleanupSetting,
  HOLDABLE_STATUSES,
  TagSchema,
} from "@boardyard/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type * as React from "react";
import { useState } from "react";
import { api } from "../api/client.ts";
import { boardSettingsQuery, boardsQuery, FARM_KEY } from "../api/queries.ts";
import { formatOwner } from "../lib/format.ts";
import { ConfirmAction } from "./confirm.tsx";
import { QueryState } from "./query-state.tsx";
import { showToast } from "./toaster.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogFooter } from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

function useRefresh() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: FARM_KEY });
}

// --- Manual hold --------------------------------------------------------------------------------------------------

/** Why the board cannot be held now, or null when it can (the server has the last word). */
export function cannotHold(board: Board): string | null {
  if (board.holder !== null || HOLDABLE_STATUSES.has(board.status)) return null;
  if (board.status === "tainted") return "Re-baseline the board first.";
  if (board.status === "error" || board.status === "unreachable") return "Retry the board first.";
  return `It is ${board.status}; try again once that has finished.`;
}

/** "Hold for me": a dialog with an optional note; with `forceRelease`, the agent's lease ends first. */
function HoldDialogButton({ board, forceRelease }: { board: Board; forceRelease: boolean }) {
  const refresh = useRefresh();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const hold = useMutation({
    mutationFn: () => api.holdBoard(board.id, { ...(note.trim() === "" ? {} : { note: note.trim() }), forceRelease }),
    onSuccess: () => {
      setOpen(false);
      setNote("");
      void refresh();
    },
  });
  const reason = forceRelease ? null : cannotHold(board);
  const holder = board.holder;
  // A hold ends the whole lease on the board, so the dialog names the lease's other boards, which it frees.
  const boards = useQuery({ ...boardsQuery, enabled: open && holder !== null });
  const others =
    holder === null
      ? []
      : (boards.data?.boards ?? [])
          .filter((each) => each.id !== board.id && each.holder?.leaseId === holder.leaseId)
          .map((each) => each.id);
  return (
    <>
      <Button
        variant={forceRelease ? "destructive" : "outline"}
        size="sm"
        disabled={reason !== null}
        title={reason ?? "Keep the board for yourself, with no deadline, until you release it."}
        onClick={() => setOpen(true)}
      >
        {forceRelease ? "Force release and hold" : "Hold for me"}
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={forceRelease ? `Force release and hold ${board.id}?` : `Hold ${board.id}?`}
        description={
          <>
            {forceRelease && holder !== null ? (
              <>
                The lease of <strong>{formatOwner(holder.owner)}</strong> ends now with the reason{" "}
                <code>revoked_by_user</code>, and the board goes straight to you.{" "}
              </>
            ) : null}
            {others.length === 0 ? null : (
              <>
                The lease also holds <strong data-other-boards={others.join(" ")}>{others.join(", ")}</strong>: it ends
                on {others.length === 1 ? "that board" : "those boards"} too, and they are cleaned and return to the
                pool.{" "}
              </>
            )}
            Agents get no lease on the board until you release the hold; a ticket that names this board waits for it,
            and other requests get other boards. You can unplug the board: it comes back under the hold in any slot.
          </>
        }
      >
        <div className="grid gap-2">
          <Label htmlFor={`hold-note-${board.id}`}>Note (optional)</Label>
          <Input
            id={`hold-note-${board.id}`}
            value={note}
            maxLength={500}
            placeholder="on my desk"
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={hold.isPending}>
            Cancel
          </Button>
          <Button
            variant={forceRelease ? "destructive" : "default"}
            onClick={() => hold.mutate()}
            // Not before the lease's other boards are known, so the warning above is never missing.
            disabled={hold.isPending || (holder !== null && boards.isPending)}
          >
            {forceRelease ? "Force release and hold" : "Hold"}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

/** An ordinary ticket of the owner for this board, behind the agents already waiting for it. */
function QueueForBoardButton({ board }: { board: Board }) {
  const refresh = useRefresh();
  const queue = useMutation({
    mutationFn: () => api.requestBoard(board.id),
    onSuccess: (result) => {
      void refresh();
      showToast(
        result.kind === "ticket"
          ? {
              kind: "success",
              title: `Queued for ${board.id}, position ${result.ticket.position ?? "?"}.`,
              description:
                "When the board is free you get an ordinary lease on it; hold it then, before its idle timeout ends it.",
            }
          : { kind: "success", title: `${board.id} is yours: an ordinary lease. Hold it to keep it.` },
      );
    },
  });
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={queue.isPending}
      title="Wait in the queue for this board like any agent; there are no priority tickets."
      onClick={() => queue.mutate()}
    >
      Queue for this board
    </Button>
  );
}

/** Release of the owner's hold, after confirmation. */
function ReleaseHoldButton({ board, leaseId }: { board: Board; leaseId: string }) {
  const refresh = useRefresh();
  const release = useMutation({ mutationFn: () => api.releaseLease(leaseId), onSuccess: refresh });
  return (
    <ConfirmAction
      title={`Release the hold on ${board.id}?`}
      description="The board is cleaned and returns to the pool, where agents can lease it again. An unplugged board is cleaned when it comes back."
      confirm="Release hold"
      onConfirm={() => release.mutateAsync()}
    >
      Release hold
    </ConfirmAction>
  );
}

/**
 * The hold actions of a board: hold a board without a lease; release the owner's hold; take over the owner's own
 * ordinary lease; force release and hold, or queue for, a board an agent leases.
 */
export function HoldActions({ board }: { board: Board }) {
  const holder = board.holder;
  if (holder === null) return <HoldDialogButton board={board} forceRelease={false} />;
  if (holder.mode === "hold") return <ReleaseHoldButton board={board} leaseId={holder.leaseId} />;
  if (holder.owner.kind === "owner") return <HoldDialogButton board={board} forceRelease={false} />;
  return (
    <>
      <HoldDialogButton board={board} forceRelease={true} />
      <QueueForBoardButton board={board} />
    </>
  );
}

// --- Settings -----------------------------------------------------------------------------------------------------

type LedKind = "auto" | "none" | "gpio" | "ws2812";

/** The form's LED fields from a setting: `gpio:8` is kind `gpio`, pin `8`. */
export function splitLed(led: string): { kind: LedKind; pin: string } {
  const [kind, pin = ""] = led.split(":");
  return kind === "gpio" || kind === "ws2812" ? { kind, pin } : { kind: kind === "none" ? "none" : "auto", pin: "" };
}

/** The tags typed in one field, separated by spaces or commas; null and the first bad tag when one is not a tag. */
export function parseTags(text: string): { tags: string[] } | { error: string } {
  const tags = [...new Set(text.split(/[\s,]+/).filter((tag) => tag !== ""))];
  const bad = tags.find((tag) => !TagSchema.safeParse(tag).success);
  return bad === undefined
    ? { tags }
    : { error: `${bad} is not a tag: lowercase letters, digits and @._:/+-, e.g. bme280@i2c.` };
}

/** What `led=auto` drives on the board, as the server reports the pins. */
function autoLedText(settings: BoardSettings): string {
  if (settings.autoLedPins.length === 0) return "This board runs no idle firmware, so it does not blink.";
  return `auto drives ${settings.autoLedPins.map((pin) => `GPIO${pin}`).join(" and ")} on this chip.`;
}

function SettingsForm({ board, settings }: { board: Board; settings: BoardSettings }) {
  const queryClient = useQueryClient();
  const [tags, setTags] = useState(settings.tags.join(" "));
  const [note, setNote] = useState(settings.note ?? "");
  const [cleanup, setCleanup] = useState<CleanupSetting>(settings.cleanup);
  const [led, setLed] = useState(() => splitLed(settings.led));
  const [efuseProtection, setEfuseProtection] = useState(settings.efuseProtection);
  const [keepPowered, setKeepPowered] = useState(settings.keepPowered);
  const [error, setError] = useState<string | null>(null);
  // The server refuses a change of the protection during an agent's lease (and until its cleanup has run, which the
  // board list does not show: that refusal comes as a toast).
  const agentLease = board.holder !== null && board.holder.mode !== "hold";
  const save = useMutation({
    mutationFn: (update: BoardSettingsUpdate) => api.updateBoardSettings(board.id, update),
    onSuccess: (saved) => {
      queryClient.setQueryData(boardSettingsQuery(board.id).queryKey, saved);
      void queryClient.invalidateQueries({ queryKey: FARM_KEY });
      showToast({ kind: "success", title: `Saved the settings of ${board.id}.` });
    },
  });
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = parseTags(tags);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    if ((led.kind === "gpio" || led.kind === "ws2812") && !/^\d{1,2}$/.test(led.pin.trim())) {
      setError("The LED pin is a GPIO number, e.g. 8.");
      return;
    }
    // `08` is sent as `gpio:8`, the form the server takes.
    const ledValue =
      led.kind === "auto" || led.kind === "none" ? led.kind : `${led.kind}:${String(Number(led.pin.trim()))}`;
    setError(null);
    const update: BoardSettingsUpdate = {};
    if (parsed.tags.join(" ") !== settings.tags.join(" ")) update.tags = parsed.tags;
    if (note.trim() !== (settings.note ?? "")) update.note = note.trim() === "" ? null : note.trim();
    if (cleanup !== settings.cleanup) update.cleanup = cleanup;
    if (ledValue !== settings.led) update.led = ledValue;
    if (efuseProtection !== settings.efuseProtection) update.efuseProtection = efuseProtection;
    if (keepPowered !== settings.keepPowered) update.keepPowered = keepPowered;
    if (Object.keys(update).length === 0) {
      showToast({ kind: "success", title: "Nothing changed." });
      return;
    }
    save.mutate(update);
  };
  const id = (field: string) => `board-${board.id}-${field}`;
  return (
    <form className="grid gap-4" onSubmit={submit} aria-label="Board settings">
      <div className="grid gap-1.5">
        <Label htmlFor={id("tags")}>Tags</Label>
        <Input
          id={id("tags")}
          value={tags}
          placeholder="psram bme280@i2c"
          onChange={(event) => setTags(event.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          Separated by spaces or commas. Selectors match them, e.g. <code>by acquire --tag bme280@i2c</code>.
        </p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={id("note")}>Note</Label>
        <Input id={id("note")} value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={id("cleanup")}>Cleanup after a lease</Label>
        <select
          id={id("cleanup")}
          value={cleanup}
          onChange={(event) => setCleanup(event.target.value as CleanupSetting)}
          className="h-9 min-w-0 rounded-md border bg-background px-2 text-sm"
        >
          <option value="full">Full: erase and idle firmware</option>
          <option value="reset">Reset only: faster, the board keeps the agent's firmware</option>
        </select>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={id("led")}>LED for identify</Label>
        <div className="flex flex-wrap items-center gap-2">
          <select
            id={id("led")}
            value={led.kind}
            onChange={(event) => setLed({ kind: event.target.value as LedKind, pin: led.pin })}
            className="h-9 min-w-0 rounded-md border bg-background px-2 text-sm"
          >
            <option value="auto">auto: the DevKit default</option>
            <option value="none">none: never blink</option>
            <option value="gpio">a plain LED on GPIO…</option>
            <option value="ws2812">a WS2812 on GPIO…</option>
          </select>
          {led.kind === "gpio" || led.kind === "ws2812" ? (
            <Input
              aria-label="LED pin"
              className="w-20"
              inputMode="numeric"
              value={led.pin}
              placeholder="8"
              onChange={(event) => setLed({ kind: led.kind, pin: event.target.value })}
            />
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          {autoLedText(settings)} Choose none when that pin drives something attached to the board (on many C3 boards
          GPIO8 is also I2C SDA). Flash, PSRAM, USB and UART0 pins are refused.
        </p>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={efuseProtection}
          disabled={agentLease}
          title={agentLease ? "It cannot change while the board is leased (not held)." : undefined}
          onChange={(event) => setEfuseProtection(event.target.checked)}
        />
        <span className="grid gap-0.5">
          <span className="font-medium">Protection against permanent damage</span>
          <span className="text-xs text-muted-foreground">
            {efuseProtection
              ? "On: images that burn eFuses are refused, and an eFuse change after a lease takes the board out of the pool."
              : "Off: the board is expendable (efuse_writable). Only agents that ask for efuse_writable get it, and they may burn its eFuses for good."}
            {agentLease ? " It cannot change while the board is leased (not held)." : null}
          </span>
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={keepPowered}
          disabled={!board.capabilities.power}
          onChange={(event) => setKeepPowered(event.target.checked)}
        />
        <span className="grid gap-0.5">
          <span className="font-medium">Don't power off</span>
          <span className="text-xs text-muted-foreground">
            {board.capabilities.power
              ? "Unused boards are never switched off, e.g. when the board powers attached peripherals."
              : "This board's slot cannot cut power, so the farm never switches it off."}
          </span>
        </span>
      </label>
      {settings.scope === "slot" ? (
        <p className="text-xs text-muted-foreground">
          This board's fingerprint is weak, so these settings stay with its slot: a board moved to another slot starts
          with the defaults.
        </p>
      ) : null}
      {error === null ? null : (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <div>
        <Button type="submit" size="sm" disabled={save.isPending}>
          Save settings
        </Button>
      </div>
    </form>
  );
}

/** The board settings form, filled from `GET /boards/:id/settings`. */
export function BoardSettingsSection({ board }: { board: Board }) {
  const settings = useQuery(boardSettingsQuery(board.id));
  return (
    <QueryState query={settings}>
      {(loaded) => <SettingsForm key={loaded.updatedAt} board={board} settings={loaded} />}
    </QueryState>
  );
}
