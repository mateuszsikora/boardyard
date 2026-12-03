# Web UI: technical

How `packages/web` (`@boardyard/web`) is built and how it works: the React single-page app the server serves at `/` (plan U24, plan R26, R31), its routes and the account screens, the HTTP client, the live layer that keeps the TanStack Query cache current over `WS /api/v1/events`, the shared pattern for query and mutation states, and how it stays inside the server's Content-Security-Policy. What the owner sees is in [the web UI user document](web-ui-user.md); how the server serves the build is in [the server technical document](server-technical.md#the-web-ui). Why it is built this way: [the web UI decisions](../decisions/web.md).

## Data flow

| Module | What it holds |
|---|---|
| `index.html` | The page: `#root`, the icon, and the module script `/src/main.tsx`, which `vite build` replaces with the hashed bundle under `/assets/`. |
| `src/main.tsx` | The entry point: imports `src/zod-config.ts` first, then renders `createWebApp()`'s router inside `QueryClientProvider` and `StrictMode`, and imports `src/index.css`. |
| `src/zod-config.ts` | `z.config({ jitless: true })`, evaluated before any module that builds a zod schema. |
| `src/app.ts` | `createWebApp({ history?, connect? })`: the `QueryClient` with the app-wide error rules, the `LiveEvents`, and the router; `AppOptions`. Also the type registration of TanStack Query (`defaultError: BoardyardError`, `mutationMeta: { toast?: boolean }`). |
| `src/router.tsx` | The routes, `createAppRouter(context, history?)`, `routeTree`, and `RouterContext` (`{ queryClient, live }`). |
| `src/api/client.ts` | `request(method, path, schema, options)`, `api` (the calls the shell makes), `isUnauthorized`, `SessionSchema`, and the types `Session` and `CallOptions`. |
| `src/api/queries.ts` | `FARM_KEY`, `queryKeys`, and the query options `sessionQuery`, `firstRunQuery` and `boardsQuery`. |
| `src/api/live.ts` | `LiveEvents`, `applyEvent`, `eventsUrl`, the constants `AUTH_ENDED_CODE`, `STALE_AFTER_MS`, `RETRY_DELAYS_MS` and `REFRESH_DELAY_MS`, and the types `LiveState`, `LiveSnapshot`, `LiveSocket`, `LiveOptions` and `Applied`. |
| `src/routes/setup.tsx` | `SetupPage`, the account creation screen, and `PASSWORDS_DIFFER`. |
| `src/routes/login.tsx` | `LoginPage`, the sign-in screen. |
| `src/routes/home.tsx` | `HomePage`, the board list. |
| `src/components/layout.tsx` | `Layout`: the header, the stale banner and the page; it starts the live layer when it mounts and stops it when it unmounts. |
| `src/components/connection-status.tsx` | `useLiveSnapshot`, `ConnectionBadge`, `StaleBanner`. |
| `src/components/notifications.tsx` | `Notifications`, the notification icon and its empty list. |
| `src/components/query-state.tsx` | `QueryState`, `InlineError`, `SkeletonRows`, `describeError`. |
| `src/components/route-error.tsx` | `RouteError`, the router's `defaultErrorComponent`. |
| `src/components/toaster.tsx` | `showToast`, `dismissToast`, `currentToasts`, `Toaster`, `TOAST_MS`, and the `Toast` type. |
| `src/components/auth-card.tsx` | `AuthCard`, the frame of the account screens. |
| `src/components/board-status.tsx` | `BoardStatusBadge`. |
| `src/components/ui/` | The shadcn/ui components, copied in and adapted: `button.tsx` (`Button`, `buttonVariants`), `input.tsx`, `label.tsx`, `card.tsx`, `skeleton.tsx`, `badge.tsx`, `popover.tsx`. |
| `src/lib/utils.ts` | `cn`, which joins class names with `clsx` and resolves Tailwind conflicts with `tailwind-merge`. |
| `src/lib/redirect.ts` | `safeRedirect`. |
| `src/index.css` | Tailwind 4 (`@import "tailwindcss"`) and the shadcn/ui theme: CSS variables for the light theme on `:root` and the dark one under `prefers-color-scheme: dark`, mapped to Tailwind colours with `@theme inline` (`background`, `foreground`, `card`, `popover`, `primary`, `secondary`, `muted`, `accent`, `destructive`, `success`, `warning`, `border`, `input`, `ring`). |
| `public/favicon.svg` | The icon, copied to the build as it is. |

### Start

`createWebApp` builds one `QueryClient`, one `LiveEvents` on it, and the router with `{ queryClient, live }` as its context; `main.tsx` renders it into `#root`. The router uses the browser's history unless a test passes one, and preloads a route on hover (`defaultPreload: "intent"`).

### Routes and the account screens

| Route | Path | `beforeLoad` | Component |
|---|---|---|---|
| root | | | `<Outlet />` and `<Toaster />`; `notFoundComponent` "Page not found" |
| `setupRoute` | `/setup` | `fetchQuery(firstRunQuery)`; not needed: redirect to `/login` | `SetupPage` |
| `loginRoute` | `/login` (search `redirect`) | `fetchQuery(sessionQuery)`; a session: redirect to `safeRedirect(redirect)`. Else `fetchQuery(firstRunQuery)`; needed: redirect to `/setup` | `LoginPage` |
| `appRoute` | pathless, id `_app` | `fetchQuery(sessionQuery)`; no session: redirect to `/setup` when first run is needed, else to `/login` with `redirect` set to the visited `href` (left out for `/`). Returns `{ session }` into the context | `Layout` around `<Outlet />` |
| `homeRoute` | `/` under `_app` | | `HomePage` |
| `notFoundRoute` | `$` under `_app` | | "Page not found", inside the layout, so an unknown path needs a session too |

`safeRedirect(target)` resolves a string starting with `/` against a placeholder origin, as the browser would resolve it, and returns its path, search and hash when it stays on that origin; anything else is `/`. So the sign-in screen never sends the browser to another site, whether the target is `//host`, `/\host`, or `/` with a tab or newline before `/host`, which URL parsing strips.

A `beforeLoad` that throws (the session or first-run read fails because the server did not answer or answered `5xx`) renders `RouteError`, the router's `defaultErrorComponent`: the error as `InlineError`, with a **Retry** button that calls the router's `reset` and `router.invalidate()`, so every check runs again.

`SetupPage` reads the form with `FormData`, refuses a confirmation that differs (`PASSWORDS_DIFFER`) before any request, and calls `api.completeFirstRun({ email, password, name? })` (`name` only when not blank). On success it sets the first-run query to `{ needed: false }`, invalidates the session query and navigates to `/`. `LoginPage` calls `api.signIn({ email, password })`, invalidates the session query and navigates to `safeRedirect(redirect)`. Both mutations carry `meta: { toast: false }` and show their error in the form, through `AuthCard`'s `InlineError`. `Layout`'s **Sign out** calls `api.signOut()`, then stops the live layer, clears the query cache and navigates to `/login`.

The session ends under an open page when a query fails with `unauthorized`, when a mutation without `meta.toast: false` does, or when the server closes the event socket with `4401` (its `AUTH_ENDED_CLOSE`: the session was signed out elsewhere, reset, or expired). `createWebApp`'s `signedOut` then sets the session query to `null` and calls `router.invalidate()`, so `appRoute`'s `beforeLoad` runs again and redirects to `/login`.

### The HTTP client

`request(method, path, schema, { body?, signal? })` calls `fetch` with `credentials: "same-origin"`, `accept: application/json`, and a JSON body with its content type when there is one. The browser adds the `Origin` header to every mutation itself, which the server's CSRF check needs ([the auth technical document](auth-technical.md#data-flow)). It returns the answer parsed with `schema`, and throws a `BoardyardError`:

- for a non-2xx answer in the shared error format: `BoardyardError.fromBody(body, status)`;
- for a non-2xx answer outside it: `internal_error` with the status;
- for a request that never got an answer: `server_unreachable`;
- for an answer `schema` refuses: `internal_error`.

An aborted request rethrows the abort. `api` holds the calls of the shell:

| Call | Request | Returns |
|---|---|---|
| `api.session()` | `GET /api/v1/auth/get-session` | `Session` (`user` `{ id, email, name }`, `session` `{ expiresAt }`), or `null` for `unauthorized`: without a session the scope check answers `401` before Better Auth does |
| `api.firstRun()` | `GET /api/v1/first-run` | `FirstRunStatus` |
| `api.completeFirstRun(body)` | `POST /api/v1/first-run` | the `Account`; the answer's cookie signs the browser in |
| `api.signIn(body)` | `POST /api/v1/auth/sign-in/email` | the `Account` |
| `api.signOut()` | `POST /api/v1/auth/sign-out` with `{}` | nothing |
| `api.boards()` | `GET /api/v1/boards` | `BoardList` |

### Queries

| Query | Key | `staleTime` |
|---|---|---|
| `sessionQuery` | `["session"]` | 60 s: a route reads the server again when its copy is older |
| `firstRunQuery` | `["first-run"]` | 0 |
| `boardsQuery` | `["farm", "boards"]` | infinite: the live layer keeps it current |

Every query of farm data has a key under `FARM_KEY` (`["farm"]`), so the live layer refetches them all with one `invalidateQueries({ queryKey: FARM_KEY })`; the account queries are outside it. Queries retry twice, except after an answer with a status below 500, and do not refetch when the window regains focus.

### The live layer

`LiveEvents` holds one socket per tab. `start()` (from `Layout`'s effect) opens it with `connect()`, the browser's `WebSocket` on `eventsUrl(window.location)`: `ws://<host>/api/v1/events`, `wss://` when the page came over TLS. The session cookie and the `Origin` header go with the upgrade, so the server's checks for a WebSocket apply ([the auth technical document](auth-technical.md#data-flow)). `stop()` closes it with `1000` and cancels every timer.

Its state, read through `snapshot()` and `subscribe()` (for `useSyncExternalStore`), is a `LiveSnapshot` `{ state, downSince }`:

```mermaid
stateDiagram-v2
  [*] --> connecting: start()
  connecting --> live: socket opens
  connecting --> reconnecting: socket closes
  live --> reconnecting: socket closes
  reconnecting --> live: a new socket opens
  reconnecting --> stale: STALE_AFTER_MS without a socket
  stale --> live: a new socket opens
  live --> stale: closed with 4401
```

- On every `open`, the first one included: state `live`, the retry count back to 0, and `invalidateQueries({ queryKey: FARM_KEY })`, which refetches the active farm queries once. That covers the events missed while no socket listened and those between a query's answer and the socket's subscription.
- On a `close` other than `4401`: state `reconnecting` with `downSince` set to the time of the first drop, a timer that turns it `stale` once `STALE_AFTER_MS` (10 s) have passed since then, and a new socket after the next of `RETRY_DELAYS_MS` (0.5, 1, 2, 5, then every 10 s). The server's `1001` at shutdown and `1013` for a slow reader are drops like any other.
- On a `close` with `4401`: `stop()`, state `stale`, and `onAuthEnded` (`signedOut` above). No reconnection.
- On a message: `JSON.parse`, then `safeParseEvent` of `@boardyard/shared`, then `applyEvent(queryClient, event)`. A frame that is no JSON is dropped; an event this version cannot read (an unknown type, or invalid data) counts as `refetch`.

`applyEvent` returns what it did, `patched`, `refetch` or `ignored`, and the `switch` over every event type makes the compiler ask for a decision on each new one:

| Event | Effect on the cached board list |
|---|---|
| `board.status` | Sets `status` and `unavailableReason` of the board. A status to or from `leased` is also a `refetch`: a lease granted at once, without a ticket, sends `board.status` alone, and the holder and its deadlines are not in it. A board the list does not hold: `refetch`. |
| `board.added` | Replaces the board with the event's, or appends it. |
| `board.removed` | Removes the board. |
| `lease.renewed` | Sets `holder.idleExpiresAt` and `holder.until` of the board whose holder has the lease. |
| `ticket.granted`, `ticket.expired`, `ticket.cancelled`, `ticket.ended`, `lease.ended`, `lease.power`, `lease.power_restored`, `board.interface_changed`, `board.flash_health` | `refetch`: they change what the list shows (holder, queue length, power, interfaces, health) in ways the event does not carry. |
| `lease.operation.started`, `lease.operation.finished`, `server.clock_unsynchronized` | `ignored`. |

Without a cached board list a patch is `ignored`. While a request for the board list is under way a patch is a `refetch` too (after it is applied, when there is a list): that request's answer may have been computed before the event and would overwrite the patch, and on a first load there was no list to patch. The refetch's `invalidateQueries` cancels the request and sends a new one.

No event says that a ticket joined the queue: the lease engine's `#createTicket` emits none, so a board's `queueLength` changes on the page only with the next refetch (a ticket granted, expired, cancelled or ended, a lease that ended, a reconnection, or a reload). An event for a new ticket would have to be added to the server's events ([the API technical document](api-technical.md)) first; `applyEvent` would then answer it with `refetch`. Each `refetch` starts a timer of `REFRESH_DELAY_MS` (250 ms) unless one runs, after which the farm queries are invalidated once, so a burst of events costs one request.

### Query and mutation states

Every view shows a query through `QueryState({ query, isEmpty?, empty?, skeleton?, children })`:

- pending (no data yet): `skeleton`, or `SkeletonRows` (three `Skeleton` bars, `role="status"`, `aria-busy`);
- failed with no data: `InlineError` with the error's message and hint and a **Retry** button that calls `query.refetch()`;
- data that `isEmpty` says holds nothing: `empty` in a dashed box;
- data: `children(data)`; after a failed refetch, the `InlineError` above it.

A failed mutation is a toast: the `MutationCache`'s `onError` calls `showToast({ kind: "error", title: message, description: hint })`, unless the mutation's `meta.toast` is `false`. `showToast` keeps at most the five newest toasts and closes each after `TOAST_MS` (8 s); `Toaster` renders them bottom right (`role="alert"` for errors).

### The Content-Security-Policy

The server's CSP is `default-src 'self'` ([the server technical document](server-technical.md#the-http-app)), with no exception for the web UI:

- `vite.config.ts` sets `assetsInlineLimit: 0` and turns the module-preload polyfill off, so the build is one module script and one stylesheet under `/assets/`, and `index.html` holds no inline script;
- zod would compile object parsers with `new Function` and probe for it with a caught `Function("")`, which a CSP reports as a violation; `src/zod-config.ts` sets `jitless` before `@boardyard/shared` builds its schemas, which is why `main.tsx` imports it first;
- the toasts are `src/components/toaster.tsx`, because toast libraries such as sonner inject a `<style>` element at runtime;
- React and Radix set inline styles as properties from JavaScript (the popover's position), which the CSP does not govern.

`WS /api/v1/events` on the page's own host is `'self'` for `connect-src`.

## Interfaces

| Script (`pnpm --filter @boardyard/web …`) | What it does |
|---|---|
| `build` | `vite build`: the app to `packages/web/dist/` (`index.html`, `favicon.svg`, `assets/index-<hash>.js` and `.css`), emptied first. |
| `dev` | `vite`: the app with hot reload on `http://localhost:5173`. |
| `typecheck` | `tsc -p tsconfig.json`. |

The router's types are registered with `declare module "@tanstack/react-router" { interface Register { router: … } }`, so `Link`, `navigate` and `useSearch` check paths and search parameters.

## Configuration

| Setting | Where | Default | Meaning |
|---|---|---|---|
| `BOARDYARD_DEV_SERVER` | environment of `vite` (`pnpm … dev`) | `http://localhost:8080` | The server `vite`'s development server passes `/api` (with WebSockets, `ws: true`) and `/healthz` to. The proxy keeps the `Host` header (`localhost:5173`), which the server allows (`localhost`), and the browser's `Origin` names the same host, so the server's Host and Origin checks pass. |
| `STALE_AFTER_MS` | `src/api/live.ts` | 10 000 | Time without a socket before `reconnecting` turns `stale`. |
| `RETRY_DELAYS_MS` | `src/api/live.ts` | 500, 1000, 2000, 5000, 10 000 | Waits before each reconnection; the last repeats. |
| `REFRESH_DELAY_MS` | `src/api/live.ts` | 250 | How long events that need a refetch are gathered. |
| `TOAST_MS` | `src/components/toaster.tsx` | 8000 | How long a toast stays. |

The production build has no settings: it reaches the server that served it.

## Failure modes

| Where | Message | Cause |
|---|---|---|
| Any query or mutation | `The boardyard server did not answer.`, hint `Check that the server is running and this computer can reach it, then try again.` | `fetch` failed: the server is down or unreachable. |
| Any query or mutation | `The server answered <status> without an error description: <first 200 characters of the body>.` | A non-2xx answer outside the error format, such as a proxy's error page. |
| Any query or mutation | `The answer to <METHOD> <path> does not have the expected form: <first issue>.`, hint `The web UI and the server may be of different versions; reload the page.` | The answer does not match the shared schema. |
| Any query or mutation | The server's `message` and `hint` | An answer in the error format. |
| Account creation | `The two passwords differ.` | The confirmation differs; nothing is sent. |
| Sign-in | `Invalid email or password`, or `Too many sign-in attempts from <address>; try again in <n> s.` | The server's answers ([the auth user document](auth-user.md#signing-in)). |
| Any page | `Page not found`, `This page does not exist in boardyard.` | A path no route matches. |
| Any page | The error of the session or first-run read, with **Retry** (`RouteError`) | A route's `beforeLoad` failed: the server did not answer, or answered `5xx`. |
| `main.tsx` | `index.html has no #root element` (thrown) | A broken `index.html`. |

## Tests

| Test file | What it covers |
|---|---|
| `packages/web/test/live.test.ts` | On a fake socket and fake timers, with a query observer on the board list: a `board.status` event changes the cached list with no refetch; a status to `leased` shows at once and refetches once for the holder, and so does one from `leased`; an event that arrives while the list is being fetched, whose answer predates it, refetches once and the list ends with the event's status; the socket's first `open` refetches once; a dropped socket goes `reconnecting`, reconnects after the first delay, and refetches the lists exactly once, picking up a board removed while no socket listened, and no more after; failing reconnections turn `stale` after 10 s with `downSince` kept and the attempts spaced by the delays, and an `open` makes it `live`; a `4401` close calls `onAuthEnded`, turns `stale` and never reconnects; a burst of events that need a refetch, an unknown event type among them, refetches once; `stop` closes with `1000` and stops reconnecting. `applyEvent` adds, replaces and removes boards, moves a holder's deadlines, asks for a refetch for a board the list lacks and for `lease.ended`, ignores operations, and leaves an uncached list alone. `eventsUrl` uses `ws://` or `wss://` on the page's host. |
| `packages/web/test/router.test.ts` | Under jsdom, `createWebApp` on a memory history with a stubbed `fetch`: without a session, `/`, `/login`, `/setup` and an unknown path go to `/setup` while first run is needed; once the owner exists they go to `/login`, keeping a deep path and its search in `redirect`; a signed-in owner stays on `/`, and `/login` and `/setup` send them to `/`. Rendered with React into jsdom: while `fetch` fails, the page shows `The boardyard server did not answer.` with its hint and **Retry**, and once the server answers, Retry loads the sign-in screen. `safeRedirect` keeps app paths with their search and hash, and refuses absolute URLs, `//host`, `/\host`, `/` with a tab or newline before `/host`, relative paths and non-strings. |

`packages/server/test/web.test.ts` covers how the server serves the build ([the server technical document](server-technical.md#tests)), and the container smoke test that the image serves it ([the testing guide](../guides/testing.md#container)).

Not covered by automated tests: rendering the other components (the setup and login forms, the layout, the badge and banner, `QueryState`, the toasts); they were checked in Chrome against a development server: first run, the password mismatch, sign-out and sign-in with a wrong password, the redirect back to a deep path, a simulated board added through the API appearing without a reload, the badge going `Reconnecting`, then `Stale` with its banner when the server stopped and `Live` when it came back, and a sign-out in one tab sending another tab to the sign-in screen, with no CSP violation in the console.

## See also

- [Web UI user document](web-ui-user.md)
- [Web UI decisions](../decisions/web.md)
- [The API technical document](api-technical.md): the events and the board list.
- [The auth technical document](auth-technical.md): sessions, the Origin check, `4401`.
- [The development guide](../guides/development.md): the package and its commands.
