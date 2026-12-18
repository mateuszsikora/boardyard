# Web UI: technical

How `packages/web` (`@boardyard/web`) is built and how it works: the React single-page app the server serves at `/` (plan U24, U25, plan R26, R31, R20, R14), its routes, the account screens and the views of the spec's UI table, the HTTP client, the live layer that keeps the TanStack Query cache current over `WS /api/v1/events`, the serial preview over `WS /api/v1/boards/:id/preview`, the shared pattern for query and mutation states, and how it stays inside the server's Content-Security-Policy. What the owner sees is in [the web UI user document](web-ui-user.md); how the server serves the build is in [the server technical document](server-technical.md#the-web-ui). Why it is built this way: [the web UI decisions](../decisions/web.md).

## Data flow

| Module | What it holds |
|---|---|
| `index.html` | The page: `#root`, the icon, the classic script `/theme.js` (see [The theme](#the-theme)), and the module script `/src/main.tsx`, which `vite build` replaces with the hashed bundle under `/assets/`. |
| `src/main.tsx` | The entry point: imports `src/zod-config.ts` first, calls `startTheme()`, then renders `createWebApp()`'s router inside `QueryClientProvider` and `StrictMode`, and imports `src/index.css`. |
| `src/zod-config.ts` | `z.config({ jitless: true })`, evaluated before any module that builds a zod schema. |
| `src/app.ts` | `createWebApp({ history?, connect?, connectPreview? })`: the `QueryClient` with the app-wide error rules, the `LiveEvents`, and the router; `AppOptions`. Also the type registration of TanStack Query (`defaultError: BoardyardError`, `mutationMeta: { toast?: boolean }`). |
| `src/router.tsx` | The routes, `createAppRouter(context, history?)`, `routeTree`, and `RouterContext` (`{ queryClient, live, connectPreview? }`). |
| `src/api/client.ts` | `request(method, path, schema, options)`, `api` (every call the app makes), `LOG_PAGE_BYTES`, `isUnauthorized`, `SessionSchema`, and the types `Session` and `CallOptions`. |
| `src/api/queries.ts` | `FARM_KEY`, `queryKeys`, `SESSION_LIST_LIMIT`, `NOTIFICATION_PAGE` (50), and the query options `sessionQuery`, `firstRunQuery`, `boardsQuery`, `boardQuery(id)`, `slotsQuery`, `leasesQuery`, `ticketsQuery`, `tokensQuery`, `settingsQuery`, `logUsageQuery`, `hostSettingsQuery` and `notificationsQuery(limit)`. |
| `src/api/preview.ts` | `PreviewConnection`, `previewUrl`, `PREVIEW_RETRY_MS`, `PREVIEW_GIVE_UP`, and the types `PreviewConnectionState`, `PreviewSnapshot` and `PreviewOptions`. |
| `src/api/live.ts` | `LiveEvents`, `applyEvent`, `changesNotifications`, `eventsUrl`, the constants `AUTH_ENDED_CODE`, `STALE_AFTER_MS`, `RETRY_DELAYS_MS` and `REFRESH_DELAY_MS`, and the types `LiveState`, `LiveSnapshot`, `LiveSocket`, `LiveOptions` and `Applied`. |
| `src/routes/setup.tsx` | `SetupPage`, the account creation screen, its restore from a backup (`RestorePage`), and `PASSWORDS_DIFFER`. |
| `src/routes/login.tsx` | `LoginPage`, the sign-in screen. |
| `src/routes/boards.tsx` | `BoardsPage`, the Boards view; `slotContent`, `hubsOf`, `isPresent`, `BoardSummary` and the type `SlotContent`. |
| `src/routes/board.tsx` | `BoardPage`, the Board view, and `previewPlaceholder`. |
| `src/routes/queue.tsx` | `QueuePage`, `describeSelector`, `describeTicket`. |
| `src/routes/sessions.tsx` | `SessionsPage`, `sessionOrder`, and the **End** button of a long lease. |
| `src/routes/tokens.tsx` | `TokensPage`, `expiryFrom`. |
| `src/routes/settings.tsx` | `SettingsPage`, `LEASE_FIELDS`, `LONG_LEASE_FIELDS`, `checkSetting`, `checkThreshold`, `describeVersionCheck`. |
| `src/routes/backup.tsx` | The backup's export and import (plan U31): `BackupSection` (the Backup section of Settings), `BackupImport`, `BackupChanges`, `readBackupFile`, `backupFileName`, `NOT_JSON`, the type `ImportMode` ([the backup technical document](backup-technical.md#the-web-ui)). |
| `src/components/theme-toggle.tsx` | `ThemeToggle`, the theme switch. |
| `src/components/layout.tsx` | `Layout`: the header (with `ThemeToggle` between the connection badge and the notifications), the stale banner and the page. Below `md` (768 px) the navigation, `ThemeToggle` and **Sign out** are hidden (`hidden md:flex`, `md:inline-flex`) and a menu button (`aria-controls="layout-menu"`, `aria-expanded`, `Open menu` or `Close menu`) toggles `#layout-menu` under the header, with the same links, the email, `ThemeToggle` and **Sign out**; it closes on every change of `location.pathname` (`useRouterState`), so on its own links, the logo, a notification, a link in the page and Back; on Escape, which returns the focus to the menu button, unless the Escape comes from inside an open popover (`[data-radix-popper-content-wrapper]`, the notifications) or an open dialog (`dialog[open]`, a confirmation), which handles it; and when `(min-width: 48rem)` starts to match, so a window widened past `md` and narrowed again does not find it open. The email shows from `xl`, the words of **Sign out** from `lg` (the button keeps `aria-label="Sign out"`). The links mark the current page through `activeProps`, and the inactive ones are muted through `inactiveProps`, so the two colours never meet in one class list; it starts the live layer when it mounts and stops it when it unmounts. |
| `src/components/connection-status.tsx` | `useLiveSnapshot`, `ConnectionBadge`, `StaleBanner`. |
| `src/components/notifications.tsx` | `Notifications`, the notification icon with the unread count and the list of notifications, 24 rem wide or the screen less 2 rem, whichever is narrower. |
| `src/components/query-state.tsx` | `QueryState`, `InlineError`, `SkeletonRows`, `describeError`. |
| `src/components/route-error.tsx` | `RouteError`, the router's `defaultErrorComponent`. |
| `src/components/toaster.tsx` | `showToast`, `dismissToast`, `currentToasts`, `Toaster`, `TOAST_MS`, and the `Toast` type. |
| `src/components/auth-card.tsx` | `AuthCard`, the frame of the account screens; `wide` widens it for the restore's preview table. |
| `src/components/board-status.tsx` | `BoardStatusBadge`, `ATTENTION_STATUSES`, `statusTone`, `CARD_TONE`, and the type `StatusTone`. |
| `src/components/board-actions.tsx` | The owner's board actions: `ForceReleaseButton`, `PoolButton`, `CleanupAction`, `RecoverAction`, `FlashTestAction`, `IdentifyToggle`, `isExcluded`, `cannotBlink`, `IDENTIFY_SECONDS`. `IdentifyToggle`, `PoolButton` and `ForceReleaseButton` take a `size`: `sm` by default, as on the Board view, and `compact` on the cards of the Boards view, so a leased board's **Exclude from pool** and **Force release** fit one row in the narrowest card of every grid layout (checked in Chrome at 640, 1024 and 1280 px). |
| `src/components/unplug-check.tsx` | `UnplugCheck` and the type `UnplugState`. |
| `src/components/serial-preview.tsx` | `SerialPreview`, `atBottom`, `formatLineTime`, `describePreview`, `ROW_HEIGHT`, and the type `SerialPreviewProps`. |
| `src/components/confirm.tsx` | `ConfirmAction`, the confirmation of destructive actions. |
| `src/components/download-log.tsx` | `DownloadLogButton`. |
| `src/components/ui/` | The shadcn/ui components, copied in and adapted: `button.tsx` (`Button`, `buttonVariants`, with a size `compact` of our own: the size of `sm` below the `sm` breakpoint, where the grid has one column and a card the whole width, and 28 px high with 12 px text from it), `input.tsx`, `label.tsx`, `card.tsx`, `skeleton.tsx`, `badge.tsx`, `popover.tsx`; and `dialog.tsx` (`Dialog`, `DialogFooter`), our own, on the browser's `<dialog>`. |
| `src/lib/utils.ts` | `cn`, which joins class names with `clsx` and resolves Tailwind conflicts with `tailwind-merge`. |
| `src/lib/redirect.ts` | `safeRedirect`. |
| `src/lib/theme.ts` | `startTheme`, `useThemeChoice`, `setThemeChoice`, `readThemeChoice`, `resolveTheme`, `THEME_KEY`, and the type `ThemeChoice`. |
| `src/lib/log-buffer.ts` | `LogBuffer`, `applySgr`, `color256`, `ANSI_COLORS`, `MAX_PREVIEW_LINES`, `MAX_LINE_LENGTH`, and the types `LogLine`, `Span` and `SpanStyle`. |
| `src/lib/log-download.ts` | `downloadLog`, `readWholeLog`, `formatLogEntry`, `logFileName`, `MAX_LOG_PAGES`, `LOG_CUT_LINE`. |
| `src/lib/format.ts` | `useNow`, `formatDuration`, `formatRemaining`, `formatAge`, `formatTime`, `formatBytes`, `formatOwner`, `formatPowerVerdict`, `hardDeadline`. |
| `src/index.css` | Tailwind 4 (`@import "tailwindcss"`) and the shadcn/ui theme: CSS variables for the light theme on `:root` (with `color-scheme: light`) and the dark one on `.dark` (with `color-scheme: dark`), the `dark:` variant matching `.dark` and what it contains, mapped to Tailwind colours with `@theme inline` (`background`, `foreground`, `card`, `popover`, `primary`, `secondary`, `muted`, `accent`, `destructive`, `success`, `warning`, `info`, `border`, `input`, `ring`); and `animate-card-pulse` (keyframes `card-pulse`, 2.4 s), an outline in the colour of the custom property `--pulse` that grows to 4 px and fades, which a busy board card uses; an outline rather than a `box-shadow`, so the card keeps its `shadow-sm` while it pulses; and the class `stacked-table` ([narrow screens](#narrow-screens)). |
| `public/favicon.svg` | The icon, copied to the build as it is. |
| `public/theme.js` | The script that sets the theme before the page paints ([The theme](#the-theme)), copied to the build as it is. |

### Start

`createWebApp` builds one `QueryClient`, one `LiveEvents` on it, and the router with `{ queryClient, live, connectPreview }` as its context (`connectPreview` opens the serial preview's socket; a test passes a fake, the browser's `WebSocket` is used otherwise); `main.tsx` renders it into `#root`. The router uses the browser's history unless a test passes one, and preloads a route on hover (`defaultPreload: "intent"`).

### Routes and the account screens

| Route | Path | `beforeLoad` | Component |
|---|---|---|---|
| root | | | `<Outlet />` and `<Toaster />`; `notFoundComponent` "Page not found" |
| `setupRoute` | `/setup` | `fetchQuery(firstRunQuery)`; not needed: redirect to `/login` | `SetupPage` |
| `loginRoute` | `/login` (search `redirect`) | `fetchQuery(sessionQuery)`; a session: redirect to `safeRedirect(redirect)`. Else `fetchQuery(firstRunQuery)`; needed: redirect to `/setup` | `LoginPage` |
| `appRoute` | pathless, id `_app` | `fetchQuery(sessionQuery)`; no session: redirect to `/setup` when first run is needed, else to `/login` with `redirect` set to the visited `href` (left out for `/`). Returns `{ session }` into the context | `Layout` around `<Outlet />` |
| `boardsRoute` | `/` under `_app` | | `BoardsPage` |
| `boardRoute` | `/boards/$boardId` under `_app` | | `BoardPage` with the route's `connectPreview`, keyed by the board ID |
| `queueRoute` | `/queue` under `_app` | | `QueuePage` |
| `sessionsRoute` | `/sessions` under `_app` | | `SessionsPage` |
| `tokensRoute` | `/tokens` under `_app` | | `TokensPage` |
| `authorizeRoute` | `/authorize` under `_app` | | `AuthorizePage`; not in the menu, `by login` names it |
| `settingsRoute` | `/settings` under `_app` | | `SettingsPage` |
| `notFoundRoute` | `$` under `_app` | | "Page not found", inside the layout, so an unknown path needs a session too |

`safeRedirect(target)` resolves a string starting with `/` against a placeholder origin, as the browser would resolve it, and returns its path, search and hash when it stays on that origin; anything else is `/`. So the sign-in screen never sends the browser to another site, whether the target is `//host`, `/\host`, or `/` with a tab or newline before `/host`, which URL parsing strips.

A `beforeLoad` that throws (the session or first-run read fails because the server did not answer or answered `5xx`) renders `RouteError`, the router's `defaultErrorComponent`: the error as `InlineError`, with a **Retry** button that calls the router's `reset` and `router.invalidate()`, so every check runs again.

`SetupPage`'s **Restore from a backup** switches it to `RestorePage`, the `first-run` `BackupImport` ([the backup technical document](backup-technical.md#the-web-ui)), which after the restore sets the first-run query to `{ needed: false }` and navigates to `/login`, where the owner signs in with the restored account. `SetupPage` reads the form with `FormData`, refuses a confirmation that differs (`PASSWORDS_DIFFER`) before any request, and calls `api.completeFirstRun({ email, password, name? })` (`name` only when not blank). On success it sets the first-run query to `{ needed: false }`, invalidates the session query and navigates to `/`. `LoginPage` calls `api.signIn({ email, password })`, invalidates the session query and navigates to `safeRedirect(redirect)`. Both mutations carry `meta: { toast: false }` and show their error in the form, through `AuthCard`'s `InlineError`. `Layout`'s **Sign out** calls `api.signOut()`, then stops the live layer, clears the query cache and navigates to `/login`.

The session ends under an open page when a query fails with `unauthorized`, when a mutation without `meta.toast: false` does, or when the server closes the event socket with `4401` (its `AUTH_ENDED_CLOSE`: the session was signed out elsewhere, reset, or expired). `createWebApp`'s `signedOut` then sets the session query to `null` and calls `router.invalidate()`, so `appRoute`'s `beforeLoad` runs again and redirects to `/login`.

### The HTTP client

`request(method, path, schema, { body?, signal? })` calls `fetch` with `credentials: "same-origin"`, `accept: application/json`, and a JSON body with its content type when there is one. The browser adds the `Origin` header to every mutation itself, which the server's CSRF check needs ([the auth technical document](auth-technical.md#data-flow)). It returns the answer parsed with `schema`, and throws a `BoardyardError`:

- for a non-2xx answer in the shared error format: `BoardyardError.fromBody(body, status)`;
- for a non-2xx answer outside it: `internal_error` with the status;
- for a request that never got an answer: `server_unreachable`;
- for an answer `schema` refuses: `internal_error`.

An aborted request rethrows the abort. `api` holds every call of the app:

| Call | Request | Returns |
|---|---|---|
| `api.session()` | `GET /api/v1/auth/get-session` | `Session` (`user` `{ id, email, name }`, `session` `{ expiresAt }`), or `null` for `unauthorized`: without a session the scope check answers `401` before Better Auth does |
| `api.firstRun()` | `GET /api/v1/first-run` | `FirstRunStatus` |
| `api.completeFirstRun(body)` | `POST /api/v1/first-run` | the `Account`; the answer's cookie signs the browser in |
| `api.signIn(body)` | `POST /api/v1/auth/sign-in/email` | the `Account` |
| `api.signOut()` | `POST /api/v1/auth/sign-out` with `{}` | nothing |
| `api.boards()` | `GET /api/v1/boards` | `BoardList` |
| `api.board(id)` | `GET /api/v1/boards/:id` | `BoardDetail` |
| `api.slots()` | `GET /api/v1/slots` | `SlotList` |
| `api.verifySlotPower(slotId)` | `POST /api/v1/slots/:id/power/verify` | `Slot` |
| `api.leases(limit)` | `GET /api/v1/leases?owner=all&limit=<limit>` | `LeaseList`: every owner's newest leases, oldest first |
| `api.forceRelease(leaseId)` | `POST /api/v1/leases/:id/force-release` | `LeaseSummary` |
| `api.sessionLog(leaseId, boardId, since?)` | `GET /api/v1/leases/:id/session-log?board=<id>&format=lines&limit=1048576[&since=<cursor>]` | `LogRead` |
| `api.tickets()` | `GET /api/v1/tickets` | `TicketList` |
| `api.removeTicket(ticketId)` | `POST /api/v1/tickets/:id/remove` | `Ticket` |
| `api.tokens()`, `api.createToken(body)`, `api.revokeToken(tokenId)` | `GET`, `POST /api/v1/tokens`, `DELETE /api/v1/tokens/:id` | `TokenList`, `TokenCreated`, `TokenRevoked` |
| `api.lookupDeviceAuth(userCode)`, `api.approveDeviceAuth(body)`, `api.denyDeviceAuth(userCode)` | `POST /api/v1/device-auth/lookup`, `/approve`, `/deny` | `DeviceAuthRequest` |
| `api.settings()`, `api.updateSettings(body)` | `GET`, `PATCH /api/v1/settings` | `LeaseSettings` |
| `api.logUsage()`, `api.updateLogLimits(body)` | `GET`, `PATCH /api/v1/settings/logs` | `LogUsage`, `LogLimits` |
| `api.hostSettings()`, `api.updateHostSettings(body)` | `GET`, `PATCH /api/v1/settings/host` | `HostStatus` |
| `api.notifications(limit)` | `GET /api/v1/notifications?limit=<limit>` | `NotificationList` |
| `api.readNotification(id)`, `api.readAllNotifications()` | `POST /api/v1/notifications/:id/read`, `POST /api/v1/notifications/read-all` | `Notification`, `NotificationsRead` |
| `api.exportBackup()` | `GET /api/v1/backup` | `BackupFile`: the file as the server sent it, a loose object of which only `format` and `exportedAt` are checked, so the saved file is the server's |
| `api.previewBackupImport(file)`, `api.importBackup(file)` | `POST /api/v1/backup/preview`, `POST /api/v1/backup/import` | `BackupPreview` |
| `api.previewFirstRunRestore(file)`, `api.restoreFirstRun(file)` | `POST /api/v1/first-run/restore/preview`, `POST /api/v1/first-run/restore` | `BackupPreview`, `FirstRunRestoreResult` |
| `api.boardAction(id, action)` | `POST /api/v1/boards/:id/<retry, rebaseline, enable or disable>` without a body | `Board` |
| `api.cleanBoard(id, mode?)` | `POST /api/v1/boards/:id/clean` with `{}` or `{ mode }` | `Board`, `cleaning` |
| `api.flashTest(id)` | `POST /api/v1/boards/:id/flash-test` | `FlashTestResult`, once the test has ended |
| `api.identify(id, body)` | `POST /api/v1/boards/:id/identify` with `{ on: true, seconds: 60 }` or `{ on: false }` | `IdentifyResult` |

### Queries

| Query | Key | `staleTime` |
|---|---|---|
| `sessionQuery` | `["session"]` | 60 s: a route reads the server again when its copy is older |
| `firstRunQuery` | `["first-run"]` | 0 |
| `boardsQuery` | `["farm", "boards"]` | infinite: the live layer keeps it current |
| `boardQuery(id)` | `["farm", "board", id]` | infinite |
| `boardSettingsQuery(id)` | `["farm", "board-settings", id]` | infinite: a `board.settings` event refetches it |
| `slotsQuery` | `["farm", "slots"]` | infinite |
| `leasesQuery` | `["farm", "leases"]` | infinite; `SESSION_LIST_LIMIT` (200) leases |
| `ticketsQuery` | `["farm", "tickets"]` | infinite |
| `tokensQuery` | `["farm", "tokens"]` | 0: a token's last use changes with every agent request, which no event announces |
| `settingsQuery` | `["farm", "settings"]` | 0 |
| `logUsageQuery` | `["farm", "log-usage"]` | 0: the logs grow with what boards print |
| `hostSettingsQuery` | `["farm", "host-settings"]` | 0: the disk and the temperature change without an event |
| `notificationsQuery(limit)` | `["farm", "notifications", limit]` | infinite: the live layer refetches every page size under `["farm", "notifications"]` (`queryKeys.notifications`); `placeholderData: keepPreviousData`, so **Show more** keeps the shorter list on screen while the longer one loads |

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

| Event | Effect on the cached board list (and on a cached board detail, `["farm", "board", id]`) |
|---|---|
| `board.status` | Sets `status` and `unavailableReason` of the board, in the list and its detail. A status to or from `leased` is also a `refetch` when the list or the board's detail is cached: a lease granted at once, without a ticket, sends `board.status` alone, and the holder and its deadlines are not in it, and a Board view opened by its URL or reloaded caches only the detail. A board the list does not hold: `refetch`. |
| `board.added` | Replaces the board with the event's, or appends it; a cached detail takes the event's board and keeps its `recentLeases`. |
| `board.removed` | Keeps the board, as `GET /api/v1/boards` does, with every interface `present: false` and `tty: null` and `power: null`, in the list and its detail, and asks for a `refetch` for its status and its slot (`ignored` without a cached list). The unplug check reads the patched detail, so it sees the board go at once. |
| `lease.renewed` | Sets `holder.idleExpiresAt` and `holder.until` of the board whose holder has the lease, in the list and in every cached detail. |
| `ticket.queued`, `ticket.granted`, `ticket.expired`, `ticket.cancelled`, `ticket.ended`, `lease.ended`, `lease.power`, `lease.power_restored`, `board.interface_changed`, `board.flash_health`, `slot.power` | `refetch`: they change what the views show (holder, queue, queue length, leases, power, a slot's power verdict, interfaces, health) in ways the event does not carry. |
| `lease.operation.started`, `lease.operation.finished`, `server.clock_unsynchronized`, `server.host_health`, `server.new_version`, `notification.read` | `ignored`. |

Without a cached board list a patch is `ignored`. While a request for the board list is under way a patch is a `refetch` too (after it is applied, when there is a list): that request's answer may have been computed before the event and would overwrite the patch, and on a first load there was no list to patch. The refetch's `invalidateQueries` cancels the request and sends a new one.

A ticket that joins the queue sends `ticket.queued` ([the API technical document](api-technical.md)), so the Queue view and a board's `queueLength` change at once. Each `refetch` starts a timer of `REFRESH_DELAY_MS` (250 ms) unless one runs, after which the farm queries are invalidated once, so a burst of events costs one request.

Notifications: `changesNotifications(event)` is true for the events that may change the notification list: those the server may store as a notification or count on one (a `board.status` to `error`, `tainted` or `unreachable`, `board.flash_health`, `lease.ended`, and the `server.*` events), and `notification.read`, which another tab or browser of the owner caused. Such an event that `applyEvent` did not answer with `refetch` starts the same timer for the notification list alone (`queryKeys.notifications`); when a `refetch` joins it before it fires, the farm queries, which include the list, are invalidated instead.

### The views

The views of the spec's UI table, each a route under `_app` (plan U25). Their data are the queries above; what changes them is the live layer; their actions are mutations whose `onSuccess` invalidates `FARM_KEY`, so the views read the farm again even where no event follows.

- **Boards** (`BoardsPage`): `boardsQuery` and `slotsQuery`. `hubsOf` groups the slots by hub path, ports in order; `slotContent(slot, boards)` gives each card its board: the board whose `slot` is the card's and that has an interface `present`, else a board with a present interface in that slot (`interface`: a second socket of a board shown elsewhere), else `empty` with the board whose `slot` names it last (an `offline` board keeps its last slot). The slot list comes from `GET /api/v1/slots`, but which board sits where comes from the live board list, so a board plugged in or out moves without waiting for the slots to be read again. Boards with `slot: null` (simulated) and boards in a slot the list lacks get sections of their own. `BoardSummary` is a card's board part below its header, which carries the `BoardStatusBadge` on the right: a flex column that fills the rest of its card (the card is a flex column too, and the grid stretches the cards of a row to one height), with the holder, queue, power (`power`, the slot's `power`, as the row `data-field="power"` with `formatPowerVerdict(verdict)`, so `none` reads `not available` and `per-port` `per port`; none for a simulated board) and actions in a block pushed to the bottom (`mt-auto`), so they line up across a row; `name={false}` leaves out the ID and chip, which a simulated board's card has in its header as `BoardName` with `header` (ID over chip, as a slot's card has port over slot ID; side by side otherwise). A card without a board (empty, or a second interface) has the power row at its bottom. `statusTone(status)` sorts a status into `attention`, `passing`, `leased`, `free` or `idle`, the badge's colour; a card with a board carries it as `data-tone` and takes `CARD_TONE[tone]`, which sets both its border and its background, so no tone has to override `bg-card`: `attention` a red border on the card's colour mixed with 6% `--destructive`, `passing` an amber border, `leased` a blue one (`info`), `free` a green one, those three on `bg-card`, and `idle` a grey border on the card's colour mixed with 60% `--muted`. Mixing into `--card` keeps the tint visible in the dark theme, where the card is lighter than the page. `passing` and `leased` also set `--pulse` to their colour and `motion-safe:animate-card-pulse`. The time counted down by `useNow(1000)` is `hardDeadline(holder)`, `hardExpiresAt` or else `until`, which activity cannot move. The idle deadline is not counted down: the lease engine moves it on every activity (`#touch`) without an event, and only an explicit renew sends `lease.renewed`, so a countdown of it would reach `expiring` on a lease in use; the Board view shows it as a time, as last read. The Sessions view counts down the same deadline.
- **Board** (`BoardPage`): `boardQuery(id)` and `slotsQuery`, and `boardSettingsQuery(id)` for its Settings section. Its sections read the `BoardDetail`; the serial preview is mounted only when `previewPlaceholder(board)` is null, that is unless the board is `offline`, has no interface present, or is `unreachable`, so a board unplugged while its page is open closes its preview socket.
- **Queue** (`QueuePage`): `ticketsQuery`, grouped by `describeTicket` (the selectors in words, `describeSelector` each: `board <id>`, or family, chip, `#tag`s and `via <interface>`, fields this version does not know as `key=value`, `any board` for `{}`).
- **Sessions** (`SessionsPage`): `leasesQuery` in `sessionOrder` (active, then ended, each newest first); each board of a lease has a `DownloadLogButton`. A row carries `data-mode`; a long lease's row is tinted amber with a `long` badge, shows its `until` (`hardDeadline`) with the time left, and while active has **End**, a `ConfirmAction` that calls `api.forceRelease` and then invalidates `FARM_KEY`.
- **Tokens** (`TokensPage`): `tokensQuery`. The new token dialog checks the name with the shared `TokenNameSchema` and the expiry with `expiryFrom` (a `datetime-local` value read as local time, in the future, sent as UTC) before `api.createToken`; its mutation has `meta: { toast: false }` and shows its error in the dialog. On success the dialog switches to the reveal, `dismissible={false}` until the acknowledgement checkbox is ticked, so neither Escape nor a close button can lose the token; **Close** is disabled until then. Revoke's confirmation counts `token.activeLeases`.
- **Authorize** (`AuthorizePage`, `routes/authorize.tsx`): the owner's side of a sign-in of a client through the browser ([the authentication technical document](auth-technical.md#sign-in-through-the-browser)). Three steps in local state, no query: `CodeForm` sends the typed code as it is to `api.lookupDeviceAuth` (the server ignores case and dashes); a `DeviceAuthRequest` whose `state` is not `pending` shows `CLOSED[state]` with **Enter another code**; a pending one goes to `Decide`. `Decide` shows the address, `forwardedIgnored`'s note, the start time and `formatRemaining(expiresAt, useNow())` as checked by the server (`data-testid="device-auth-checked"`), and the client's host name, platform and version apart, as what it reports (`device-auth-reported`). Without `replaces` it has a name field filled with `suggestedName` and checked with `TokenNameSchema`; with `replaces` it has none and sends no name, so a token whose name predates the rules can be replaced too, and shows the token's last use (`device-auth-last-use`), red (`text-destructive`) when `lastIp` is not the request's `ip`. The expiry is `expiryFrom`, shared with the Tokens view; for a replacing sign-in the checkbox starts ticked when the replaced token has an expiry, the field holds it (`localInputValue`, local time), and an unticked box sends `expiresAt: null`, so the expiry is dropped as the form shows; a new token sends none. While the box is ticked, the field still holds the inherited date, and that date is less than `EXPIRY_SOON_MS` (7 days) away, `device-auth-expiry-soon` says so with `formatDuration`; picking another date removes it. **Authorize** calls `api.approveDeviceAuth`, **Deny** `api.denyDeviceAuth`; both carry `meta: { toast: false }` and show their error inline, and both are disabled once `expiresAt` has passed. The decided request replaces the form with a status line.
- **Settings** (`SettingsPage`): `settingsQuery`, `slotsQuery`, `logUsageQuery` and `hostSettingsQuery`, and `BackupSection` (`routes/backup.tsx`), whose import invalidates `FARM_KEY`. The **Host health** form checks each threshold with `checkThreshold(key, text)`, a whole number within `HOST_THRESHOLD_BOUNDS` of `@boardyard/shared`, the bounds of the server's `HostSettingsUpdateSchema`, shows the errors of both thresholds at once, and sends `api.updateHostSettings` with the fields that changed; its answer replaces the cached `hostSettingsQuery`. `describeVersionCheck(status)` says what the last version check found: nothing yet (`versionCheckedAt` null), no release (`latestVersion` null), or the newest release, each with the time of the check. `checkSetting(key, text, optional?)` accepts a whole number from 1 to `LEASE_SETTING_MAX[key]` of `@boardyard/shared`, the same bounds the server's `LeaseSettingsUpdateSchema` enforces, and for an `optional` field an empty value, which is null. One `SettingsForm` renders a list of fields: `LEASE_FIELDS` under **Lease defaults** and `LONG_LEASE_FIELDS` (`longLeaseMaxDuration`, and `longLeaseLimitPerChip`, optional) under **Long leases**; each sends only the values that changed. The log limits form shows `maxBytes` and `longLeaseMaxBytes` in whole MiB, at least 1, and sends only the limits that changed (nothing at all when none did), so saving the age does not round the sizes.

### Narrow screens

No view is wider than a 393 px phone (`document.documentElement.scrollWidth` equals the viewport's width at 393 and 440 px). The tables of the Queue, Sessions and Tokens views, `SlotPower` in Settings and `HistorySection` (recent leases) on the Board view carry the class `stacked-table`, and each of their cells a `data-label` with its column's header text, except the actions cell, whose header is `sr-only`. Below `md`, the rule in `src/index.css` (`@media (width < 48rem)`, outside any layer, so it wins over the cells' `px-4 py-2` and `text-right`) shows each row as a card ([the decision](../decisions/web.md#on-a-phone-a-tables-rows-become-cards-from-the-same-markup)): the table, `tbody` and rows are blocks, the `thead` is visually hidden (WebKit drops the table semantics of elements made blocks, so on iOS a screen reader reads each value after its column's name from the `::before`, not as a table cell under its header), and each labelled cell is a two-column grid (7 rem, then the rest) of its `data-label` (`::before`, muted) and its value, aligned to the start and broken anywhere (`overflow-wrap: anywhere`); the actions cell is a block of its own. A labelled cell holds one element or one text, since each further child would become a grid item of its own: the end reason of Sessions and the hub and port of Settings are wrapped in one `<span>`. From `md` the rule does not apply.

The scroll container around each table is `relative`. Without it, the `sr-only` header of the actions column, absolutely positioned, took the page as its containing block and sat where the table's last column ends, so the page grew wider than the screen (586 px for the Queue view on a 393 px phone) even though the table scrolled inside its container. The Board view's grid is `grid-cols-1` (one `minmax(0, 1fr)` column, `lg:grid-cols-2` from `lg`), and the selects of the board settings form are `min-w-0`: a select is as wide as its longest option, and **Reset only: faster, the board keeps the agent's firmware** made every section 437 px wide. The interfaces table in **Details** keeps its sideways scroll and is `max-lg:whitespace-nowrap`, so a slot such as `1-1.2.1:1` does not break at its hyphen; from `lg`, where the table shares a column, it wraps as before.

`Notifications`, in the layout's header, reads `notificationsQuery(limit)`, `limit` starting at `NOTIFICATION_PAGE` (50) and growing by as much with **Show more**, shown while `total` is above the number listed. The bell's counter is `unread` (`99+` above 99), and its `aria-label` `Notifications, <n> unread`. Each item has the icon of its level (`aria-label` `Error`, `Warning` or `Info`), its text, `×<count>` above 1, and `formatTime(lastAt)`. Clicking one sends `api.readNotification(id)` when it is unread, closes the popover, and navigates to `/boards/<boardId>`, else to `/sessions` for a `leaseId`, else opens its `url` in a new tab when it starts with `https://`. **Mark all read** is `api.readAllNotifications()`. Both mutations invalidate `queryKeys.notifications`; their failures get the app's toast.

`ConfirmAction` is every destructive action's button: it opens a `Dialog` with what will happen, runs `onConfirm` (a mutation's `mutateAsync`) only on its red button, closes when that resolves, and stays open when it fails (the toast says why). The actions that use it: force release, remove a ticket, revoke a token, a cleanup by hand, re-baseline, the flash test and release hold. Force release and hold has its own dialog, which also takes the note.

`components/board-settings.tsx` has the hold actions and the settings form of plan U26. `HoldActions` chooses by `board.holder`: none, `Hold for me` (`cannotHold(board)` greys it out for a status the server refuses, `HOLDABLE` being `free`, `unidentified`, `disabled`, `powered_off` and `offline`); a hold, `Release hold` (`ConfirmAction`, `api.releaseLease`); the owner's own ordinary lease, `Hold for me`; another owner's lease, `Force release and hold` and `Queue for this board` (`api.requestBoard`: `POST /leases` with `{ selector: { boardId } }`, a toast with the ticket's position, or the lease when the board was free meanwhile). The hold dialog takes an optional note and sends `api.holdBoard(id, { note?, forceRelease })`; on a board with a holder it reads `boardsQuery` while open, keeps its confirm button disabled until that has loaded, and names the other boards whose `holder.leaseId` is the same lease, which the hold ends too. `cannotHold` uses `HOLDABLE_STATUSES` of `@boardyard/shared`, the server's set. `SettingsForm` is keyed by the settings' `updatedAt`, so a change from another tab (a `board.settings` event refetches the query) resets it; it checks the tags with the shared `TagSchema` (`parseTags`: split on spaces and commas, repeats dropped) and a manual LED pin (one or two digits, sent as a number, so `08` is `gpio:8`) before sending, sends only the fields that changed through `api.updateBoardSettings` (nothing, with the toast `Nothing changed.`, when none did), and puts the answer into the query's cache. The eFuse protection checkbox is disabled while a lease other than a hold holds the board; the refusal while a cleanup is due (`needs_cleanup`, which `Board` does not carry) is the server's alone. The pin check against the chip is the server's alone: its refusal is a toast like every failed mutation. `splitLed` reads a setting into the select and the pin field.

`IdentifyToggle` sends `{ on: true, seconds: IDENTIFY_SECONDS }` (60), so it knows when the blink ends, and keeps each board's end in a small store of the page (`setBlinking`, read with `useSyncExternalStore`), so the state survives leaving and reopening the board's page. It shows the blink while the end is ahead and the board is `free`; an effect forgets it once either stops holding. `cannotBlink` greys the button out for a simulated board, a board of another family and a board that is not `free`; the server decides the rest (idle firmware, `led=none`).

`UnplugCheck` draws the ports of the board's hub from `slotsQuery` and holds `idle`, `watching` or `found`. While `watching`, an effect turns it `found` as soon as the board is `offline` or has no interface `present`, which the `board.removed` patch of the cached detail makes true the moment the event arrives; the board's port then gets `data-found` and the success colour.

### The serial preview

`SerialPreview({ boardId, connect?, buffer? })` holds a `LogBuffer` and a `PreviewConnection` for its board and renders the buffer's lines.

`PreviewConnection` opens `previewUrl(window.location, boardId)` (`ws://<host>/api/v1/boards/<id>/preview`, `wss://` over TLS) with `connect`, parses each text frame with `PreviewFrameSchema` of `@boardyard/shared` and drops what does not parse, pushes `data` frames into the buffer, and keeps the last `source` frame in its snapshot (`connection`, `source`, `reason`). It never sends. A close other than `4401` opens a new socket after the next of `PREVIEW_RETRY_MS` (0.5, 1, 2, then every 5 s) and shows `Reconnecting…`. It stops (`ended`) on `4401` (the session ended, which the live layer handles), and once `PREVIEW_GIVE_UP` (6) sockets in a row closed without opening, about 18 s: the server refuses a preview before the upgrade (`not_found` for a board it does not know, `board_unavailable` without a preview), which the browser reports only as a close with `1006`, so a refusal cannot be told from a server that is restarting. The line above the preview then says `The preview stopped: the server refused it or did not answer.` with **Retry**, which calls `retry()` and starts again. `stop()`, when the component unmounts, closes the socket with `1000`.

`LogBuffer.push(at, text)` cuts the text into `LogLine`s (`{ id, at, spans, text }`):

- `\n` ends a line, also an empty one; `\r\n` is a line ending too. A `\r` followed by anything else makes the text that follows replace the current line, with the time of that text: a progress bar redrawn with `\r` stays one line.
- `ESC [ <params> m` (SGR) changes the style of the text after it, across lines, as `applySgr` reads it: reset, bold, dim, italic, underline, the 8 and 16 colours of 30–37, 90–97, 40–47 and 100–107 in `ANSI_COLORS` (a dark terminal's palette), 256 colours (`38;5;n`, `color256`) and 24-bit colours (`38;2;r;g;b`). Every other CSI sequence, OSC sequences ended by BEL or `ESC \`, and two-character escapes are dropped; an escape cut by the end of a frame is completed by the next one. Control characters other than tab are dropped.
- A line without an ending is cut at `MAX_LINE_LENGTH` (4 000 characters); the buffer keeps the newest `MAX_PREVIEW_LINES` (10 000) lines. IDs only grow (`lastId`), and `clear()` empties the buffer.
- Listeners hear about changes at most once per 50 ms (`notifyMs`), with a new `lines` array each time: a copy that later pushes never change, so a view can compare it with the one it rendered before.

The rows are `h-5` (`ROW_HEIGHT`, 20 px) on one line each (`whitespace-pre`, scrolling sideways), the RPi time (`formatLineTime`: `HH:MM:SS.mmm` in the browser's time zone, `select-none`, so a selection copies the text alone) and the spans with their style set as style properties. Only the rows in view, plus 20 above and below, are rendered, inside a spacer as tall as all rows; without a height (jsdom) 60 rows are. The view follows the last row while `follow` holds: every change scrolls to the bottom. A scroll that leaves the bottom (`atBottom`: within half a row) clears `follow` and remembers `lastId`; the button over the view counts the lines since and scrolls back, and a scroll back to the bottom sets `follow` again. While paused, when the buffer drops its oldest lines past `MAX_PREVIEW_LINES`, the view scrolls up by as many rows as were dropped among those it last rendered, so the rows the owner reads stay where they are. The search keeps the lines whose text contains the query, in any case, and wraps each match in `<mark>`. **Copy** writes the rows shown, with their times, through `navigator.clipboard`, and says so in a toast.

### Downloading a session log

`downloadLog(leaseId, boardId)` reads `api.sessionLog` from the start, page by page (`LOG_PAGE_BYTES`, 1 MiB of data each, the route's maximum), following `cursor` while `truncated` and at most `MAX_LOG_PAGES` (512) pages, and writes each entry with `formatLogEntry`: `<at>\t<rx|tx>\t<text>` for a line, `<at>\t--\t[<marker> <detail>]` for a marker. Each page becomes one string, and the strings go into a `Blob`, which a temporary link with `download="<lease>-<board>.log"` saves; its object URL is revoked 10 s later. A log still `truncated` after `MAX_LOG_PAGES` pages ends with `LOG_CUT_LINE` (`--\t--\t[the download stops after 512 MiB of log data; the log goes on]`), and `DownloadLogButton` shows the toast `The log of <board> was cut after 512 MiB.` with `The file holds its beginning and says where it stops.`

### Query and mutation states

Every view shows a query through `QueryState({ query, isEmpty?, empty?, skeleton?, children })`:

- pending (no data yet): `skeleton`, or `SkeletonRows` (three `Skeleton` bars, `role="status"`, `aria-busy`);
- failed with no data: `InlineError` with the error's message and hint and a **Retry** button that calls `query.refetch()`;
- data that `isEmpty` says holds nothing: `empty` in a dashed box;
- data: `children(data)`; after a failed refetch, the `InlineError` above it.

A failed mutation is a toast: the `MutationCache`'s `onError` calls `showToast({ kind: "error", title: message, description: hint })`, unless the mutation's `meta.toast` is `false`. `showToast` keeps at most the five newest toasts and closes each after `TOAST_MS` (8 s); `Toaster` renders them bottom right (`role="alert"` for errors).

### The theme

The theme is the class `dark` on `<html>`: `src/index.css` puts the dark theme's variables on `.dark`, and Tailwind's `dark:` variant is `&:where(.dark, .dark *)`. The owner's choice, a `ThemeChoice` (`light`, `dark`, or `system`, which the switch calls Auto), is kept in `localStorage` under `THEME_KEY` (`boardyard-theme`); `system` is stored as no key, and an unknown value or a blocked storage reads as `system`. `resolveTheme(choice, systemDark)` turns it into the theme shown.

`public/theme.js` runs in `<head>` before the stylesheet applies to anything visible: it reads the key and sets `dark` when it says `dark`, or says nothing (or anything but `light`) while `matchMedia("(prefers-color-scheme: dark)")` matches. So a page opened with a choice that differs from the system's shows the right theme from its first paint. It is a classic script file rather than inline code because of [the CSP](#the-content-security-policy), and it is plain JavaScript in `public/`, which Vite copies to the build unchanged, because Vite bundles only module scripts.

`src/lib/theme.ts` keeps the class current after that. `startTheme()`, which `main.tsx` calls once before it renders, reads the stored choice, applies it, and for the life of the page listens to the media query's `change`, which re-applies the class when the choice is `system`, and to `storage` events, which carry a choice made in another tab (`localStorage` is per origin); so every page follows them, the account screens without a switch included. `setThemeChoice(choice)` stores the choice (removing the key for `system`), sets the class and notifies every `useThemeChoice()`, a `useSyncExternalStore` over the module's current choice. `ThemeToggle` renders the three choices as buttons in a `<fieldset aria-label="Theme">`, each with `aria-pressed`, an `aria-label` (`Light`, `Dark`, `Auto`), a `title` and an icon (`Sun`, `Moon`, `Monitor`); it is in `Layout`, so the account screens follow the stored choice without a switch. Why it is built this way: [the web UI decisions](../decisions/web.md#the-theme-is-a-class-on-html-set-by-a-script-file-before-the-page-paints).

### The Content-Security-Policy

The server's CSP is `default-src 'self'` ([the server technical document](server-technical.md#the-http-app)), with no exception for the web UI:

- `vite.config.ts` sets `assetsInlineLimit: 0` and turns the module-preload polyfill off, so the build is one module script and one stylesheet under `/assets/`, and `index.html` holds no inline script; the theme's early script is the file `/theme.js`;
- zod would compile object parsers with `new Function` and probe for it with a caught `Function("")`, which a CSP reports as a violation; `src/zod-config.ts` sets `jitless` before `@boardyard/shared` builds its schemas, which is why `main.tsx` imports it first;
- the toasts are `src/components/toaster.tsx`, because toast libraries such as sonner inject a `<style>` element at runtime;
- React and Radix set inline styles as properties from JavaScript (the popover's position, the serial preview's colours and row offsets), which the CSP does not govern;
- dialogs are the browser's `<dialog>` (`src/components/ui/dialog.tsx`, `showModal()`), because Radix's Dialog locks scrolling with an injected `<style>` element; the browser gives the focus trap, the backdrop (`backdrop:` classes) and Escape, which `onCancel` turns into `onClose` unless the dialog is not `dismissible`.

`WS /api/v1/events` and `WS /api/v1/boards/:id/preview` on the page's own host are `'self'` for `connect-src`, and a log download is a `blob:` URL the page navigates a link to, which `default-src` does not govern.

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
| `IDENTIFY_SECONDS` | `src/components/board-actions.tsx` | 60 | How long identify asks a board to blink. |
| `PREVIEW_RETRY_MS` | `src/api/preview.ts` | 500, 1000, 2000, 5000 | Waits before each new preview socket; the last repeats. |
| `PREVIEW_GIVE_UP` | `src/api/preview.ts` | 6 | Sockets in a row that may fail to open before the preview stops trying. |
| `MAX_PREVIEW_LINES` | `src/lib/log-buffer.ts` | 10 000 | Lines the serial preview keeps. |
| `MAX_LINE_LENGTH` | `src/lib/log-buffer.ts` | 4 000 | Length at which a line without an ending is cut. |
| `ROW_HEIGHT` | `src/components/serial-preview.tsx` | 20 | Height of a preview row, in pixels. |
| `SESSION_LIST_LIMIT` | `src/api/queries.ts` | 200 | Leases the Sessions view reads. |
| `LOG_PAGE_BYTES`, `MAX_LOG_PAGES` | `src/api/client.ts`, `src/lib/log-download.ts` | 1 048 576, 512 | Size of one page of a log download, and the most pages one download reads. |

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
| Board view | `No board <id>.`, hint `GET /api/v1/boards lists the boards of this farm.`, with **Retry** | The board ID is unknown. |
| Board view, serial preview | `The board is not plugged in, so there is nothing to show.`, `The board does not answer on its port. Retry it once its firmware lets the farm reach it again.` | The board is `offline` or has no interface present; it is `unreachable`. |
| Serial preview, Copy | `The browser did not allow copying.`, `Select the rows and copy them instead.` | `navigator.clipboard` refused, e.g. on plain HTTP outside `localhost`. |
| Tokens, new token | The rule of `TokenNameSchema` (`Not a token name: 1 to 32 letters, digits and ._-, starting with a letter or digit, e.g. laptop-claude.`), `Pick the date and time the token stops working.`, `The expiry must be in the future.` | Checked before anything is sent. |
| Tokens, Copy | `The browser did not allow copying.`, `Select the text and copy it.` | As for the preview. |
| Settings | `A whole number from 1 to <maximum>.` under a lease setting (`… , or empty for no limit.` under the long-lease cap); `Every limit is a whole number of at least 1.` for the log limits | Checked before anything is sent. |
| Board view, Flash test | `The flash of <id> failed the test.`, `A sector read back differently; the board is out of the pool (error, flash_worn).` | The deep test found a bad sector. |
| Any page | The error of the session or first-run read, with **Retry** (`RouteError`) | A route's `beforeLoad` failed: the server did not answer, or answered `5xx`. |
| `main.tsx` | `index.html has no #root element` (thrown) | A broken `index.html`. |

## Tests

| Test file | What it covers |
|---|---|
| `packages/web/test/live.test.ts` | On a fake socket and fake timers, with a query observer on the board list: a `board.status` event changes the cached list with no refetch; a status to `leased` shows at once and refetches once for the holder, and so does one from `leased`; an event that arrives while the list is being fetched, whose answer predates it, refetches once and the list ends with the event's status; the socket's first `open` refetches once; a dropped socket goes `reconnecting`, reconnects after the first delay, and refetches the lists exactly once, picking up a board removed while no socket listened, and no more after; failing reconnections turn `stale` after 10 s with `downSince` kept and the attempts spaced by the delays, and an `open` makes it `live`; a `4401` close calls `onAuthEnded`, turns `stale` and never reconnects; a burst of events that need a refetch, an unknown event type among them, refetches once; with a query observer on one board's detail and no list, a status to `leased` shows at once and fetches the detail again once, and a status that does not touch `leased` does not; `stop` closes with `1000` and stops reconnecting. `applyEvent` refetches a Board view opened without the list when its board goes to or from `leased`, and ignores other statuses there and other boards; it adds and replaces boards, moves a holder's deadlines, keeps an unplugged board with every interface absent and asks for a refetch, asks for a refetch for a board the list lacks, for `lease.ended` and for `ticket.queued`, ignores operations, and leaves an uncached list alone. `eventsUrl` uses `ws://` or `wss://` on the page's host. A `board.status` to `tainted` or `error` refetches the notification list once and not the board list, and one to `cleaning` neither; `changesNotifications` is true for the events that may store a notification and for `notification.read`. |
| `packages/web/test/boards.test.tsx` | Under jsdom, the app rendered with React on a memory history against a fake farm behind `fetch` (seven slots on one hub, boards in ports 1, 2 and 5) and fake event and preview sockets. Layout: the menu button opens `#layout-menu` with the five links, the theme switch, the email and **Sign out**, a link of the menu and then the logo, from another page, close it, and Escape closes it and puts the focus back on the menu button; an Escape from inside the open notifications or a confirmation dialog leaves it open, and a window that starts to match `(min-width: 48rem)` (a faked `matchMedia`) closes it. Boards: seven cards in port order, the empty ones `Empty`, the leased one with its holder and the time before its hard deadline (`ends in 1:23:45 at most`), the slot's power verdict, also on an empty slot's card, and `not available` for a slot whose verdict is `none`, and the status badge in the card's header; each card's `data-tone` from its board's status (`leased`, `free`, none on an empty slot), `attention` after `tainted` and `passing` after `cleaning`; a simulated board (`slot: null`) under **Simulated boards**, its card headed by its ID and chip, with its badge and no power row; a `tainted` board's badge marked for attention after its `board.status`. Force release: nothing is sent before the dialog's button, then `POST /api/v1/leases/l-1/force-release` and the dialog closes. Board: the chosen cleanup (`{"mode":"reset"}`) after confirmation, then the badge `cleaning` and `free` from `board.status` events; identify sends `{ on: true, seconds: 60 }`, shows `Blinking, 1:00 left`, stops on the second click with `{ on: false }`, and turns itself off once the minute has passed (on a faked clock); the unplug check lights the board's port within a second of `board.removed`; a board unplugged with its page open gets the placeholder and its preview socket closes; **Hold for me** on a free board sends `POST /boards/<id>/hold` with the note and `forceRelease: false`; a board an agent leases offers **Queue for this board** and **Force release and hold**, whose dialog names the agent and sends `{ forceRelease: true }`, and names another board of the same lease, which the hold ends too; the settings form shows `auto drives GPIO8 on this chip.` and sends only the changed tags (`["bme280@i2c","psram"]` from `bme280@i2c, psram`); eFuse protection greyed out on a leased board, with `It cannot change while the board is leased (not held).`; a manual pin `07` sends `{ led: "gpio:7" }` and the server's refusal shows in a toast. Tokens: a bad name is refused before anything is sent; the reveal shows the token and the command, has no close button, ignores Escape, and closes only after the acknowledgement; revoke says `It ends 2 active leases` and sends `DELETE` only on its confirm button. Serial preview: ESP-IDF colour codes become styles (`rgb(13, 188, 121)` for green) with no escape character left, and `\r`-redrawn progress lines stay one row with the last value; scrolling up stops the autoscroll while lines keep arriving (`5 new lines, resume autoscroll`), and scrolling back to the bottom resumes it; the search marks the matches and counts them; the preview never writes to its socket; while paused, the rows in view stay put when the buffer drops its oldest lines; a preview whose sockets never open stops after `PREVIEW_GIVE_UP` of them with its message, and Retry starts it again. Notifications: no counter and `No notifications.` without any; the unread count on the bell, the items newest first with their level icon, text and `×3`, and a click that sends the read, opens the board and lowers the counter; **Mark all read** clearing the counter; 50 items, then 60 after **Show more**; a `board.status` to `tainted` reading the list again. Tables on a phone: on `/queue`, `/sessions`, `/tokens`, `/settings` and a board's page (the fake farm has one ticket, an ended lease, an active long lease and one recent lease), every cell of a `stacked-table` has the `data-label` of its column's header, or none in the actions column, holds at most one child node, a sample cell reads as expected (`revoked_by_user (token_expired)`, `1-1, port 1`), and the long lease's **Ended** cell is one element holding **End**. Settings, host health: the readings and `No version check has answered yet.`; a disk of 100 and a temperature of 39 refused together with both messages and nothing sent; a disk of 85 and the version check turned off sent as only those two fields; `checkThreshold` at and outside its bounds and `describeVersionCheck` in its three cases. A holder's label: `laptop-claude (uart-tout-c6)` on the board's card and a **Label** row in its Board view; `holderDetail` with no label, a mode alone, and a label with a mode in one pair of parentheses. |
| `packages/web/test/theme.test.tsx` | Under jsdom, the theme with the system's colour scheme faked through `matchMedia`: `public/theme.js`, run as the browser runs it (imported `?raw`), sets the class as `resolveTheme(readThemeChoice(), …)` says for `dark`, `light`, nothing with a dark and a light system, and an unknown value, which also checks that both use the same key; `ThemeToggle` with Auto pressed with nothing stored; **Dark** stores `dark` and sets the class, **Light** stores `light` and removes it and ignores the system turning dark, **Auto** removes the key and follows the system both ways; a `storage` event from another tab presses **Dark** and sets the class; with no switch on the page, Auto follows the system both ways and choices from another tab arrive; `resolveTheme` for each choice. |
| `packages/web/test/backup.test.tsx` | Under jsdom, `BackupImport` against a fake `fetch`: a file that is not JSON refused before any request, the preview before the import, **Cancel**, and a newer schema version shown inline ([the backup technical document](backup-technical.md#tests)). |
| `packages/web/test/authorize.test.tsx` | Under jsdom, `AuthorizePage` against a fake `fetch`: the code is looked up, the checked address with its ignored-proxy note and the reported machine are shown, the name field starts at `suggestedName` and its edit is sent with **Authorize**; a replacing request has no name field, shows a last use from another address, starts with the replaced token's expiry and sends it without a name, and sends `expiresAt: null` for a replaced token without one; an inherited expiry two days away is called out, and the warning goes once another date is picked; **Deny**; a wrong code's error inline; an expired request shows `CLOSED.expired` without **Authorize**. |
| `packages/web/test/log-download.test.ts` | `readWholeLog` follows the cursor until the log is complete, and stops after `MAX_LOG_PAGES` pages with `LOG_CUT_LINE` last; `formatLogEntry` writes a marker with `--` and its detail. |
| `packages/web/test/log-buffer.test.ts` | `LogBuffer`: line endings, empty lines and the time of a line's first byte; a lone `\r` replacing the line with the new text's time; an escape sequence cut between frames, OSC and non-colour sequences dropped; control characters dropped and long lines cut; the newest lines kept with IDs never reused, and `lines` changing only when a change is announced. `applySgr` and `color256`: attributes, 8, 16, 256 and 24-bit colours, and resets. |
| `packages/web/test/settings.test.ts` | `checkSetting`: a whole number from 1 to the setting's maximum, refused otherwise with the message the form shows; an empty optional field read as null and a value still bounded; `longLeaseLimitPerChip` the only optional field. |
| `packages/web/test/router.test.ts` | Under jsdom, `createWebApp` on a memory history with a stubbed `fetch`: without a session, `/`, `/login`, `/setup` and an unknown path go to `/setup` while first run is needed; once the owner exists they go to `/login`, keeping a deep path and its search in `redirect`; a signed-in owner stays on `/` and `/authorize`, and `/login` and `/setup` send them to `/`; `/authorize` without a session goes to `/login` with `redirect=/authorize`. Rendered with React into jsdom: while `fetch` fails, the page shows `The boardyard server did not answer.` with its hint and **Retry**, and once the server answers, Retry loads the sign-in screen. `safeRedirect` keeps app paths with their search and hash, and refuses absolute URLs, `//host`, `/\host`, `/` with a tab or newline before `/host`, relative paths and non-strings. |

`packages/server/test/web.test.ts` covers how the server serves the build ([the server technical document](server-technical.md#tests)), and the container smoke test that the image serves it ([the testing guide](../guides/testing.md#container)).

Not covered by automated tests: rendering the account screens, the layout beyond its narrow-screen menu, the badge and banner, `QueryState` and the toasts, and the Queue, Sessions and Settings views beyond `checkSetting` and the cards of their tables, including what the **End** button of a long lease does; they were checked in Chrome against a development server (U24: first run, the password mismatch, sign-out and sign-in with a wrong password, the redirect back to a deep path, a simulated board appearing without a reload, the badge going `Reconnecting`, `Stale` and `Live`, a sign-out in one tab reaching another). The views of U25 were checked with headless Chrome against the branch's server on the Raspberry Pi with the UH720 (seven slots on its two internal hubs, four ESP boards and an ESP8266): the grid with its empty ports; a free ESP32-C3's preview showing the idle heartbeat from its console, identify turning on, the preview pausing while it blinked and going on after **Stop blinking**; a token created (a bad name refused, Escape and **Close** doing nothing before the acknowledgement); an ESP32-C6 leased with that token, its preview fed from the lease while the lease's idle deadline stayed where it was; a ticket for it appearing on the Queue page within 0.3 s and removed there, after which the agent's heartbeat answered `ticket_cancelled` with reason `owner`; force release (`leased`, `cleaning`, `free` within 9 s) and the lease in Sessions as `revoked_by_user (force_release)` with its log downloaded as text; a reset-only cleanup by hand (`cleaning`, then `free`, and the preview live again 4 s after it began); exclude and return to the pool; the settings refused above 604 800 and saved; a revocation saying `It ends 1 active lease`; and the flash test of the C3 (passed in 18 s, its health updated). No CSP violation was reported. The board settings and holds of U26 were checked the same way on 2026-12-04 against the branch's server on the Pi (ESP32-C3 `c3-8b7f44`): the Settings section with `auto drives GPIO8 on this chip.`, `gpio:12` refused in a toast with the server's message, tags and a note saved, **Hold for me** with a note showing `manual hold`, the note and `The owner holds the board.`, and **Release hold** taking the board back to `free` after its cleanup; no CSP violation. Not checked on the hardware: the unplug check (it needs a hand at the hub) and **Retry** and **Re-baseline** (they need a board in `error` or `tainted`). The narrow-screen layout of the Queue, Sessions, Tokens, Board and Settings views was checked on 2026-12-06 with Playwright in Chrome emulating an iPhone at 393 × 852 and 440 × 956 against a development server with a faked `fetch`: each view's `scrollWidth` equal to the viewport's width (before, Queue 586, Tokens 741, Board 617 and Settings 588 px at 393 px); and at 1024 and 1280 px every element of each view's `main` had the same box before and after the change.

## See also

- [Web UI user document](web-ui-user.md)
- [Web UI decisions](../decisions/web.md)
- [The API technical document](api-technical.md): the events and the board list.
- [The auth technical document](auth-technical.md): sessions, the Origin check, `4401`.
- [The development guide](../guides/development.md): the package and its commands.
