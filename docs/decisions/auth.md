# Accounts and authentication decisions

Decisions taken while replacing open mode with Better Auth (plan U22): which Better Auth routes the server serves, first run, token names, the Host, Origin and client address checks, the sign-in limit, cookies, open WebSockets, and the password reset; and while adding token management (plan U23): the token routes, revocation, expiry, and the command that saves a new token. What the server does is in [the auth technical document](../features/auth-technical.md); the settings plan KTD13 fixes are in [the plan](../plan.md).

## The server serves only the Better Auth routes the registry lists, under /api/v1/auth

Status: decided (#23)

Better Auth's base path is `/api/v1/auth`, and each of its routes the farm uses is a registry entry with its scope, registered one by one with its handler: sign-in (public), sign-out and get-session (owner); API key creation was one too until plan U23 replaced it ([below](#tokens-are-managed-by-routes-of-our-own-and-better-auths-api-key-routes-are-not-served)). Every other route Better Auth has, sign-up, the session list, password change and the API key routes among them, is `not_found` from the fail-closed scope check, so a Better Auth route is reachable only once someone gave it a scope. Under `/api/v1` the rule that every non-public route is under the API base path still holds.

**Rejected:** mounting Better Auth's whole handler at `/api/auth/*`, because every plugin route would then be reachable with whatever check Better Auth applies, outside the registry, and the scope middleware could not tell an agent token from the owner on them. **Rejected:** wrapping each Better Auth function in a route of our own, because the web UI's Better Auth client expects Better Auth's paths and bodies, and the wrappers would duplicate its validation.

## First run is a route of our own, and one account is enforced by a hook and a trigger

Status: decided (#23)

`GET /api/v1/first-run` says whether the account is still needed and `POST /api/v1/first-run` creates it by calling Better Auth's sign-up on the server; Better Auth's own sign-up route is not served. The single-account rule has three layers: the route refuses once an account exists, a before-create hook on users refuses any creation once one exists (whichever Better Auth function creates it), and migration `0008_single_owner` adds a SQLite trigger that aborts an insert into a non-empty `user` table. The hook's count and the insert are separate statements with awaits between them, so two first runs at the same moment could both pass the hook; the trigger runs inside the insert, so only one row is ever written, and the losing request is answered `forbidden` like any later one. The route has room for the first-run import of plan U31.

**Rejected:** Better Auth's `POST /sign-up/email` as the first-run route, because it would then be a public route that must stay registered forever and only the hook would close it. **Rejected:** a transaction around the hook, because the Drizzle adapter on better-sqlite3 runs Better Auth's writes outside one, and a trigger needs no cooperation from Better Auth.

## A token's name owns its leases, so token names are unique

Status: decided (#23)

A token principal's `owner` is `{ kind: "token", name: <the API key's name> }`, as the lease, ticket and event tables already store it, and the name is what the UI and `boardyard admin status` show. Two tokens with one name would share leases and a lease limit, against the spec's "a lease belongs to a token", so names are required and unique: `POST /api/v1/tokens` refuses a name another key has (`400`, `A token named <name> exists already; token names are unique.`), and the unique index `apikey_name` backs it up. (Until plan U23, a Better Auth before hook on `/api-key/create` made the same check.)

**Rejected:** the key's ID as the owner name, because every view would then show an opaque ID where the owner gave the client a name, and the owner tables would need a join to read it. **Rejected:** allowing duplicates and keying owners by ID while showing names, because the `owner` shape in the API and the database would have to change for every owner kind.

## Host and Origin are checked by our middleware, and Origin must be the request's own origin

Status: decided (#23)

Every request on the TCP port passes `requestGuard`, which refuses a `Host` outside the farm's names before anything else runs, `/healthz` included (the container healthcheck uses `127.0.0.1`, which is always allowed). After the scope check, `originGuard` requires an `Origin` equal to the request's own origin (scheme, host and port, with the scheme's default port) on public POSTs and on every mutation and WebSocket upgrade made with the session cookie. Better Auth's `baseURL` is a fixed `http://boardyard.local` and its `trustedOrigins` returns the request's `Origin` only when it is the request's own, so Better Auth's own origin check agrees with ours.

**Rejected:** Better Auth's dynamic `baseURL` with `allowedHosts` as the Host check, because its host patterns include the port, the list is fixed at startup while plan KTD13 rebuilds it when interface addresses change, and a `*` pattern would make Better Auth trust every origin. **Rejected:** accepting any allowed host as the `Origin`, because a page served by another program on the same machine (another port) would then pass the CSRF check.

## Proxy headers are dropped unless a trusted proxy sent them, before Better Auth sees the request

Status: decided (#23)

Better Auth reads the client address from request headers only. The request guard therefore hands Better Auth a copy of the headers without `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`, `X-Real-IP` and `Forwarded`, and with `x-boardyard-client-ip` set to the socket's address (or, from a proxy in `BOARDYARD_TRUSTED_PROXY`, the rightmost forwarded address that is not a trusted proxy), and Better Auth's `ipAddressHeaders` is that header alone. A client value of `x-boardyard-client-ip` is always replaced.

**Rejected:** Better Auth's default `X-Forwarded-For`, because any client could then choose the address its session records and the sign-in limit counts. **Rejected:** Better Auth's `trustedProxies` option alone, because it walks the forwarded chain without knowing which peer sent it, so a client connecting directly could still forge the chain.

## The sign-in limit counts running and failed attempts, and a success frees its slot

Status: decided (#23)

At most five sign-in attempts per client address count within a sliding minute (an IPv6 address counts by its /64 prefix, because privacy extensions give one device many addresses in it): an attempt takes a slot when it starts, keeps it when it fails, and gives it back when it succeeds. A failure is answered after a one-second delay. Counting at the start, not at the failure, means fifty parallel guesses still get five tries; giving successes back means an owner who signs in from several tabs is never locked out. The sixth attempt is refused with the new code `rate_limited` (429, retryable, `Retry-After`) without checking the password, the right one included.

The /64 has a known cost: on a home network every IPv6 device usually gets an address in the same /64 from the router, so the IPv6 limit is shared by the whole LAN. Any device on it can send five wrong passwords a minute and keep the owner from signing in over IPv6, though not over IPv4, which counts each address. On a trusted network that is accepted, as a rotating address getting five fresh tries each time is not. Should it get in the way, the limiter can count two buckets at once: five per address and a higher limit, such as 20, per /64.

**Rejected:** counting every attempt, successes included, because the owner would be locked out by their own sign-ins. **Rejected:** Better Auth's rate limiter, because it keys by the header-derived address and limits every route, and its storage is in memory anyway. **Rejected:** a delay that grows with each failure, because with five attempts a minute the limit already bounds guessing, and a long delay only holds connections open.

## Secure is added per response behind a TLS proxy, and session tokens never reach JavaScript

Status: decided (#23)

Better Auth decides `Secure` once at startup, from its base URL or `NODE_ENV=production`, which would make the cookie unusable over the plain HTTP v1 serves. `useSecureCookies` is therefore off, and the server appends `Secure` to each `Set-Cookie` when a trusted proxy says the browser used HTTPS, including the cookie of a session Better Auth extends while resolving an ordinary request. Better Auth's sign-in and get-session answers carry the session token in their JSON for its bearer plugin; the server removes `token` and `session.token` from them, so script on the page never holds what the `HttpOnly` cookie protects.

**Rejected:** a `BOARDYARD_SECURE_COOKIES` setting, because the owner would have to keep it in step with the proxy, while the proxy's header already says it per request.

## The password reset goes through the admin socket, or the database when no server runs

Status: decided (#23)

`boardyard admin reset-password` sends the password to `POST /api/v1/admin/reset-password` on the admin socket, so the running server signs out every session and closes their WebSockets at once. When no server answers on the socket (missing, or refusing connections), it writes the auth tables of the database directly, the one exception plan KTD23 allows; no WebSocket can be open then. The route has owner scope but answers `forbidden` to every principal other than the admin socket, because a stolen session must not be able to set a new password without the old one.

**Rejected:** always writing the database directly, because sockets of the old sessions would stay open up to a minute, until the credential sweep. **Rejected:** a separate `admin` scope in the registry, because one route needs it and the registry's scopes describe callers over HTTP.

## Open WebSockets are closed at once on sign-out and reset, and by a sweep otherwise

Status: decided (#23)

The WebSocket registry closes a session's sockets as soon as sign-out or the password reset ends it. Disabling, deleting or expiring a key by any other path (plan U23's revocation can call the registry directly), and session expiry, are caught by a sweep every 60 seconds that checks each tracked credential in the database. A credential check per minute per open socket costs one indexed query; checking on every message would cost one per tunnel chunk.

**Rejected:** relying on lease ends alone, because an `/events` socket holds no lease and would outlive its token (plan KTD13).

## Better Auth's routes are not in the OpenAPI document

Status: decided (#23)

The Better Auth routes (three since plan U23) are plain Hono routes whose bodies Better Auth validates; they are registry entries with scopes like any other, but `openapi.json` describes only the routes whose schemas live in `@boardyard/shared`. The OpenAPI test lists them by name next to the WebSocket routes, so a route left out by mistake still fails it.

**Rejected:** describing them with hand-written schemas, because those would drift from Better Auth's with each upgrade.

## BOARDYARD_INSECURE_OPEN is ignored, not refused

Status: decided (#23)

Open mode is gone: the server always requires a session or a token, and `loadConfig` no longer reads `BOARDYARD_INSECURE_OPEN`. A farm upgraded from an M1 image may still set it in `.env` or the compose file; refusing to start would break that upgrade for a variable that now changes nothing. The reference compose file no longer mentions it.

**Rejected:** a `ConfigError` for the variable, because it would stop an upgraded farm over a setting with no effect.

## Until the token routes exist, a leaked token is deleted from the database by hand

Status: superseded (#23, #24)

Replaced by [revocation through the token routes](#revoking-a-token-deletes-its-key-and-ends-what-its-name-holds-at-once).

Plan U22 creates tokens and plan U23 lists and revokes them, so a farm running U22 alone would have no way to cut off a leaked token. The user document gives one: a `DELETE FROM apikey WHERE name = …` with Python's `sqlite3` module in the container (the image has no `sqlite3` command). It touches the auth tables alone, like the password reset, the one direct write plan KTD23 allows; the server sees it at once, because it reads `apikey` on every verification, and the credential sweep closes the token's sockets within a minute. On the Raspberry Pi a deleted token was refused at once and its `/events` socket closed with `4401` after 22 s. The container smoke test runs the documented command in the image, so an image without Python's `sqlite3` fails it. Plan U23's revocation replaces the procedure and ends the token's leases too.

**Rejected:** a `boardyard admin token delete` command now, because plan U23 designs token management for the UI and the API, and a command shaped before it would be redone. **Rejected:** leaving the gap, because a token without `expiresIn` never stops working.

## Tokens are managed by routes of our own, and Better Auth's API key routes are not served

Status: decided (#24)

`GET /api/v1/tokens`, `POST /api/v1/tokens` and `DELETE /api/v1/tokens/:id` (owner scope) list, create and revoke tokens; `src/auth/tokens.ts` creates the key with the plugin's server-side `createApiKey` for the owner's user ID, and reads and deletes rows itself. Better Auth's `POST /api/v1/auth/api-key/create`, served by plan U22 as the interim way to create a token, left the registry, so one route creates tokens and it is the one that answers the command to save the token and checks names and expiry. The admin socket has owner scope too, so `boardyard admin` can reach the routes; it gets no request origin among the server addresses.

**Rejected:** keeping `/api-key/create` beside our route, because two ways to create a token would differ in what they check and answer. **Rejected:** Better Auth's list, update and delete routes, because they answer the plugin's rows (with fields the UI must not rely on), know nothing of leases, and would have to be wrapped to end them anyway.

## Revoking a token deletes its key and ends what its name holds at once

Status: decided (#24)

Revocation deletes the `apikey` row and ends what the token's name holds in one lease engine command (`endOwner`), so a failure leaves both as they were and the owner can send the revocation again: queued tickets are cancelled first (`ticket.cancelled` by `token_revoked`), so a board its leases free never goes to its own ticket, and active leases end `revoked_by_user` with detail `token_revoked`. The token's WebSockets are closed last with 4401, after the tunnels got `lease.ended` from the lease end, so `by attach` reports the end reason rather than a lost connection. Deleting frees the name: the agent's new token can have the old name, and holds nothing of the old token's, because its leases have ended. A sign-in through the browser from the machine that holds a token is the one exception: it replaces the key and keeps the name with its leases ([the decision](#a-sign-in-from-a-machine-with-a-valid-token-replaces-its-key-and-keeps-its-name)). A request authenticated before the revocation and handled after it (its body still arriving) is refused by an owner check inside `requestLease`'s command, and a WebSocket opened in that window is closed when it is tracked. A repeated revocation answers `not_found` with reason `token_revoked` for a token the server saw revoked (it remembers the last 1000), which is the registry's done answer.

**Rejected:** disabling the key (`enabled = 0`) and keeping the row, because the name would stay taken and the list would fill with dead tokens; the leases the token held keep its name in their history anyway. **Rejected:** letting the credential sweep close the sockets, because it takes up to a minute and revocation is the owner's answer to a leaked token. **Rejected:** `resend: "never"` for the revocation, because a repeat is harmless; the done answer lets a client report the success it missed.

## Token expiry runs on the server's own schedule of expiry times

Status: decided (#24)

The API key plugin refuses an expired key and deletes it, and it also deletes every expired key whenever any key is verified or created, so a sweep over `apikey` rows would often find nothing to end. `TokenService` keeps the ID, name and expiry of every key that has one (loaded at startup, added on creation) and arms a timeout on the server's clock for the earliest, at most `EXPIRY_CHECK_MS` (60 s) ahead, so a wall clock that jumps after boot (plan KTD3) is noticed within a minute. A token whose expiry passed is ended like a revoked one, with `token_expired` as the detail and the `by` of its tickets; tokens that expired while the server was down are ended at startup, before the first request, when the wall clock is right then, and within a minute of NTP setting it otherwise (the plugin accepts them until then, comparing with the same clock). A failure ending an expired token is logged and tried again a minute later. When another key has taken the expired token's name by then, its leases are the new token's and are left alone.

**Rejected:** a per-request check in the Bearer resolver, because a token that is never used again would keep its leases until they idle out. **Rejected:** an expiry column of our own with the plugin's expiry left empty, because it needs a migration and every verification would have to check it besides the plugin.

## A new token's command writes the CLI's configuration file, with the addresses the server finds for itself

Status: decided (#24)

The create answer has `servers`, the addresses an agent may use, and `configCommand`, a shell line that writes `server` and `token` to `~/.config/boardyard/config.toml` with mode 0600 (a `umask 077` subshell, so the token is never readable by others, and `chmod 600` for a file that existed, which `by` would refuse otherwise). The first address is the one the command uses: the origin the owner's browser reached the farm by (scheme from the trusted proxy's TLS flag), unless it is a loopback name; then `http://<host name>.local` and `http://<LAN IPv4 address>`, with the port unless it is 80. Container bridges (`docker*`, `br-*`, `veth*` and the like) and link-local addresses are left out. The CLI thus never relies on its `boardyard.local` default, which only works on a farm whose host name is `boardyard`.

**Rejected:** a `by config set` command in the answer, because the CLI has none yet and the agent may not have `by` installed when the owner hands over the token. **Rejected:** the host name alone, because mDNS does not resolve everywhere (containers, some VPNs), and the browser's origin is the one address known to work from somewhere.

## Token names are short identifiers, and an expiry may be any future time up to ten years ahead

Status: decided (#24)

A new token's name is 1 to 32 characters (the plugin's own limit) of letters, digits, `.`, `_` and `-`, starting with a letter or digit, because it is the owner name of its leases, shown in tables and log lines and typed in commands. `expiresAt` is an absolute time, as the UI's date picker gives it, and must be in the future and at most 3653 days ahead (`TOKEN_MAX_LIFETIME_DAYS`); the plugin's own bounds (1 to 365 days) are widened to match, so a token for a single CI run may expire within the hour. Tokens created before the rule keep their names.

**Rejected:** the plugin's 1-day minimum, because a short-lived token for one job is the safest kind. **Rejected:** `expiresIn` in seconds, because the owner thinks in dates and the answer reports a date anyway.

## A first-run restore does not sign the browser in

Status: decided (#31)

Restoring a backup in place of the first run (plan U31) creates the backup's account with its password hash, and the browser then signs in with that account's email and password on the login screen. The first run's own account creation signs the browser in because the owner has just typed the password; a restore is sent by whoever reaches the empty install first with a file, and signing that browser in would make the file alone, without the password, enough to become the owner of a farm that already holds the backup's tokens. Asking for the password once costs the owner one form.

A token in the file is added only when the farm has no token with its name, because the name owns the token's leases: a second token of the same name would take over the leases of the farm's own, and replacing the farm's token would break the agent that uses it. An expired token is left out, since the expiry schedule would end it at once.

**Rejected:** signing the browser in after a restore through Better Auth's internal adapter, for the reason above. **Rejected:** renaming a token whose name is taken (`laptop-claude-2`), because the agent's configuration and the owner's notes use the old name, and a token owner the owner never chose would appear in the lease lists.

## A client signs in through the browser, with the device authorization flow

Status: decided (#141)

`by` on a machine gets a token without anyone copying it: it starts a request (`POST /api/v1/device-auth`, public), shows an 8-letter code, and polls with a secret of 32 bytes; the owner types the code on the web UI's `/authorize` page, sees who asks, and approves or denies it. This is the flow of RFC 8628, which `gh auth login` uses, and it works when the browser is on another device than the terminal (`by` over SSH on another machine, a phone). The page shows apart what the server checked (the address, the time, the token it replaces) and what the client only says (its host name, platform and version). The link never carries the code, so a link someone sends approves nothing; the owner compares the code with the terminal. A code lives 10 minutes and is used once. Requests live in memory, at most 100, 5 waiting per address and 10 started per address a minute, so one machine cannot fill the list; a restart, a password reset or a backup import drops them, and the client starts again. A wrong code counts against a limit of 5 a minute per address, though a code of about 2.6 × 10¹⁰ is out of reach of guessing anyway and the lookup needs the owner's session.

**Rejected:** a redirect to a port on localhost (the flow of `gcloud` and `vercel`), because the CLI often runs on another machine than the browser. **Rejected:** opening the Tokens page and pasting the token into the terminal, because the token would still pass through the clipboard and chat, which is how it leaked in the agent feedback this answers. **Rejected:** keeping requests in the database, because a request lives 10 minutes and a restart costing one `by login` is cheaper than a migration and a table for secrets.

## A sign-in through the browser answers every poll with its status

Status: decided (#141)

`POST /api/v1/device-auth/token` answers `200` with `status` `pending`, `slow_down` (with the raised `interval`), `denied`, `expired` or `approved` (with the token), not RFC 8628's `400` with `error: authorization_pending`. None of these is an error of the request, and the shared error codes (each with an exit code and a `retryable` flag) would need four new codes that no other route uses. A decided or expired request stays known for 10 minutes after its expiry, so a late poll learns what happened; after that, and after a restart, the poll is `not_found`. A failure to create the token (a name taken since the approval) is a normal error answer. `slow_down` allows a poll a second early, so a client that sleeps the interval exactly is not slowed by a late answer, and the request keeps the raised interval.

**Rejected:** RFC 8628's wire format, because no third-party client will speak it to a farm, and `by` is the only client.

## The token of an approved sign-in is made by the poll that collects it

Status: decided (#141)

Approving records the name and expiry only; the first poll after it creates the token, or replaces the key. An approval whose client gave up (Ctrl+C, a lost network) thus leaves no token that nobody holds and whose name a new sign-in would collide with, and the key never waits in the server's memory before the client asks for it. The approval still checks the name and the expiry, so the owner sees a refusal on the page. The answer that carries the token may get lost on the way; a repeat of the poll with the same secret within a minute gets the same token, so the poll's resend rule is `safe`, and after that minute the key is dropped from memory. An approved request also outlives its code by one poll interval, so an approval in the last seconds is not lost. Approving or denying again with the same decision answers the request as it is, so both are safe to resend. Once the key replacement has committed, nothing may keep the new key from the client: what is left to do afterwards reports its failures rather than throwing them.

**Rejected:** creating the token on approval, because it orphans the token of an abandoned sign-in and makes the replacing sign-in work differently. **Rejected:** handing the token over exactly once, because a lost answer after a key replacement would leave the machine with no working key while its leases wait on the name.

## A sign-in from a machine with a valid token replaces its key and keeps its name

Status: decided (#141)

When the start request carries a valid token, the sign-in replaces it: the page says so with the token's active leases, the new token must have the same name, and when the client collects it, one transaction deletes the old key and gives the new key its name (it is created first under a temporary `~replacing-` name, which no token name can have, and the server deletes such leftovers at startup). Leases and tickets belong to the name, so they stay; the old key is refused at once and its WebSockets close with `4401` at once, like a revocation's. Signing in again on a machine thus never ends the work running there and never fails on the name `by-<host>` the first sign-in took. The new token keeps the old one's expiry unless the owner sets another, so a token given 30 days does not quietly become one that never expires. The page shows where and when the farm last saw the old token used before the sign-in, and marks it when the address differs from the sign-in's: whoever holds a stolen token could ask to replace it and cut the machine it belongs to off. The start request carries the token and its verification stamps the token's last use, so `verifyBearer` reads the row before it (by the plugin's key hash) and the start keeps that earlier use; showing the stamped use would show the attacker's own start as the token's last use. It stays a hint, not proof: whoever holds the token can use it once before starting the sign-in. A history of the addresses a token was used from would be a stronger signal, and is left for later. Only the start route reads the earlier use, so other token requests make no extra query. When the kept expiry passes before the client collects the token, nothing is made and the request expires, rather than failing on every poll. A `by run` still running with the old key loses its tunnel and its release is refused; the lease is the new token's to release, or ends at its idle timeout. Revoking the old ID afterwards answers `not_found` saying it was replaced, without the revocation's done reason.

**Rejected:** revoking the old token on a new sign-in, because it ends its leases under a running agent. **Rejected:** moving the old key's WebSockets to the new key, because the process that holds them keeps the old key for every other request and cannot release its lease with it anyway. **Rejected:** a new token beside the old one, because the name is taken and two tokens of one machine would hold leases apart.

## The public POSTs of a sign-in need no Origin when they carry none

Status: decided (#141)

`originGuard` requires a same-origin `Origin` on every public POST, against CSRF on sign-in and first run. `by` sends the start and the poll of a sign-in through the browser without one, as a CLI does, so these two routes need none when the request has none: they read no cookie and act on nobody's session. A request with a foreign `Origin` comes from another site's page in a browser and is still refused, so such a page cannot start sign-ins from the owner's machine and fill its address's five waiting requests.

**Rejected:** exempting the two routes from the check altogether, because a foreign `Origin` is never `by`'s. **Rejected:** a custom header for `by` to send, because a missing `Origin` already tells a non-browser client apart, and browsers send `Origin` on every POST.

## A token can revoke itself, and refuses while it holds leases unless forced

Status: decided

`DELETE /api/v1/token` (`revokeOwnToken`, agent scope) revokes the token of the request, for `by logout`. It ends the token as the owner's revocation does, in one lease engine command, but without `?force=true` it refuses while the token's name holds an active lease or a queued ticket, with the new code `token_in_use` (409, exit 1) and the IDs in `details.leases` and `details.tickets`; the check runs inside the same transaction that would end them, so a lease granted meanwhile cannot slip through. Signing out by habit should not end the leases of an agent still at work; `--force` says the user means it. Only a `token` principal may call it: the owner's session and the admin socket revoke tokens by ID. A repeat after a success is `unauthorized`, since the token is gone, so the route has no done answer.

**Rejected:** `invalid_request` for the refusal, because it is not a malformed request and it would exit 2 (usage). **Rejected:** letting the owner's session call it, because a session has no token of its own to revoke.

## A sign-in whose approved token cannot be made answers sign_in_failed

Status: decided

When the poll after an approval cannot make the token, it answers the new code `sign_in_failed` (409, exit 1) with the message `The farm approved the sign-in but could not create the token: <why>.` and a `reason` a client can tell apart without reading the message: `name_taken`, when another token took the approved name since, and `expiry_passed`, when the approved expiry (a replaced token's, kept) passed before the poll. Before, these were `invalid_request`, which a client reports as its own usage error and `by` exits 2 for; wrapping them on the server gives every client the same message and exit 1. `by login` uses the same code, with the reasons `denied` and `expired`, for a request the owner denied or nobody approved in time. Other failures (no owner, a database error) are thrown as they are, and the next poll tries again.

**Rejected:** an error per cause, because a client handles all of them alike: say why and sign in again. **Rejected:** wrapping in the client, because a client that is not `by` would still get `invalid_request`.

## The farm proves who it is with its own key

Status: decided

The farm makes an Ed25519 key pair on its first start, in `<dataDir>/farm-key` with mode `0600`, and its ID is a hash of the public key (`farm_` and 16 bytes of its SHA-256). `GET /api/version` names the farm by ID and public key, and, given a client's random challenge, signs the challenge together with the `Host` the request came with. A client that saved the ID can then tell that a server under another address is that farm before it sends the farm's token there: a server that only repeats the ID cannot sign, and one that passes the challenge on to the farm gets nothing signed for its own address: the request guard refuses a host name that is not one of the farm's, and the farm signs a `Host` only for the port the request reached it on, and a loopback name only for a client on its own machine, so a relay at `localhost:9999` on the agent's machine gets no proof. What is left is a relay under one of the farm's other names, on its port, in a network where that name leads to the relay (the farm's private address reached from another network), which a client that only uses addresses it trusts does not meet. The proof binds the host, not the scheme, so a client never moves a token from HTTPS to plain HTTP on its strength. The route stays public, so the check needs no token, and the key never leaves the server; the ID is not a secret. The key is kept out of backups: a restore on a new data directory is a new farm ID, which costs a `by login`, while a key in every backup file would let anyone holding one impersonate the farm.

**Rejected:** an ID stored in the database or made from the host name, because a stated ID proves nothing. **Rejected:** TLS certificates, because the farm serves plain HTTP on the home network. **Rejected:** signing without the `Host`, because a relay would pass the farm's proof off as its own.

