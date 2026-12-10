// The web UI's routes (plan U24, U25; docs/features/web-ui-technical.md), with TanStack Router: `/setup` and `/login`
// outside the layout, and every other page (the views of the spec's UI table, and `/authorize`, where the owner
// approves a sign-in of `by`) inside the `_app` layout, which only a signed-in owner reaches. A visit without a
// session goes to `/setup` while the owner account does not exist, and to `/login` once it does, which returns to
// the page afterwards.

import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  Outlet,
  type RouterHistory,
  redirect,
} from "@tanstack/react-router";
import type { LiveEvents, LiveSocket } from "./api/live.ts";
import { firstRunQuery, sessionQuery } from "./api/queries.ts";
import { Layout } from "./components/layout.tsx";
import { RouteError } from "./components/route-error.tsx";
import { Toaster } from "./components/toaster.tsx";
import { Button } from "./components/ui/button.tsx";
import { safeRedirect } from "./lib/redirect.ts";
import { AuthorizePage } from "./routes/authorize.tsx";
import { BoardPage } from "./routes/board.tsx";
import { BoardsPage } from "./routes/boards.tsx";
import { LoginPage } from "./routes/login.tsx";
import { QueuePage } from "./routes/queue.tsx";
import { SessionsPage } from "./routes/sessions.tsx";
import { SettingsPage } from "./routes/settings.tsx";
import { SetupPage } from "./routes/setup.tsx";
import { TokensPage } from "./routes/tokens.tsx";

/**
 * What every route's `beforeLoad` and component can read. `connectPreview` opens the serial preview's socket; the
 * browser's WebSocket when absent, a fake in tests.
 */
export type RouterContext = {
  queryClient: QueryClient;
  live: LiveEvents;
  connectPreview?: ((url: string) => LiveSocket) | undefined;
};

function NotFound() {
  return (
    <div className="mx-auto grid max-w-md gap-4 p-10 text-center">
      <h1 className="text-xl font-semibold">Page not found</h1>
      <p className="text-sm text-muted-foreground">This page does not exist in boardyard.</p>
      <Button asChild variant="outline" className="justify-self-center">
        <Link to="/">Back to the boards</Link>
      </Button>
    </div>
  );
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: () => (
    <>
      <Outlet />
      <Toaster />
    </>
  ),
  notFoundComponent: NotFound,
});

export const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  beforeLoad: async ({ context }) => {
    const firstRun = await context.queryClient.fetchQuery(firstRunQuery);
    if (!firstRun.needed) throw redirect({ to: "/login", search: { redirect: undefined } });
  },
  component: SetupPage,
});

export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: (search: Record<string, unknown>): { redirect: string | undefined } => ({
    redirect: typeof search.redirect === "string" ? search.redirect : undefined,
  }),
  beforeLoad: async ({ context, search }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (session !== null) throw redirect({ href: safeRedirect(search.redirect) });
    const firstRun = await context.queryClient.fetchQuery(firstRunQuery);
    if (firstRun.needed) throw redirect({ to: "/setup" });
  },
  component: LoginPage,
});

export const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "_app",
  beforeLoad: async ({ context, location }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (session === null) {
      const firstRun = await context.queryClient.fetchQuery(firstRunQuery);
      if (firstRun.needed) throw redirect({ to: "/setup" });
      throw redirect({ to: "/login", search: { redirect: location.href === "/" ? undefined : location.href } });
    }
    return { session };
  },
  component: function AppLayout() {
    const { session, live } = appRoute.useRouteContext();
    return (
      <Layout session={session} live={live}>
        <Outlet />
      </Layout>
    );
  },
});

export const boardsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  component: BoardsPage,
});

export const boardRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/boards/$boardId",
  component: function BoardRoute() {
    const { boardId } = boardRoute.useParams();
    const { connectPreview } = boardRoute.useRouteContext();
    return <BoardPage key={boardId} boardId={boardId} {...(connectPreview === undefined ? {} : { connectPreview })} />;
  },
});

export const queueRoute = createRoute({ getParentRoute: () => appRoute, path: "/queue", component: QueuePage });

export const sessionsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/sessions",
  component: SessionsPage,
});

export const tokensRoute = createRoute({ getParentRoute: () => appRoute, path: "/tokens", component: TokensPage });

/** Where the owner approves a sign-in of `by` (`by login`) by the code it shows. */
export const authorizeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/authorize",
  component: AuthorizePage,
});

export const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/settings",
  component: SettingsPage,
});

/** Any other path: "Page not found" inside the layout, so it needs a session like every page. */
const notFoundRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "$",
  component: NotFound,
});

export const routeTree = rootRoute.addChildren([
  setupRoute,
  loginRoute,
  appRoute.addChildren([
    boardsRoute,
    boardRoute,
    queueRoute,
    sessionsRoute,
    tokensRoute,
    authorizeRoute,
    settingsRoute,
    notFoundRoute,
  ]),
]);

export function createAppRouter(context: RouterContext, history?: RouterHistory) {
  return createRouter({
    routeTree,
    context,
    ...(history === undefined ? {} : { history }),
    defaultPreload: "intent",
    // A check in beforeLoad that failed (the server did not answer): the shared error with Retry.
    defaultErrorComponent: RouteError,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
