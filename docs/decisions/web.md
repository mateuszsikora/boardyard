# Web UI decisions

Decisions taken while building the web UI's shell (plan U24) and its views (plan U25): how the server serves it, how the image builds it, how it stays inside the server's Content-Security-Policy, how its data stays current, how it talks to Better Auth, and how the views show boards, dialogs, the serial preview and logs. What the web UI does is in [the web UI technical document](../features/web-ui-technical.md); the stack (React, Vite, TanStack Query and Router, shadcn/ui, Tailwind) is the spec's.

## The server serves the built web UI itself, with index.html for every page path

Status: decided (#25)

`webUi` in `packages/server/src/web.ts` is middleware after the request guard, the principal and the scope check: a `GET` outside the API gets the file of `packages/web/dist` it names, a path with an extension that names no file gets `not_found`, and every other path gets `index.html`, so a reload on `/login` loads the app. Being middleware, it is no route, so the registry's startup check is untouched, and the `Host` check covers the page. It needs no credentials: the page holds no data, and each API call it makes is authorized on its own. Assets under `/assets/` are cached for a year, since Vite names them by content hash; `index.html` is `no-cache`, so a new release reaches the browser on the next load.

**Rejected:** `serveStatic` of `@hono/node-server`, because the SPA fallback, the cache headers and the refusal to answer a missing script with HTML would be wrapped around it anyway, and the server's own code needs no more than reading a file. **Rejected:** a separate web server or a reverse proxy in the image, because the spec has the backend serve the SPA and one process is simpler on the Raspberry Pi.

## The image builds the web UI in a stage of its own and keeps only its files

Status: decided (#25)

`docker/Dockerfile` has a `web` stage on the build machine's architecture that installs `@boardyard/web` and its dependencies (Vite, Tailwind, React) and runs `vite build`; the final image copies `packages/web/dist` alone. The build's output is plain files, the same for both architectures, so building it once on the build machine is faster than under QEMU and keeps Vite and its native binaries (rolldown, lightningcss, Tailwind's oxide) out of the runtime image.

**Rejected:** building the web UI in the server's stage, because that stage installs production dependencies only, and Vite is a development tool. **Rejected:** committing the built files, because they would drift from the sources.

## The web UI stays inside the server's Content-Security-Policy with no exception

Status: decided (#25)

The CSP is `default-src 'self'` with nothing else allowed for scripts or styles. Vite's build gives one module script and one stylesheet (`assetsInlineLimit: 0`, no module-preload polyfill), so nothing is inline. Two libraries needed care: zod compiles parsers with `new Function`, so `src/zod-config.ts` turns that off (`jitless`) before any schema is built, and toasts are a small store of our own (`src/components/toaster.tsx`), because the common toast libraries (sonner among them) inject a `<style>` element at runtime, which `style-src 'self'` refuses. Radix and React set styles as properties from JavaScript, which a CSP does not govern, so the shadcn/ui components work as they are; components that inject `<style>` elements (Radix's scroll area, the scroll lock of modal dialogs) need the same care when later views add them.

**Rejected:** `'unsafe-inline'` for styles, because it weakens the CSP for every page for the sake of a library. **Rejected:** a nonce, because the server would have to rewrite `index.html` on every request and pass the nonce to the libraries that inject styles.

## The theme is a class on html set by a script file before the page paints

Status: decided

The owner picks Light, Dark or Auto in the header; Auto follows `prefers-color-scheme`. The dark theme hangs on the class `dark` on `<html>` rather than on the media query alone, so an explicit choice can override the system, and a single set of dark variables serves both an explicit Dark and Auto on a dark system. The class has to be right before the first paint, or a page whose choice differs from the system's would flash the other theme while the module bundle loads; `public/theme.js` sets it from `localStorage` as a classic script in `<head>`, which blocks rendering for the few lines it runs. The choice lives in `localStorage`, in the browser, not on the server: it is a preference of one browser rather than of the farm, and it must be readable before any request.

**Rejected:** an inline script in `index.html`, because the CSP refuses it (see [the CSP decision](#the-web-ui-stays-inside-the-servers-content-security-policy-with-no-exception)). **Rejected:** keeping the media query in the stylesheet beside the class (`:root:not(.light)` inside the media query, `.dark` outside), because the dark variables would be written twice. **Rejected:** setting the class from the module bundle, because it runs after the stylesheet has painted the page. **Rejected:** storing the choice in the owner's account on the server, because it would need a request before the first paint and would force one theme on every device.

## The live layer patches what it can and refetches the rest, and refetches everything on every connect

Status: decided (#25)

`WS /api/v1/events` updates the TanStack Query cache: events that carry their effect (a board's status, a board added or removed, a lease's new deadlines) patch the cached board list, and also refetch when the patch cannot be the whole story (a status to or from `leased`, whose holder `board.status` does not carry; a list being fetched, whose answer may predate the event), events whose effect they do not carry (a lease that ended, tickets, power, interfaces, flash health, and any event this version cannot read) refetch the farm's queries once per 250 ms burst, and every time the socket opens, the first time included, the farm's queries are refetched once. The refetch on open covers both the events missed while no socket listened and the ones between a query's answer and the socket's subscription; it costs one extra request when a page loads. After `10 s` without a socket the layout says the data is stale.

**Rejected:** replaying `GET /api/v1/events?since=<last id>` after a reconnect, because a page would have to apply every kind of event exactly, the cursor may have expired after a long drop, and the lists are small. **Rejected:** polling, which the plan rules out, and which shows a change only at the next poll.

## The web UI calls Better Auth's routes with fetch, without Better Auth's client

Status: decided (#25)

Sign-in, sign-out and the session are three plain requests to the routes the server registers (`/api/v1/auth/sign-in/email`, `/sign-out`, `/get-session`), and the session is a TanStack Query query like every other. A `401` from `get-session` means signed out, since the scope check answers before Better Auth does.

**Rejected:** `better-auth/react`'s client, because its session store would duplicate the query cache, and it adds a dependency for three requests.

## Dialogs are the browser's own <dialog>, not Radix's Dialog

Status: decided (#26)

The confirmations of destructive actions and the new token dialog are `src/components/ui/dialog.tsx`, a `<dialog>` opened with `showModal()`. The browser gives what a modal needs: the focus trap, a backdrop styled with Tailwind's `backdrop:` variant, Escape as a `cancel` event, which the component turns into `onClose` or ignores while the dialog is not `dismissible` (the token reveal before its acknowledgement), and the inert page behind it. Nothing is injected, so the CSP decision above needs no exception.

**Rejected:** Radix's Dialog, the shadcn/ui default, because its scroll lock (react-remove-scroll) injects a `<style>` element that `style-src 'self'` refuses. **Rejected:** a non-modal popover for confirmations, because a destructive action should hold the page until the owner answers.

## The serial preview is a log view of our own, rendering only the rows in view

Status: decided (#26)

The plan settled on a log view instead of xterm.js (plan Key Decisions). `src/lib/log-buffer.ts` turns the preview's text into lines with their RPi time, reads SGR colour codes into styles, drops every other escape sequence, and lets a lone carriage return replace the current line; `src/components/serial-preview.tsx` renders the rows in view (fixed 20 px rows inside a spacer as tall as all of them) and follows the last row until the owner scrolls up. Colours are style properties set by React, which the CSP does not govern.

**Rejected:** ansi_up or anser for the colours, because they produce HTML with `style` attributes, which needs `dangerouslySetInnerHTML` and which `style-src 'self'` refuses as inline style. **Rejected:** a virtual-list library (TanStack Virtual, react-window), because rows of one fixed height need only the arithmetic of the first row in view, and one dependency fewer ships to the browser. **Rejected:** keeping every line, because a board printing for hours would fill the tab's memory; the view keeps the newest 10 000 and the session log keeps everything.

## The Boards grid places boards by the live board list, and an unplugged board stays in it

Status: decided (#26)

The grid's slots come from `GET /api/v1/slots`, which lists empty ones too, but which board sits in which slot comes from the board list the live layer keeps: a board's `slot` with an interface `present`. `board.removed` therefore no longer drops the board from the cached list: it marks its interfaces absent and asks for a refetch, so the list stays what `GET /api/v1/boards` answers (every board, `offline` ones included, [board.added and board.removed follow presence](boards.md#boardadded-and-boardremoved-follow-presence)), the slot shows `Empty` with the board as its last occupant, and the Board view's unplug check sees the board go the moment the event arrives. The same patches apply to a cached board detail.

**Rejected:** the slot list's `boardId`, because no event patches it: a board plugged in would show only after the next refetch. **Rejected:** dropping the board on `board.removed` as the shell did, because the next refetch put it back as `offline`, so a slot flickered between empty and its last board.

## A log download is assembled in the browser from the JSON pages of the owner's log route

Status: decided (#26)

**Download log** reads `GET /api/v1/leases/:id/session-log` page by page (1 MiB of data each) until `truncated` is false, writes one tab-separated line per entry (time, `rx` or `tx` or `--` for a marker, text), and saves the result as a `Blob`. The route stays the JSON read every client uses ([log reads answer JSON](api.md#log-reads-answer-json)), and a download needs no route of its own.

**Rejected:** a `text/plain` download route, because the API keeps one shape for log reads, and the browser can build the file from the pages it already reads. **Rejected:** downloading the JSON as it is, because the owner opens the file in an editor, where one line per log line reads best.

## Identify asks for its seconds, and the page remembers the blink

Status: decided (#26)

The Identify toggle sends `{ on: true, seconds: 60 }` instead of relying on the firmware's default, so the page knows when the blink ends without asking the board, and keeps each board's end in a store of the page, so the toggle stays right when the owner leaves the board's page and comes back. A lease or a cleanup ends a blink on the board, and the toggle forgets it as soon as the board is no longer `free`.

**Rejected:** reading the blink state from the board, because only the idle firmware's heartbeat says it, and nothing sends it to the web UI.

## The pages count down the deadline activity cannot move, not the idle one

Status: decided (#26)

The Boards, Board and Sessions views count down `hardExpiresAt` (or `until` for a long lease) and show the idle deadline, on the Board view, only as a time as last read. The lease engine moves the idle deadline on every activity of the agent (tunnel bytes, operations) and writes it at most every 30 s without an event; only an explicit renew sends `lease.renewed`. A countdown of it reached `expiring` on leases whose agents were busy.

**Rejected:** an event for every activity write, because it would add an event every 30 s per active lease for a number the owner rarely needs to the second. **Rejected:** refetching the leases on a timer, which the live layer's decision rules out.

## On a phone a table's rows become cards, from the same markup

Status: decided

Below `md` (768 px) the tables of the Queue, Sessions and Tokens views, the power per slot in Settings and a board's recent leases show each row as a card: each cell is a line with its column's name, from the cell's `data-label`, and its value, and the actions take a line of their own. A rule of `src/index.css` on the class `stacked-table`, inside `@media (width < 48rem)`, does it, so the table stays one piece of markup, from `md` up nothing changes, and a test can check that every cell names its column. The header is only visually hidden, but WebKit drops a table's semantics once its elements are blocks, so on an iPhone a screen reader does not read the cards as a table; it reads each value after its column's name, from the `::before`. These tables have 7 or 8 columns, and their action (Remove, Revoke, Check again, Download log) is in the last one, as are the log buttons of Sessions (Boards and logs): scrolled sideways, a phone showed two or three columns, broke the names at every hyphen, and kept the button off the screen. The interfaces of a board, 5 short technical columns, keep their table and scroll sideways inside their section.

**Rejected:** a scrolling container for every table, which leaves the actions out of view. **Rejected:** a second, card markup next to the table, shown below `md` and hidden from it, which doubles every row in the DOM, so that each of its selectors (`data-ticket`, `data-token`, `data-slot-id`) finds two elements and the two copies can drift apart.
