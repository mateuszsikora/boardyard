// Query keys and query options of the web UI (docs/features/web-ui-technical.md). Every query of farm data has a key
// under FARM_KEY, so the live layer (live.ts) can refetch all of it at once after its event socket reconnects; the
// account queries (session, first run) are outside it.

import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { api } from "./client.ts";

/** The root of every query key of farm data: boards, slots, leases, tickets, tokens, settings and notifications. */
export const FARM_KEY = ["farm"] as const;

export const queryKeys = {
  session: ["session"] as const,
  firstRun: ["first-run"] as const,
  boards: [...FARM_KEY, "boards"] as const,
  board: (id: string) => [...FARM_KEY, "board", id] as const,
  boardSettings: (id: string) => [...FARM_KEY, "board-settings", id] as const,
  slots: [...FARM_KEY, "slots"] as const,
  leases: [...FARM_KEY, "leases"] as const,
  tickets: [...FARM_KEY, "tickets"] as const,
  tokens: [...FARM_KEY, "tokens"] as const,
  settings: [...FARM_KEY, "settings"] as const,
  logUsage: [...FARM_KEY, "log-usage"] as const,
  hostSettings: [...FARM_KEY, "host-settings"] as const,
  /** Every page size of the notification list; the live layer refetches them all at once. */
  notifications: [...FARM_KEY, "notifications"] as const,
  notificationList: (limit: number) => [...FARM_KEY, "notifications", limit] as const,
};

/** How many notifications the list shows at first, and how many more each "Show more" adds. */
export const NOTIFICATION_PAGE = 50;

/** How many leases the Sessions view lists: the newest, active and ended. */
export const SESSION_LIST_LIMIT = 200;

/** The owner's session, or null. Read again whenever a route needs it and it is older than a minute. */
export const sessionQuery = queryOptions({
  queryKey: queryKeys.session,
  queryFn: ({ signal }) => api.session({ signal }),
  staleTime: 60_000,
});

export const firstRunQuery = queryOptions({
  queryKey: queryKeys.firstRun,
  queryFn: ({ signal }) => api.firstRun({ signal }),
});

/** The board list. The live layer keeps it current, so it never goes stale on its own. */
export const boardsQuery = queryOptions({
  queryKey: queryKeys.boards,
  queryFn: ({ signal }) => api.boards({ signal }),
  staleTime: Number.POSITIVE_INFINITY,
});

/** One board with its recent leases. Refetched with the farm's queries; board events patch it too. */
export const boardQuery = (id: string) =>
  queryOptions({
    queryKey: queryKeys.board(id),
    queryFn: ({ signal }) => api.board(id, { signal }),
    staleTime: Number.POSITIVE_INFINITY,
  });

/** One board's settings (owner only). Refetched with the farm's queries, so a `board.settings` event updates it. */
export const boardSettingsQuery = (id: string) =>
  queryOptions({
    queryKey: queryKeys.boardSettings(id),
    queryFn: ({ signal }) => api.boardSettings(id, { signal }),
    staleTime: Number.POSITIVE_INFINITY,
  });

export const slotsQuery = queryOptions({
  queryKey: queryKeys.slots,
  queryFn: ({ signal }) => api.slots({ signal }),
  staleTime: Number.POSITIVE_INFINITY,
});

export const leasesQuery = queryOptions({
  queryKey: queryKeys.leases,
  queryFn: ({ signal }) => api.leases(SESSION_LIST_LIMIT, { signal }),
  staleTime: Number.POSITIVE_INFINITY,
});

export const ticketsQuery = queryOptions({
  queryKey: queryKeys.tickets,
  queryFn: ({ signal }) => api.tickets({ signal }),
  staleTime: Number.POSITIVE_INFINITY,
});

/** Tokens change their last use with every request an agent makes, which no event announces: read on each visit. */
export const tokensQuery = queryOptions({
  queryKey: queryKeys.tokens,
  queryFn: ({ signal }) => api.tokens({ signal }),
});

export const settingsQuery = queryOptions({
  queryKey: queryKeys.settings,
  queryFn: ({ signal }) => api.settings({ signal }),
});

/** Session log usage grows with every line a board prints: read on each visit. */
export const logUsageQuery = queryOptions({
  queryKey: queryKeys.logUsage,
  queryFn: ({ signal }) => api.logUsage({ signal }),
});

/** The host settings with the disk and temperature now: read on each visit. */
export const hostSettingsQuery = queryOptions({
  queryKey: queryKeys.hostSettings,
  queryFn: ({ signal }) => api.hostSettings({ signal }),
});

/**
 * The newest `limit` notifications. The live layer refetches them on the events that may store one; "Show more"
 * keeps the shorter list on screen while the longer one loads.
 */
export const notificationsQuery = (limit: number) =>
  queryOptions({
    queryKey: queryKeys.notificationList(limit),
    queryFn: ({ signal }) => api.notifications(limit, { signal }),
    staleTime: Number.POSITIVE_INFINITY,
    placeholderData: keepPreviousData,
  });
