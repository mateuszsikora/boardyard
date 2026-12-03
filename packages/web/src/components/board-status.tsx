// The badge of a board status (docs/spec.md, "UI"; docs/features/web-ui-technical.md). The statuses that need the
// owner's attention (`error`, `tainted`, `unreachable`, `offline`) are red; the passing ones (cleaning, probing,
// power cycling) amber; `free` green; the rest grey.

import type { BoardStatus } from "@boardyard/shared";
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";

const ATTENTION = new Set<BoardStatus>(["error", "tainted", "unreachable", "offline"]);
const PASSING = new Set<BoardStatus>(["cleaning", "probing", "power_cycling", "unidentified"]);

export function BoardStatusBadge({ status }: { status: BoardStatus }) {
  return (
    <Badge
      variant="outline"
      data-status={status}
      className={cn(
        ATTENTION.has(status) && "border-destructive/50 text-destructive",
        PASSING.has(status) && "border-warning/60",
        status === "free" && "border-success/60",
      )}
    >
      {status.replaceAll("_", " ")}
    </Badge>
  );
}
