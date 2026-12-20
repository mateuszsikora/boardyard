// The live data layer of the web UI (plan U24; docs/features/web-ui-technical.md): one `WS /api/v1/events` socket
// per signed-in tab that writes each event into the TanStack Query cache instead of polling. Events whose effect is
// known (a board's status, a board added or removed, a lease's new deadlines) patch the cached board list in
// place; the others refetch the farm's queries once, coalesced. Every time the socket opens, the first time and
// after a drop, the farm's queries are refetched once, so whatever happened while no socket listened is read again.
// The connection state (`connecting`, `live`, `reconnecting`, `stale`) is what the layout shows.

import {
  API_BASE_PATH,
  type Board,
  type BoardDetail,
  type BoardList,
  type FarmEvent,
  type SlotList,
  safeParseEvent,
} from "@boardyard/shared";
import type { QueryClient } from "@tanstack/react-query";
import { FARM_KEY, queryKeys } from "./queries.ts";

/**
 * `connecting`: the first socket of this tab is opening. `live`: the socket is open and the data shown is current.
 * `reconnecting`: the socket dropped less than `staleAfterMs` ago and a new one is being opened; the data shown may
 * miss the last few seconds. `stale`: no socket for longer than that, or the server ended the session; the data
 * shown may be out of date.
 */
export type LiveState = "connecting" | "live" | "reconnecting" | "stale";

/** What the layout reads: the state, and since when there has been no socket (epoch ms, null while live). */
export type LiveSnapshot = { readonly state: LiveState; readonly downSince: number | null };

/** The part of a WebSocket the live layer uses; the browser's WebSocket, or a fake in tests. */
export type LiveSocket = {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(code?: number, reason?: string): void;
};

/** The close code of a socket whose session or token ended (the server's AUTH_ENDED_CLOSE). */
export const AUTH_ENDED_CODE = 4401;

/** How long after a drop the state turns from `reconnecting` to `stale`. */
export const STALE_AFTER_MS = 10_000;

/** The waits before each reconnection attempt; the last one repeats. */
export const RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 5_000, 10_000];

/** How long the live layer gathers events that need a refetch before it refetches once. */
export const REFRESH_DELAY_MS = 250;

export type LiveOptions = {
  queryClient: QueryClient;
  /** Opens a socket; the browser's WebSocket on `WS /api/v1/events` of this page's host by default. */
  connect?: () => LiveSocket;
  /** Called when the server closes the socket because the owner's session ended (signed out elsewhere, reset). */
  onAuthEnded?: () => void;
  staleAfterMs?: number;
  retryDelaysMs?: readonly number[];
  refreshDelayMs?: number;
  now?: () => number;
};

/** The URL of `WS /api/v1/events` on the host that served this page. */
export function eventsUrl(location: { protocol: string; host: string }): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${API_BASE_PATH}/events`;
}

function browserSocket(): LiveSocket {
  return new WebSocket(eventsUrl(window.location)) as unknown as LiveSocket;
}

/**
 * What applyEvent did: patched the cache, needs the farm's queries refetched (after patching what it could), or had
 * nothing to do.
 */
export type Applied = "patched" | "refetch" | "ignored";

/**
 * Applies `patch` to the cached board list. `refetch` when the list does not hold what the patch needs (`patch`
 * returns undefined), and when a request for the list is under way: its answer may predate the event and would
 * overwrite the patch, or, on a first load, the event had no list to patch. `ignored` when the list was never asked
 * for.
 */
function patchBoards(queryClient: QueryClient, patch: (boards: Board[]) => Board[] | undefined): Applied {
  const fetching = queryClient.isFetching({ queryKey: queryKeys.boards }) > 0;
  const list = queryClient.getQueryData<BoardList>(queryKeys.boards);
  if (list === undefined) return fetching ? "refetch" : "ignored";
  const boards = patch(list.boards);
  if (boards === undefined) return "refetch";
  queryClient.setQueryData<BoardList>(queryKeys.boards, { ...list, boards });
  return fetching ? "refetch" : "patched";
}

/** Applies `patch` to the cached detail of board `id` (the Board view's query), when it is cached; false if not. */
function patchDetail(queryClient: QueryClient, id: string, patch: (board: BoardDetail) => BoardDetail): boolean {
  const detail = queryClient.getQueryData<BoardDetail>(queryKeys.board(id));
  if (detail === undefined) return false;
  queryClient.setQueryData<BoardDetail>(queryKeys.board(id), patch(detail));
  return true;
}

/** A board whose last interface is gone, as `GET /boards` shows it: every interface absent, no slot power. */
function unplugged<B extends Board>(board: B): B {
  return {
    ...board,
    interfaces: board.interfaces.map((each) => ({ ...each, present: false, tty: null })),
    power: null,
  };
}

/** Whether the board is in a slot that the cached slot list, when there is one, does not hold. */
function inUnlistedSlot(queryClient: QueryClient, board: Board): boolean {
  const list = queryClient.getQueryData<SlotList>(queryKeys.slots);
  if (list === undefined) return false;
  const listed = new Set(list.slots.map((slot) => slot.id));
  const slots = [board.slot, ...board.interfaces.filter((each) => each.present).map((each) => each.slot)];
  return slots.some((slot) => slot !== null && !listed.has(slot));
}

/**
 * Writes one event into the cache. Board events patch the cached board list and the board's cached detail (a board
 * the list does not hold, a status to or from `leased`, whose holder the event does not carry, and a list being
 * fetched ask for a refetch too, and so does a board added in a slot the cached slot list lacks; a lease does so on a
 * cached detail without the list as well); events that change what the list shows in ways an event does not carry (a
 * lease that ended, a ticket, power, a slot's power verdict, interfaces, flash health) ask for a refetch; the rest
 * change nothing the UI caches.
 */
export function applyEvent(queryClient: QueryClient, event: FarmEvent): Applied {
  switch (event.type) {
    case "board.status": {
      const { boardId, status, previous, unavailableReason } = event.data;
      const detail = patchDetail(queryClient, boardId, (board) => ({ ...board, status, unavailableReason }));
      const applied = patchBoards(queryClient, (boards) =>
        boards.some((board) => board.id === boardId)
          ? boards.map((board) => (board.id === boardId ? { ...board, status, unavailableReason } : board))
          : undefined,
      );
      // A lease granted at once (no ticket) sends board.status alone, and its holder and deadlines are not in it:
      // the badge changes now, the holder with the refetch, also on a Board view opened without the list.
      const leaseChanged = status === "leased" || previous === "leased";
      return leaseChanged && (applied === "patched" || detail) ? "refetch" : applied;
    }
    case "board.added": {
      const added = event.data.board;
      patchDetail(queryClient, added.id, (board) => ({ ...added, recentLeases: board.recentLeases }));
      const applied = patchBoards(queryClient, (boards) =>
        boards.some((board) => board.id === added.id)
          ? boards.map((board) => (board.id === added.id ? added : board))
          : [...boards, added],
      );
      // A board in a slot the cached slot list lacks sits on a hub plugged in since the list was read, which no
      // event announces: the refetch reads that hub's slots.
      return applied === "patched" && inUnlistedSlot(queryClient, added) ? "refetch" : applied;
    }
    case "board.removed": {
      // The board stays in the list, as `GET /boards` keeps it: unplugged, then `offline` with its own
      // board.status. The refetch reads what else changed (its status, its slot's power).
      const { boardId } = event.data;
      patchDetail(queryClient, boardId, unplugged);
      const applied = patchBoards(queryClient, (boards) =>
        boards.some((board) => board.id === boardId)
          ? boards.map((board) => (board.id === boardId ? unplugged(board) : board))
          : undefined,
      );
      return applied === "ignored" ? applied : "refetch";
    }
    case "lease.renewed": {
      const { leaseId, idleExpiresAt, until } = event.data;
      for (const query of queryClient.getQueriesData<BoardDetail>({ queryKey: [...FARM_KEY, "board"] })) {
        const [key, detail] = query;
        if (detail?.holder?.leaseId === leaseId) {
          queryClient.setQueryData<BoardDetail>(key, { ...detail, holder: { ...detail.holder, idleExpiresAt, until } });
        }
      }
      return patchBoards(queryClient, (boards) =>
        boards.map((board) =>
          board.holder?.leaseId === leaseId ? { ...board, holder: { ...board.holder, idleExpiresAt, until } } : board,
        ),
      );
    }
    case "ticket.queued":
    case "ticket.granted":
    case "ticket.expired":
    case "ticket.cancelled":
    case "ticket.ended":
    case "lease.ended":
    case "lease.power":
    case "lease.power_restored":
    case "board.interface_changed":
    case "board.flash_health":
    case "board.settings":
    case "slot.power":
      return "refetch";
    case "lease.operation.started":
    case "lease.operation.finished":
    case "server.clock_unsynchronized":
    case "server.host_health":
    case "server.new_version":
    case "notification.read":
      return "ignored";
  }
}

/**
 * Whether `event` may have changed the notification list (the server's rule, plan U28): stored a notification or
 * added to one's count (a board taken out of the pool, flash health, a lease that ended, the server's own warnings),
 * or marked notifications read in another tab. The list is then read again, even when the event changed nothing
 * else the UI caches.
 */
export function changesNotifications(event: FarmEvent): boolean {
  switch (event.type) {
    case "board.status":
      return event.data.status === "error" || event.data.status === "tainted" || event.data.status === "unreachable";
    case "board.flash_health":
    case "lease.ended":
    case "server.clock_unsynchronized":
    case "server.host_health":
    case "server.new_version":
    case "notification.read":
      return true;
    default:
      return false;
  }
}

/** The event socket of one tab, reconnecting on its own until `stop`. */
export class LiveEvents {
  readonly #queryClient: QueryClient;
  readonly #connect: () => LiveSocket;
  readonly #onAuthEnded: () => void;
  readonly #staleAfterMs: number;
  readonly #retryDelaysMs: readonly number[];
  readonly #refreshDelayMs: number;
  readonly #now: () => number;
  readonly #listeners = new Set<() => void>();
  #snapshot: LiveSnapshot = { state: "connecting", downSince: null };
  #socket: LiveSocket | undefined;
  #running = false;
  #attempt = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #staleTimer: ReturnType<typeof setTimeout> | undefined;
  #refreshTimer: ReturnType<typeof setTimeout> | undefined;
  #refreshFarm = false;

  constructor(options: LiveOptions) {
    this.#queryClient = options.queryClient;
    this.#connect = options.connect ?? browserSocket;
    this.#onAuthEnded = options.onAuthEnded ?? (() => {});
    this.#staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;
    this.#retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.#refreshDelayMs = options.refreshDelayMs ?? REFRESH_DELAY_MS;
    this.#now = options.now ?? Date.now;
  }

  /** The current state; the same object until the state changes (for useSyncExternalStore). */
  snapshot = (): LiveSnapshot => this.#snapshot;

  /** Calls `listener` on every change of the snapshot; returns the function that stops it. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Opens the socket, unless it is open or opening already. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#attempt = 0;
    this.#set({ state: "connecting", downSince: null });
    this.#open();
  }

  /** Closes the socket and stops reconnecting (the owner signed out, or the layout unmounted). */
  stop(): void {
    this.#running = false;
    for (const timer of [this.#retryTimer, this.#staleTimer, this.#refreshTimer]) clearTimeout(timer);
    this.#retryTimer = this.#staleTimer = this.#refreshTimer = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket !== undefined) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close(1000, "The page no longer needs live events.");
    }
  }

  #set(snapshot: LiveSnapshot): void {
    if (snapshot.state === this.#snapshot.state && snapshot.downSince === this.#snapshot.downSince) return;
    this.#snapshot = snapshot;
    for (const listener of this.#listeners) listener();
  }

  #open(): void {
    let socket: LiveSocket;
    try {
      socket = this.#connect();
    } catch {
      this.#dropped();
      return;
    }
    this.#socket = socket;
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      this.#attempt = 0;
      clearTimeout(this.#staleTimer);
      this.#staleTimer = undefined;
      this.#set({ state: "live", downSince: null });
      // Whatever changed while no socket listened, or between a query's answer and this socket, is read again.
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = undefined;
      this.#refreshFarm = false;
      void this.#queryClient.invalidateQueries({ queryKey: FARM_KEY });
    };
    socket.onmessage = (message) => {
      if (this.#socket !== socket || typeof message.data !== "string") return;
      let raw: unknown;
      try {
        raw = JSON.parse(message.data);
      } catch {
        return;
      }
      const parsed = safeParseEvent(raw);
      // An event this version cannot read (a newer server's, or one that does not parse) may still have changed
      // what the UI shows: read the farm again rather than show stale data.
      const applied = parsed.kind === "event" ? applyEvent(this.#queryClient, parsed.event) : "refetch";
      if (applied === "refetch") this.#scheduleRefetch("farm");
      else if (parsed.kind === "event" && changesNotifications(parsed.event)) this.#scheduleRefetch("notifications");
    };
    socket.onclose = (event) => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      if (event.code === AUTH_ENDED_CODE) {
        this.stop();
        this.#set({ state: "stale", downSince: this.#now() });
        this.#onAuthEnded();
        return;
      }
      this.#dropped();
    };
    // A failed socket is followed by `close`, which reconnects.
    socket.onerror = () => {};
  }

  #dropped(): void {
    if (!this.#running) return;
    const downSince = this.#snapshot.downSince ?? this.#now();
    if (this.#snapshot.state !== "stale") this.#set({ state: "reconnecting", downSince });
    if (this.#staleTimer === undefined && this.#snapshot.state !== "stale") {
      const left = Math.max(0, this.#staleAfterMs - (this.#now() - downSince));
      this.#staleTimer = setTimeout(() => {
        this.#staleTimer = undefined;
        if (this.#running && this.#snapshot.state === "reconnecting") this.#set({ state: "stale", downSince });
      }, left);
    }
    const delay = this.#retryDelaysMs[Math.min(this.#attempt, this.#retryDelaysMs.length - 1)] ?? 1_000;
    this.#attempt += 1;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#running) this.#open();
    }, delay);
  }

  /**
   * Refetches the farm's queries, or only the notification list, once the refresh delay has passed; requests in the
   * meantime join it, and the farm's queries include the notification list.
   */
  #scheduleRefetch(scope: "farm" | "notifications"): void {
    if (scope === "farm") this.#refreshFarm = true;
    if (this.#refreshTimer !== undefined) return;
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = undefined;
      const queryKey = this.#refreshFarm ? FARM_KEY : queryKeys.notifications;
      this.#refreshFarm = false;
      void this.#queryClient.invalidateQueries({ queryKey });
    }, this.#refreshDelayMs);
  }
}
