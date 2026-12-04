// The serial preview's connection (plan U25; docs/features/web-ui-technical.md): one `WS /api/v1/boards/:id/preview`
// socket per open preview, whose frames go into a LogBuffer. It never sends anything: the server's preview is read
// only and never counts as lease activity (plan KTD10). A dropped socket is opened again after a short wait, unless
// the session ended (4401), which the live layer handles for the whole page, or PREVIEW_GIVE_UP sockets in a row never
// opened: the server refuses a preview (an unknown board, no preview on this server) before the upgrade, which the
// browser reports only as a close without a reason.

import { API_BASE_PATH, PreviewFrameSchema, type PreviewSource, type PreviewWaitReason } from "@boardyard/shared";
import type { LogBuffer } from "../lib/log-buffer.ts";
import { AUTH_ENDED_CODE, type LiveSocket } from "./live.ts";

/** The URL of the preview socket of `boardId` on the host that served this page. */
export function previewUrl(location: { protocol: string; host: string }, boardId: string): string {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}${API_BASE_PATH}/boards/${encodeURIComponent(boardId)}/preview`;
}

/**
 * `connecting`: the socket is opening. `open`: frames arrive. `retrying`: the socket dropped and opens again
 * shortly. `ended`: the session ended, or PREVIEW_GIVE_UP sockets in a row never opened; `retry()` starts again.
 */
export type PreviewConnectionState = "connecting" | "open" | "retrying" | "ended";

export type PreviewSnapshot = {
  readonly connection: PreviewConnectionState;
  /** Where the bytes come from, as the server's last `source` frame said; null before the first. */
  readonly source: PreviewSource | null;
  readonly reason: PreviewWaitReason | null;
};

/** Waits before each new socket after a drop; the last one repeats. */
export const PREVIEW_RETRY_MS: readonly number[] = [500, 1_000, 2_000, 5_000];

/** How many sockets in a row may fail to open before the preview stops trying (about 18 s with PREVIEW_RETRY_MS). */
export const PREVIEW_GIVE_UP = 6;

export type PreviewOptions = {
  boardId: string;
  buffer: LogBuffer;
  /** Opens the socket at `url`; the browser's WebSocket by default. */
  connect?: (url: string) => LiveSocket;
  retryDelaysMs?: readonly number[];
};

export class PreviewConnection {
  readonly #options: PreviewOptions;
  readonly #connect: (url: string) => LiveSocket;
  readonly #retryDelaysMs: readonly number[];
  readonly #listeners = new Set<() => void>();
  #snapshot: PreviewSnapshot = { connection: "connecting", source: null, reason: null };
  #socket: LiveSocket | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #attempt = 0;
  #running = false;

  constructor(options: PreviewOptions) {
    this.#options = options;
    this.#connect = options.connect ?? ((url) => new WebSocket(url) as unknown as LiveSocket);
    this.#retryDelaysMs = options.retryDelaysMs ?? PREVIEW_RETRY_MS;
  }

  snapshot = (): PreviewSnapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#open();
  }

  /** Starts again after `ended`: the owner's Retry. */
  retry(): void {
    this.stop();
    this.#attempt = 0;
    this.#set({ connection: "connecting" });
    this.start();
  }

  stop(): void {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket !== undefined) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close(1000, "The preview was closed.");
    }
  }

  #set(next: Partial<PreviewSnapshot>): void {
    const snapshot = { ...this.#snapshot, ...next };
    if (
      snapshot.connection === this.#snapshot.connection &&
      snapshot.source === this.#snapshot.source &&
      snapshot.reason === this.#snapshot.reason
    )
      return;
    this.#snapshot = snapshot;
    for (const listener of this.#listeners) listener();
  }

  #open(): void {
    let socket: LiveSocket;
    try {
      socket = this.#connect(previewUrl(window.location, this.#options.boardId));
    } catch {
      this.#retry();
      return;
    }
    this.#socket = socket;
    this.#set({ connection: this.#attempt === 0 ? "connecting" : "retrying" });
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      this.#attempt = 0;
      this.#set({ connection: "open" });
    };
    socket.onmessage = (message) => {
      if (this.#socket !== socket || typeof message.data !== "string") return;
      let raw: unknown;
      try {
        raw = JSON.parse(message.data);
      } catch {
        return;
      }
      const frame = PreviewFrameSchema.safeParse(raw);
      if (!frame.success) return;
      if (frame.data.type === "data") this.#options.buffer.push(frame.data.at, frame.data.text);
      else this.#set({ source: frame.data.source, reason: frame.data.reason });
    };
    socket.onclose = (event) => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      // 4401: the session ended (the live layer signs the page out).
      if (event.code === AUTH_ENDED_CODE) {
        this.#running = false;
        this.#set({ connection: "ended" });
        return;
      }
      this.#retry();
    };
    socket.onerror = () => {};
  }

  #retry(): void {
    if (!this.#running) return;
    // #attempt counts the sockets since the last one that opened.
    if (this.#attempt + 1 >= PREVIEW_GIVE_UP) {
      this.#running = false;
      this.#set({ connection: "ended" });
      return;
    }
    this.#set({ connection: "retrying" });
    const delay = this.#retryDelaysMs[Math.min(this.#attempt, this.#retryDelaysMs.length - 1)] ?? 1_000;
    this.#attempt += 1;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#running) this.#open();
    }, delay);
  }
}
