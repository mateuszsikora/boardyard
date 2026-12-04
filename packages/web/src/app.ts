// The web UI's state, built once per page (plan U24; docs/features/web-ui-technical.md): the query client with the
// app-wide error rules, the live layer, and the router. Kept apart from main.tsx, which only renders it, so tests
// build the same thing on a memory history.

import { BoardyardError } from "@boardyard/shared";
import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import type { RouterHistory } from "@tanstack/react-router";
import { isUnauthorized } from "./api/client.ts";
import { LiveEvents, type LiveSocket } from "./api/live.ts";
import { queryKeys } from "./api/queries.ts";
import { showToast } from "./components/toaster.tsx";
import { createAppRouter } from "./router.tsx";

declare module "@tanstack/react-query" {
  interface Register {
    defaultError: BoardyardError;
    mutationMeta: {
      /** false when the page shows the mutation's error itself (the account forms); a toast otherwise. */
      toast?: boolean;
    };
  }
}

export type AppOptions = {
  history?: RouterHistory;
  /** Opens the event socket; the browser's WebSocket by default. */
  connect?: () => LiveSocket;
  /** Opens a serial preview's socket at its URL; the browser's WebSocket by default. */
  connectPreview?: (url: string) => LiveSocket;
};

export function createWebApp(options: AppOptions = {}) {
  // The session ended (signed out in another tab, password reset, expired): forget it and let the routes send the
  // browser to the login page.
  const signedOut = () => {
    queryClient.setQueryData(queryKeys.session, null);
    void router.invalidate();
  };
  const queryClient: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      // The session query answers null rather than failing, so this is the session ending under another query.
      onError: (error) => {
        if (isUnauthorized(error)) signedOut();
      },
    }),
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        // The account forms show their own errors, a wrong password (`unauthorized`) among them.
        if (mutation.options.meta?.toast === false) return;
        if (isUnauthorized(error)) {
          signedOut();
          return;
        }
        showToast({
          kind: "error",
          title: error.message,
          ...(error instanceof BoardyardError && error.hint !== "" ? { description: error.hint } : {}),
        });
      },
    }),
    defaultOptions: {
      queries: {
        // An answer the server refused (4xx) is not retried; a dropped connection or a 5xx is, twice.
        retry: (failures, error) =>
          failures < 2 && !(error instanceof BoardyardError && error.status !== null && error.status < 500),
        // The live layer refetches what changed; a window regaining focus does not need to.
        refetchOnWindowFocus: false,
      },
    },
  });
  const live = new LiveEvents({
    queryClient,
    onAuthEnded: signedOut,
    ...(options.connect ? { connect: options.connect } : {}),
  });
  const router = createAppRouter({ queryClient, live, connectPreview: options.connectPreview }, options.history);
  return { queryClient, live, router };
}
