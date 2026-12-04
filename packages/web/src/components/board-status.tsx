// The badge of a board status (docs/spec.md, "UI"; docs/features/web-ui-technical.md). Every status has one. The
// statuses that need the owner's attention (`error`, `tainted`, `unreachable`, `offline`) are red with a warning
// sign, so they stand out without colour too; the passing ones (cleaning, probing, power cycling, unidentified)
// amber; `free` green; the rest (`leased`, `disabled`, `powered_off`) grey.

import type { BoardStatus } from "@boardyard/shared";
import { TriangleAlert } from "lucide-react";
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";

export const ATTENTION_STATUSES: ReadonlySet<BoardStatus> = new Set(["error", "tainted", "unreachable", "offline"]);
const PASSING = new Set<BoardStatus>(["cleaning", "probing", "power_cycling", "unidentified"]);

export function BoardStatusBadge({ status }: { status: BoardStatus }) {
  const attention = ATTENTION_STATUSES.has(status);
  return (
    <Badge
      variant="outline"
      data-status={status}
      data-attention={attention || undefined}
      className={cn(
        attention && "border-destructive/50 bg-destructive/10 text-destructive",
        PASSING.has(status) && "border-warning/60",
        status === "free" && "border-success/60",
      )}
    >
      {attention ? <TriangleAlert aria-hidden="true" /> : null}
      {status.replaceAll("_", " ")}
    </Badge>
  );
}
