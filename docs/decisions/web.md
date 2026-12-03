# Web UI decisions

Decisions taken while building the web UI's shell (plan U24): how the server serves it, how the image builds it, how it stays inside the server's Content-Security-Policy, how its data stays current, and how it talks to Better Auth. What the web UI does is in [the web UI technical document](../features/web-ui-technical.md); the stack (React, Vite, TanStack Query and Router, shadcn/ui, Tailwind) is the spec's.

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

## The live layer patches what it can and refetches the rest, and refetches everything on every connect

Status: decided (#25)

`WS /api/v1/events` updates the TanStack Query cache: events that carry their effect (a board's status, a board added or removed, a lease's new deadlines) patch the cached board list, and also refetch when the patch cannot be the whole story (a status to or from `leased`, whose holder `board.status` does not carry; a list being fetched, whose answer may predate the event), events whose effect they do not carry (a lease that ended, tickets, power, interfaces, flash health, and any event this version cannot read) refetch the farm's queries once per 250 ms burst, and every time the socket opens, the first time included, the farm's queries are refetched once. The refetch on open covers both the events missed while no socket listened and the ones between a query's answer and the socket's subscription; it costs one extra request when a page loads. After `10 s` without a socket the layout says the data is stale.

**Rejected:** replaying `GET /api/v1/events?since=<last id>` after a reconnect, because a page would have to apply every kind of event exactly, the cursor may have expired after a long drop, and the lists are small. **Rejected:** polling, which the plan rules out, and which shows a change only at the next poll.

## The web UI calls Better Auth's routes with fetch, without Better Auth's client

Status: decided (#25)

Sign-in, sign-out and the session are three plain requests to the routes the server registers (`/api/v1/auth/sign-in/email`, `/sign-out`, `/get-session`), and the session is a TanStack Query query like every other. A `401` from `get-session` means signed out, since the scope check answers before Better Auth does.

**Rejected:** `better-auth/react`'s client, because its session store would duplicate the query cache, and it adds a dependency for three requests.
