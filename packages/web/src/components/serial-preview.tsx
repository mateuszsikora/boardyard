// The serial preview of the Board view (plan U25, R26; docs/features/web-ui-user.md): a read-only log view, not a
// terminal (plan Key Decisions). One row per line with the RPi time of its first byte, ANSI colours as styles, only
// the rows in view rendered, autoscroll that pauses while the owner scrolls up, a text search, and plain selection
// and copy. It reads `WS /api/v1/boards/:id/preview` and sends nothing to the board.

import type { PreviewWaitReason } from "@boardyard/shared";
import { ArrowDown, Copy, Eraser, RotateCw, Search } from "lucide-react";
import type * as React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { LiveSocket } from "../api/live.ts";
import { PreviewConnection, type PreviewSnapshot } from "../api/preview.ts";
import { LogBuffer, type LogLine, type Span, type SpanStyle } from "../lib/log-buffer.ts";
import { cn } from "../lib/utils.ts";
import { showToast } from "./toaster.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";

/** The height of one row, in pixels: the rows are `h-5`. */
export const ROW_HEIGHT = 20;

/** Rows rendered above and below the ones in view, so a fast scroll shows no blank. */
const OVERSCAN = 20;

/** Rows rendered when the view has no height yet (or none at all, as in jsdom). */
const FALLBACK_ROWS = 60;

/** How close to the bottom, in pixels, still counts as at the bottom. */
const BOTTOM_SLACK = ROW_HEIGHT / 2;

/** True when the scroll position shows the last row. */
export function atBottom(element: { scrollTop: number; scrollHeight: number; clientHeight: number }): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_SLACK;
}

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hour12: false,
});

/** `HH:MM:SS.mmm` in the browser's time zone, of an RPi timestamp. */
export function formatLineTime(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : clock.format(date);
}

const WAITING: Record<PreviewWaitReason, string> = {
  absent: "The board is not plugged in.",
  unreachable: "The board does not answer on its port.",
  powered_off: "The board's slot is powered off.",
  busy: "Waiting: a cleanup, a probe, a power cycle, a check or identify is using the board's port.",
  simulated: "A simulated board's simulator runs only during a lease or a cleanup.",
  blinking: "Paused while the board blinks for identify: opening its port could end the blink.",
};

/** The status line above the rows: where the text comes from now. */
export function describePreview(snapshot: PreviewSnapshot): string {
  if (snapshot.connection === "ended") return "The preview stopped: the server refused it or did not answer.";
  if (snapshot.connection !== "open") return snapshot.connection === "connecting" ? "Connecting…" : "Reconnecting…";
  if (snapshot.source === "lease") return "Live: the board's output during its lease.";
  if (snapshot.source === "console") return "Live: the board's output, read from its port while it is not leased.";
  if (snapshot.source === "none" && snapshot.reason !== null) return WAITING[snapshot.reason];
  return "Waiting for the board…";
}

function spanStyle(style: SpanStyle | null): React.CSSProperties | undefined {
  if (style === null) return undefined;
  return {
    ...(style.fg === undefined ? {} : { color: style.fg }),
    ...(style.bg === undefined ? {} : { backgroundColor: style.bg }),
    ...(style.bold ? { fontWeight: 700 } : {}),
    ...(style.dim ? { opacity: 0.7 } : {}),
    ...(style.italic ? { fontStyle: "italic" } : {}),
    ...(style.underline ? { textDecoration: "underline" } : {}),
  };
}

/** The spans of a line with every match of `query` (lower case) marked. */
function highlighted(spans: readonly Span[], text: string, query: string): React.ReactNode[] {
  const ranges: [number, number][] = [];
  if (query !== "") {
    const lower = text.toLowerCase();
    for (let at = lower.indexOf(query); at !== -1; at = lower.indexOf(query, at + query.length)) {
      ranges.push([at, at + query.length]);
    }
  }
  const nodes: React.ReactNode[] = [];
  let offset = 0;
  for (const span of spans) {
    const start = offset;
    const end = offset + span.text.length;
    offset = end;
    const style = spanStyle(span.style);
    const inside = ranges.filter(([from, to]) => from < end && to > start);
    if (inside.length === 0) {
      nodes.push(
        // A span's offset in its line names it: spans are never empty.
        <span key={start} style={style}>
          {span.text}
        </span>,
      );
      continue;
    }
    let cursor = start;
    const parts: React.ReactNode[] = [];
    for (const [from, to] of inside) {
      const a = Math.max(from, start);
      const b = Math.min(to, end);
      if (a > cursor) parts.push(span.text.slice(cursor - start, a - start));
      parts.push(
        <mark key={a} className="rounded-sm bg-yellow-300 text-black">
          {span.text.slice(a - start, b - start)}
        </mark>,
      );
      cursor = b;
    }
    if (cursor < end) parts.push(span.text.slice(cursor - start));
    nodes.push(
      <span key={start} style={style}>
        {parts}
      </span>,
    );
  }
  return nodes;
}

function Row({ line, query }: { line: LogLine; query: string }) {
  return (
    <div className="flex h-5 items-center gap-3 whitespace-pre px-3 leading-5" data-line={line.id}>
      <span className="shrink-0 select-none text-zinc-500 tabular-nums">{formatLineTime(line.at)}</span>
      <span className="min-w-0">{line.text === "" ? " " : highlighted(line.spans, line.text, query)}</span>
    </div>
  );
}

export type SerialPreviewProps = {
  boardId: string;
  /** Opens the preview socket; the browser's WebSocket by default. Tests pass a fake. */
  connect?: (url: string) => LiveSocket;
  /** The buffer to fill; a new one by default. Tests pass their own to push lines. */
  buffer?: LogBuffer;
  className?: string;
};

export function SerialPreview({ boardId, connect, buffer: given, className }: SerialPreviewProps) {
  const buffer = useMemo(() => given ?? new LogBuffer(), [given]);
  const connection = useMemo(
    () => new PreviewConnection({ boardId, buffer, ...(connect === undefined ? {} : { connect }) }),
    [boardId, buffer, connect],
  );
  useEffect(() => {
    connection.start();
    return () => connection.stop();
  }, [connection]);
  const snapshot = useSyncExternalStore(connection.subscribe, connection.snapshot, connection.snapshot);
  useSyncExternalStore(buffer.subscribe, buffer.version, buffer.version);

  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const all = buffer.lines;
  const lines = needle === "" ? all : all.filter((line) => line.text.toLowerCase().includes(needle));

  const viewport = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  // `follow` as the scroll handler reads it, so it decides without a side effect inside a state updater.
  const following = useRef(true);
  const [pausedAt, setPausedAt] = useState(0);
  /** The rows as last rendered, to tell how many of them the buffer dropped since. */
  const rendered = useRef<readonly LogLine[]>([]);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(0);

  const onScroll = useCallback(() => {
    const element = viewport.current;
    if (element === null) return;
    setScrollTop(element.scrollTop);
    setHeight(element.clientHeight);
    const bottom = atBottom(element);
    if (following.current && !bottom) setPausedAt(buffer.lastId);
    following.current = bottom;
    setFollow(bottom);
  }, [buffer]);

  // While following, every change scrolls to the last row.
  useLayoutEffect(() => {
    const element = viewport.current;
    if (element === null) return;
    setHeight(element.clientHeight);
    const before = rendered.current;
    rendered.current = lines;
    if (follow) {
      element.scrollTop = element.scrollHeight;
      setScrollTop(element.scrollTop);
      return;
    }
    // Paused: when the buffer dropped its oldest lines, move up by as many rows, so the rows in view stay put.
    const oldest = all[0]?.id;
    if (oldest === undefined) return;
    const dropped = before.findIndex((line) => line.id >= oldest);
    const rows = dropped === -1 ? before.length : dropped;
    if (rows > 0) {
      element.scrollTop = Math.max(0, element.scrollTop - rows * ROW_HEIGHT);
      setScrollTop(element.scrollTop);
    }
  }, [follow, lines, all]);

  const resume = () => {
    const element = viewport.current;
    following.current = true;
    setFollow(true);
    if (element !== null) element.scrollTop = element.scrollHeight;
  };

  const visibleRows = height > 0 ? Math.ceil(height / ROW_HEIGHT) : FALLBACK_ROWS;
  const first = follow
    ? Math.max(0, lines.length - visibleRows - OVERSCAN)
    : Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(lines.length, first + visibleRows + 2 * OVERSCAN);
  const newLines = follow ? 0 : buffer.lastId - pausedAt;

  const copyAll = async () => {
    const text = lines.map((line) => `${formatLineTime(line.at)}  ${line.text}`).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      showToast({ kind: "success", title: `Copied ${lines.length} lines.` });
    } catch {
      showToast({
        kind: "error",
        title: "The browser did not allow copying.",
        description: "Select the rows and copy them instead.",
      });
    }
  };

  return (
    <div className={cn("grid gap-2", className)}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-sm text-muted-foreground" data-testid="preview-status">
          {describePreview(snapshot)}
        </p>
        {snapshot.connection === "ended" ? (
          <Button variant="outline" size="sm" onClick={() => connection.retry()}>
            <RotateCw />
            Retry
          </Button>
        ) : null}
        <div className="relative">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search the preview"
            placeholder="Search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-9 w-48 pl-8"
          />
        </div>
        {needle === "" ? null : (
          <span className="text-xs text-muted-foreground" data-testid="preview-matches">
            {lines.length} of {all.length} lines
          </span>
        )}
        <Button variant="outline" size="sm" onClick={() => void copyAll()} disabled={lines.length === 0}>
          <Copy />
          Copy
        </Button>
        <Button variant="outline" size="sm" onClick={() => buffer.clear()} disabled={all.length === 0}>
          <Eraser />
          Clear
        </Button>
      </div>
      <div className="relative">
        <div
          ref={viewport}
          onScroll={onScroll}
          role="log"
          aria-label="Serial preview"
          data-follow={follow}
          className="h-96 overflow-auto rounded-lg border bg-zinc-950 py-1 font-mono text-xs text-zinc-100"
        >
          {lines.length === 0 ? (
            <p className="px-3 py-2 text-zinc-500">{needle === "" ? "No output yet." : "No line matches."}</p>
          ) : (
            <div style={{ height: lines.length * ROW_HEIGHT, position: "relative", minWidth: "100%" }}>
              <div style={{ position: "absolute", top: first * ROW_HEIGHT, left: 0, minWidth: "100%" }}>
                {lines.slice(first, last).map((line) => (
                  <Row key={line.id} line={line} query={needle} />
                ))}
              </div>
            </div>
          )}
        </div>
        {follow ? null : (
          <Button size="sm" className="absolute right-4 bottom-3 shadow-md" onClick={resume}>
            <ArrowDown />
            {newLines > 0
              ? `${newLines} new ${newLines === 1 ? "line" : "lines"}, resume autoscroll`
              : "Resume autoscroll"}
          </Button>
        )}
      </div>
    </div>
  );
}
