// The owner's serial preview (plan U25, R26, KTD10): a read-only live view of what a board prints, for
// `WS /api/v1/boards/:id/preview`. One feed per watched board, shared by every viewer of it, started with the first
// and stopped after the last. While the board is leased the feed listens to the lease's logical port (the bytes
// its tunnel and session log get), which writes nothing and counts as no activity; otherwise it reads the board's
// console through the healthcheck, which gives the port up to anyone who needs it. It never writes to the board.
// Documented in docs/features/serial-logs-technical.md.

import { TextDecoder } from "node:util";
import {
  type BoardStatus,
  type PreviewFrame,
  type PreviewSource,
  type PreviewWaitReason,
  SIM_FAMILY,
} from "@boardyard/shared";
import type { PreviewHandlers } from "../cleanup/healthcheck.ts";
import type { Clock, TimeoutHandle } from "../clock.ts";
import type { LeaseEngine } from "../leases/engine.ts";

/** How often a feed without a source, or whose source ended, looks again. */
export const PREVIEW_RECHECK_MS = 1_000;

/** Statuses in which nothing else uses a board's port, so the preview may open it (when no lease holds the board). */
export const CONSOLE_STATUSES: ReadonlySet<BoardStatus> = new Set<BoardStatus>([
  "free",
  "error",
  "disabled",
  "tainted",
  "unidentified",
]);

/** What the preview needs of a lease's logical port: its fan-out of board bytes. */
export type PreviewPort = { subscribe(listener: (chunk: Uint8Array) => void): () => void };

/** A board as `previewBlock` reads it; undefined for an unknown board. */
export type PreviewBoardState =
  | { status: BoardStatus; needsCleanup: boolean; family: string; present: boolean; blinking: boolean }
  | undefined;

/**
 * Why the preview may not open the console of a board no lease holds, or null when it may: a simulated board's
 * simulator does not run outside a lease, an `unreachable`, `powered_off` or absent board has nothing to read, a
 * board in another status (cleaning, probing, power cycling) or waiting for its cleanup is someone else's, and a
 * blinking board could restart when its port opens and stop blinking.
 */
export function previewBlock(board: PreviewBoardState): PreviewWaitReason | null {
  if (board === undefined) return "absent";
  if (board.family === SIM_FAMILY) return "simulated";
  if (board.status === "unreachable") return "unreachable";
  if (board.status === "powered_off") return "powered_off";
  if (board.status === "offline" || !board.present) return "absent";
  if (!CONSOLE_STATUSES.has(board.status) || board.needsCleanup) return "busy";
  if (board.blinking) return "blinking";
  return null;
}

export type SerialPreviewOptions = {
  clock: Clock;
  engine: Pick<LeaseEngine, "onLeaseStarted" | "onLeaseEnded" | "listLeases">;
  /** The logical port of the board in its active lease (LeaseRecordings.readyPort), or undefined. */
  leasePort(leaseId: string, boardId: string): Promise<PreviewPort | undefined>;
  /** The board's console while nothing else needs it (FreeBoardHealthcheck.preview). */
  console(boardId: string, handlers: PreviewHandlers, signal: AbortSignal, allowed: () => boolean): Promise<void>;
  /** The board's state for previewBlock. */
  board(boardId: string): PreviewBoardState;
  recheckMs?: number;
};

/** Called with each frame of a feed; `end` when the preview closes for good (a shutdown). */
export type PreviewViewer = { frame(frame: PreviewFrame): void; end(): void };

type Feed = {
  boardId: string;
  viewers: Set<PreviewViewer>;
  stop: AbortController;
  /** The current attachment, aborted when a lease of the board starts or ends. */
  attempt: AbortController | undefined;
  /** Set by a lease start or end, so the feed looks again at once instead of after PREVIEW_RECHECK_MS. */
  poked: boolean;
  wake: (() => void) | undefined;
  source: { source: PreviewSource; reason: PreviewWaitReason | null } | undefined;
  decoder: TextDecoder;
};

export class SerialPreview {
  readonly #options: SerialPreviewOptions;
  readonly #recheckMs: number;
  readonly #feeds = new Map<string, Feed>();
  readonly #unsubscribe: (() => void)[];
  #closed = false;

  constructor(options: SerialPreviewOptions) {
    this.#options = options;
    this.#recheckMs = options.recheckMs ?? PREVIEW_RECHECK_MS;
    this.#unsubscribe = [
      options.engine.onLeaseStarted(({ boardIds }) => {
        for (const boardId of boardIds) this.#poke(boardId);
      }),
      options.engine.onLeaseEnded(({ boardIds }) => {
        for (const boardId of boardIds) this.#poke(boardId);
      }),
    ];
  }

  /** How many boards have a feed now. */
  get feeds(): number {
    return this.#feeds.size;
  }

  /**
   * Starts sending `boardId`'s frames to `viewer`: first the current source, when the feed already has one, then
   * every frame. Returns the function that stops it. After `close`, `viewer.end` is called at once.
   */
  watch(boardId: string, viewer: PreviewViewer): () => void {
    if (this.#closed) {
      viewer.end();
      return () => {};
    }
    let feed = this.#feeds.get(boardId);
    if (feed === undefined) {
      feed = {
        boardId,
        viewers: new Set([viewer]),
        stop: new AbortController(),
        attempt: undefined,
        poked: false,
        wake: undefined,
        source: undefined,
        decoder: new TextDecoder(),
      };
      this.#feeds.set(boardId, feed);
      // The first look may send its source frame before this returns: the viewer is in the feed already.
      void this.#run(feed);
    } else {
      if (feed.source !== undefined) viewer.frame({ type: "source", ...feed.source });
      feed.viewers.add(viewer);
    }
    const watched = feed;
    return () => {
      watched.viewers.delete(viewer);
      if (watched.viewers.size > 0 || this.#feeds.get(boardId) !== watched) return;
      this.#feeds.delete(boardId);
      this.#end(watched);
    };
  }

  /** Stops every feed and ends every viewer (a shutdown). */
  close(): void {
    this.#closed = true;
    for (const unsubscribe of this.#unsubscribe) unsubscribe();
    for (const feed of this.#feeds.values()) {
      this.#end(feed);
      for (const viewer of feed.viewers) viewer.end();
    }
    this.#feeds.clear();
  }

  #end(feed: Feed): void {
    feed.stop.abort();
    feed.wake?.();
  }

  #poke(boardId: string): void {
    const feed = this.#feeds.get(boardId);
    if (feed === undefined) return;
    feed.poked = true;
    feed.attempt?.abort();
    feed.wake?.();
  }

  async #run(feed: Feed): Promise<void> {
    const { signal } = feed.stop;
    while (!signal.aborted) {
      feed.poked = false;
      const attempt = new AbortController();
      feed.attempt = attempt;
      try {
        await this.#attach(feed, AbortSignal.any([signal, attempt.signal]));
      } catch {
        this.#source(feed, "none", "busy");
      }
      feed.attempt = undefined;
      if (signal.aborted) return;
      await this.#sleep(feed);
    }
  }

  /** Feeds from the board's lease, its console, or nothing, until the source ends or `signal` aborts. */
  async #attach(feed: Feed, signal: AbortSignal): Promise<void> {
    const { boardId } = feed;
    const leaseId = this.#leaseOf(boardId);
    if (leaseId !== undefined) {
      const port = await this.#options.leasePort(leaseId, boardId);
      if (signal.aborted) return;
      if (port === undefined) {
        this.#source(feed, "none", "busy");
        return;
      }
      this.#source(feed, "lease", null);
      const unsubscribe = port.subscribe((chunk) => this.#data(feed, chunk));
      await aborted(signal);
      unsubscribe();
      return;
    }
    const reason = previewBlock(this.#options.board(boardId));
    if (reason !== null) {
      this.#source(feed, "none", reason);
      return;
    }
    let opened = false;
    await this.#options.console(
      boardId,
      {
        opened: () => {
          opened = true;
          this.#source(feed, "console", null);
        },
        data: (chunk) => this.#data(feed, chunk),
      },
      signal,
      () => this.#leaseOf(boardId) === undefined && previewBlock(this.#options.board(boardId)) === null,
    );
    if (!opened && !signal.aborted) this.#source(feed, "none", "busy");
  }

  /** Waits PREVIEW_RECHECK_MS, or less when a lease of the board starts or ends, or the feed stops. */
  #sleep(feed: Feed): Promise<void> {
    if (feed.poked || feed.stop.signal.aborted) return Promise.resolve();
    const { clock } = this.#options;
    return new Promise<void>((resolve) => {
      let timer: TimeoutHandle | undefined;
      const done = () => {
        if (timer !== undefined) clock.clearTimeout(timer);
        timer = undefined;
        feed.wake = undefined;
        resolve();
      };
      feed.wake = done;
      timer = clock.setTimeout(done, this.#recheckMs);
    });
  }

  #leaseOf(boardId: string): string | undefined {
    return this.#options.engine
      .listLeases(undefined, { active: true })
      .find((lease) => lease.items.some((item) => item.boardId === boardId))?.id;
  }

  /** Sends a source frame when the source or its reason changed, and starts a new UTF-8 decoder for it. */
  #source(feed: Feed, source: PreviewSource, reason: PreviewWaitReason | null): void {
    if (feed.source?.source === source && feed.source.reason === reason) return;
    feed.source = { source, reason };
    feed.decoder = new TextDecoder();
    this.#send(feed, { type: "source", source, reason });
  }

  #data(feed: Feed, chunk: Uint8Array): void {
    const text = feed.decoder.decode(chunk, { stream: true });
    if (text === "") return;
    this.#send(feed, { type: "data", at: this.#options.clock.now().toISOString(), text });
  }

  #send(feed: Feed, frame: PreviewFrame): void {
    for (const viewer of [...feed.viewers]) viewer.frame(frame);
  }
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
