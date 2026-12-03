// Query keys and query options of the web UI (docs/features/web-ui-technical.md). Every query of farm data has a key
// under FARM_KEY, so the live layer (live.ts) can refetch all of it at once after its event socket reconnects; the
// account queries (session, first run) are outside it.

import { queryOptions } from "@tanstack/react-query";
import { api } from "./client.ts";

/** The root of every query key of farm data: boards now; leases, tickets and tokens in later views. */
export const FARM_KEY = ["farm"] as const;

export const queryKeys = {
  session: ["session"] as const,
  firstRun: ["first-run"] as const,
  boards: [...FARM_KEY, "boards"] as const,
};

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
