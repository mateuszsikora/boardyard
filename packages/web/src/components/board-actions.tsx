// The owner's actions on a board (plan U25; docs/features/web-ui-user.md), shared by the Boards grid and the Board
// view: force release, exclude from the pool and return to it, a cleanup by hand, retry, re-baseline, the flash test
// and identify. Each calls an owner route; the destructive ones (force release, a cleanup, which erases or
// rewrites the flash, the flash test) ask for confirmation first. What the board does next arrives as live events.

import type { Board, CleanMode } from "@boardyard/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Lightbulb, LightbulbOff } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { api } from "../api/client.ts";
import { FARM_KEY } from "../api/queries.ts";
import { formatOwner, formatRemaining, useNow } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { ConfirmAction } from "./confirm.tsx";
import { showToast } from "./toaster.tsx";
import { Button } from "./ui/button.tsx";

/** The size of a board action's button: `sm` on the Board view, `compact` on the cards of the Boards grid. */
type ActionSize = "sm" | "compact";

/** How long identify blinks: the UI asks for this many seconds, so it knows when the blink ends. */
export const IDENTIFY_SECONDS = 60;

function useRefresh() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: FARM_KEY });
}

/** True when the board is excluded from the pool by the owner (`disable`). */
export function isExcluded(board: Board): boolean {
  return board.status === "disabled" || board.unavailableReason?.code === "disabled";
}

/** Force release of the board's lease, after confirmation; nothing when the board is not leased. */
export function ForceReleaseButton({ board, size = "sm" }: { board: Board; size?: ActionSize }) {
  const refresh = useRefresh();
  const release = useMutation({ mutationFn: api.forceRelease, onSuccess: refresh });
  const holder = board.holder;
  if (holder === null) return null;
  return (
    <ConfirmAction
      title={`Force release ${board.id}?`}
      description={
        <>
          The lease of <strong>{formatOwner(holder.owner)}</strong> ends now with the reason{" "}
          <code>revoked_by_user</code>, on every board it holds, and the board is cleaned before it returns to the pool.
          The agent loses the board in the middle of whatever it does.
        </>
      }
      confirm="Force release"
      size={size}
      onConfirm={() => release.mutateAsync(holder.leaseId)}
    >
      Force release
    </ConfirmAction>
  );
}

/** Exclude from the pool, or return to it. */
export function PoolButton({ board, size = "sm" }: { board: Board; size?: ActionSize }) {
  const refresh = useRefresh();
  const excluded = isExcluded(board);
  const change = useMutation({
    mutationFn: () => api.boardAction(board.id, excluded ? "enable" : "disable"),
    onSuccess: refresh,
  });
  return (
    <Button
      variant="outline"
      size={size}
      disabled={change.isPending}
      onClick={() => change.mutate()}
      title={
        excluded
          ? "Let agents lease this board again."
          : "Agents get no lease on this board until it is returned; a lease it has now runs on."
      }
    >
      {excluded ? "Return to pool" : "Exclude from pool"}
    </Button>
  );
}

const CLEAN_MODES: { value: CleanMode | "setting"; label: string; detail: string }[] = [
  {
    value: "setting",
    label: "The board's cleanup setting",
    detail: "The cleanup this board runs after every lease.",
  },
  {
    value: "full",
    label: "Full: erase and idle firmware",
    detail: "Checks the eFuses, erases the flash in use, flashes the idle firmware and waits for its heartbeat.",
  },
  {
    value: "reset",
    label: "Reset only (power cycle)",
    detail: "Checks the eFuses and resets the board; it keeps its firmware.",
  },
  {
    value: "idle",
    label: "Idle firmware",
    detail: "Flashes the idle firmware and waits for its heartbeat, without the erase.",
  },
];

/** A cleanup by hand in the chosen mode, after confirmation. Only for a board without a lease. */
export function CleanupAction({ board }: { board: Board }) {
  const refresh = useRefresh();
  const [mode, setMode] = useState<CleanMode | "setting">("setting");
  const clean = useMutation({
    mutationFn: () => api.cleanBoard(board.id, mode === "setting" ? undefined : mode),
    onSuccess: refresh,
  });
  const chosen = CLEAN_MODES.find((each) => each.value === mode) ?? CLEAN_MODES[0];
  const leased = board.holder !== null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label="Cleanup"
        value={mode}
        onChange={(event) => setMode(event.target.value as CleanMode | "setting")}
        disabled={leased}
        className="h-8 rounded-md border bg-background px-2 text-sm"
      >
        {CLEAN_MODES.map((each) => (
          <option key={each.value} value={each.value}>
            {each.label}
          </option>
        ))}
      </select>
      <ConfirmAction
        title={`Clean ${board.id}?`}
        description={
          <>
            {chosen?.detail} The board leaves the pool while it is cleaned (<code>cleaning</code>) and returns{" "}
            <code>free</code>, or goes to <code>error</code> when a step fails. Whatever firmware it runs may be lost.
          </>
        }
        confirm="Clean"
        onConfirm={() => clean.mutateAsync()}
        disabled={leased}
        hint={leased ? "Release the lease first: a cleanup runs on a board without a lease." : undefined}
      >
        Run cleanup
      </ConfirmAction>
    </div>
  );
}

/** Retry for `error` and `unreachable`, re-baseline for `tainted`; nothing for other statuses. */
export function RecoverAction({ board }: { board: Board }) {
  const refresh = useRefresh();
  const retry = useMutation({ mutationFn: () => api.boardAction(board.id, "retry"), onSuccess: refresh });
  const rebaseline = useMutation({ mutationFn: () => api.boardAction(board.id, "rebaseline"), onSuccess: refresh });
  if (board.status === "error" || board.status === "unreachable") {
    return (
      <Button
        variant="outline"
        size="sm"
        disabled={retry.isPending}
        onClick={() => retry.mutate()}
        title="Probe the board again and clean it."
      >
        Retry
      </Button>
    );
  }
  if (board.status === "tainted") {
    return (
      <ConfirmAction
        title={`Accept the eFuses of ${board.id}?`}
        description="The eFuses as they are now become the board's baseline, and the board is cleaned and returns to the pool. Do this only once you have checked why they changed."
        confirm="Re-baseline"
        onConfirm={() => rebaseline.mutateAsync()}
      >
        Re-baseline
      </ConfirmAction>
    );
  }
  return null;
}

/** The deep flash test, after confirmation: it writes, reads back and erases the flash. ESP boards only. */
export function FlashTestAction({ board }: { board: Board }) {
  const refresh = useRefresh();
  const test = useMutation({
    mutationFn: () => api.flashTest(board.id),
    onSuccess: (result) => {
      void refresh();
      showToast(
        result.ok
          ? { kind: "success", title: `The flash of ${board.id} passed the test.` }
          : {
              kind: "error",
              title: `The flash of ${board.id} failed the test.`,
              description: "A sector read back differently; the board is out of the pool (error, flash_worn).",
            },
      );
    },
  });
  if (board.family !== "esp" && board.family !== "sim") return null;
  const leased = board.holder !== null;
  return (
    <ConfirmAction
      title={`Test the flash of ${board.id}?`}
      description="The deep test writes, reads back and erases the flash ranges the farm uses, then flashes the idle firmware again. It takes from seconds to a few minutes, depending on the flash, and the board is out of the pool meanwhile."
      confirm="Run the flash test"
      onConfirm={() => test.mutateAsync()}
      disabled={leased || test.isPending}
      hint={leased ? "Release the lease first: the test runs on a board without a lease." : undefined}
    >
      {test.isPending ? "Testing the flash…" : "Flash test"}
    </ConfirmAction>
  );
}

// --- Identify ---------------------------------------------------------------------------------------------------

/** Until when (epoch ms) each board blinks, as this page started it. */
const blinking = new Map<string, number>();
const blinkListeners = new Set<() => void>();
let blinkVersion = 0;

function setBlinking(boardId: string, until: number | null): void {
  if (until === null) blinking.delete(boardId);
  else blinking.set(boardId, until);
  blinkVersion++;
  for (const listener of blinkListeners) listener();
}

function subscribeBlinks(listener: () => void): () => void {
  blinkListeners.add(listener);
  return () => blinkListeners.delete(listener);
}

const blinkSnapshot = () => blinkVersion;

function useBlinkUntil(boardId: string): number | undefined {
  useSyncExternalStore(subscribeBlinks, blinkSnapshot, blinkSnapshot);
  return blinking.get(boardId);
}

/** Why a board cannot blink now, or null when it may (the server has the last word: it checks the firmware). */
export function cannotBlink(board: Board): string | null {
  if (board.family === "sim") return "A simulated board has no LED.";
  if (board.family !== "esp") return "Only an ESP board running the idle firmware blinks.";
  if (board.status !== "free") return "Only a free board blinks.";
  return null;
}

/**
 * The Identify toggle (plan R35): the first click makes a free board blink for IDENTIFY_SECONDS, the second stops
 * it; it shows the time left and turns itself off when the blink ends or the board stops being free.
 */
export function IdentifyToggle({ board, size = "sm" }: { board: Board; size?: ActionSize }) {
  const now = useNow(1_000);
  const until = useBlinkUntil(board.id);
  const active = until !== undefined && until > now && board.status === "free";
  // The blink ended on its own, or the board was leased or cleaned, which ends it.
  useEffect(() => {
    if (until !== undefined && !active) setBlinking(board.id, null);
  }, [until, active, board.id]);
  const identify = useMutation({
    mutationFn: (on: boolean) => api.identify(board.id, on ? { on, seconds: IDENTIFY_SECONDS } : { on }),
    onSuccess: (result) => {
      setBlinking(board.id, result.identify === "on" ? Date.now() + IDENTIFY_SECONDS * 1000 : null);
    },
  });
  const reason = cannotBlink(board);
  if (active) {
    return (
      <div className="flex items-center gap-2" data-identify="on">
        <span
          className={cn(
            "inline-flex items-center gap-1.5 font-medium text-warning",
            size === "compact" ? "text-sm sm:text-xs" : "text-sm",
          )}
        >
          <Lightbulb className={cn("animate-pulse", size === "compact" ? "size-4 sm:size-3.5" : "size-4")} />
          Blinking, {formatRemaining(new Date(until).toISOString(), now)} left
        </span>
        <Button variant="outline" size={size} disabled={identify.isPending} onClick={() => identify.mutate(false)}>
          <LightbulbOff />
          Stop blinking
        </Button>
      </div>
    );
  }
  return (
    <Button
      variant="outline"
      size={size}
      data-identify="off"
      disabled={reason !== null || identify.isPending}
      title={reason ?? `Blink the board's LED for ${IDENTIFY_SECONDS} s.`}
      onClick={() => identify.mutate(true)}
    >
      <Lightbulb />
      Identify
    </Button>
  );
}
