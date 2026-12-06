// The badge of a board status, and the tone of a board card (docs/spec.md, "UI"; docs/features/web-ui-technical.md).
// Every status has a badge. The statuses that need the owner's attention (`error`, `tainted`, `unreachable`,
// `offline`) are red with a warning sign, so they stand out without colour too; the passing ones (cleaning, probing,
// power cycling, unidentified) amber; `leased` blue; `free` green; the rest (`disabled`, `powered_off`) grey. A card's
// border takes the same colour, and the busy ones (leased, passing) pulse.

import type { BoardStatus } from "@boardyard/shared";
import { TriangleAlert } from "lucide-react";
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";

export const ATTENTION_STATUSES: ReadonlySet<BoardStatus> = new Set(["error", "tainted", "unreachable", "offline"]);
const PASSING = new Set<BoardStatus>(["cleaning", "probing", "power_cycling", "unidentified"]);

/** The colour group of a status, shared by its badge and its card. */
export type StatusTone = "attention" | "passing" | "leased" | "free" | "idle";

export function statusTone(status: BoardStatus): StatusTone {
  if (ATTENTION_STATUSES.has(status)) return "attention";
  if (PASSING.has(status)) return "passing";
  if (status === "leased") return "leased";
  if (status === "free") return "free";
  return "idle";
}

/**
 * The border, background and, for the busy ones, pulse of a card showing a board in `status`. Each tone sets the
 * background itself, so none has to override `bg-card`: a tinted one mixes its colour into the card's, which in the
 * dark theme differs from the page's.
 */
export const CARD_TONE: Record<StatusTone, string> = {
  attention: "border-destructive/60 bg-[color:color-mix(in_oklab,var(--destructive)_6%,var(--card))]",
  passing: "border-warning/80 bg-card [--pulse:var(--color-warning)] motion-safe:animate-card-pulse",
  leased: "border-info/70 bg-card [--pulse:var(--color-info)] motion-safe:animate-card-pulse",
  free: "border-success/60 bg-card",
  idle: "border-muted-foreground/30 bg-[color:color-mix(in_oklab,var(--muted)_60%,var(--card))]",
};

export function BoardStatusBadge({ status }: { status: BoardStatus }) {
  const tone = statusTone(status);
  const attention = tone === "attention";
  return (
    <Badge
      variant="outline"
      data-status={status}
      data-attention={attention || undefined}
      className={cn(
        attention && "border-destructive/50 bg-destructive/10 text-destructive",
        tone === "passing" && "border-warning/60",
        tone === "leased" && "border-info/60",
        tone === "free" && "border-success/60",
      )}
    >
      {attention ? <TriangleAlert aria-hidden="true" /> : null}
      {status.replaceAll("_", " ")}
    </Badge>
  );
}
