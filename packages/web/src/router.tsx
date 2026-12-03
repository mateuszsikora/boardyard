// The web UI's routes (plan U24; docs/features/web-ui-technical.md), with TanStack Router: `/setup` and `/login`
// outside the layout, and every other page inside the `_app` layout, which only a signed-in owner reaches. A visit
// without a session goes to `/setup` while the owner account does not exist, and to `/login` once it does.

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
import type { LiveEvents } from "./api/live.ts";
import { firstRunQuery, sessionQuery } from "./api/queries.ts";
import { Layout } from "./components/layout.tsx";
import { RouteError } from "./components/route-error.tsx";
import { Toaster } from "./components/toaster.tsx";
import { Button } from "./components/ui/button.tsx";
import { safeRedirect } from "./lib/redirect.ts";
import { HomePage } from "./routes/home.tsx";
import { LoginPage } from "./routes/login.tsx";
import { SetupPage } from "./routes/setup.tsx";

/** What every route's `beforeLoad` and component can read. */
export type RouterContext = { queryClient: QueryClient; live: LiveEvents };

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

export const homeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  component: HomePage,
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
  appRoute.addChildren([homeRoute, notFoundRoute]),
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
