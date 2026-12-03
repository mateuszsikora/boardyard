// The live layer's connection state in the layout (plan U24; docs/features/web-ui-technical.md), so the owner never
// reads stale data without knowing: a badge in the header, and a banner under it while the data may be out of date.

import { useSyncExternalStore } from "react";
import type { LiveEvents, LiveSnapshot, LiveState } from "../api/live.ts";
import { cn } from "../lib/utils.ts";

export function useLiveSnapshot(live: LiveEvents): LiveSnapshot {
  return useSyncExternalStore(live.subscribe, live.snapshot, live.snapshot);
}

const LABELS: Record<LiveState, { text: string; title: string; dot: string }> = {
  connecting: { text: "Connecting", title: "Opening the live connection to the server.", dot: "bg-muted-foreground" },
  live: { text: "Live", title: "Changes on the farm show here as they happen.", dot: "bg-success" },
  reconnecting: {
    text: "Reconnecting",
    title: "The live connection dropped; changes of the last few seconds may be missing until it is back.",
    dot: "bg-warning animate-pulse",
  },
  stale: {
    text: "Stale",
    title: "No live connection: what you see may be out of date.",
    dot: "bg-destructive",
  },
};

export function ConnectionBadge({ snapshot }: { snapshot: LiveSnapshot }) {
  const label = LABELS[snapshot.state];
  return (
    <span
      title={label.title}
      className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium"
      data-state={snapshot.state}
    >
      <span className={cn("size-2 rounded-full", label.dot)} aria-hidden="true" />
      {label.text}
    </span>
  );
}

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** The banner of the `stale` state; nothing in the others. */
export function StaleBanner({ snapshot }: { snapshot: LiveSnapshot }) {
  if (snapshot.state !== "stale") return null;
  const since = snapshot.downSince === null ? "" : ` since ${time.format(snapshot.downSince)}`;
  return (
    <div role="alert" className="border-b border-destructive/50 bg-destructive/10 px-4 py-2 text-sm">
      <span className="font-medium">No live connection to the server{since}.</span> What you see may be out of date;
      boardyard keeps trying to reconnect and reloads the data when it does.
    </div>
  );
}
