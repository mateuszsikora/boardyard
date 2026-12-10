# Authentication: technical

How the server decides who a request comes from and whether it may call a route: the request guard (Host, client address, Origin), the principal seam with Better Auth behind it (the owner's session, agents' API keys), the scope check against the operation registry, first run, the sign-in limit, the WebSocket registry, the password reset, and token management with revocation and expiry (plan U4, plan U22, plan U23, plan KTD13, plan R19, R20, R31).

## Data flow

| Module | What it holds |
|---|---|
| `src/auth/request-guard.ts` | `requestGuard`, `originGuard`, `AllowedHosts`, `hostnameOf`, `sameOrigin`, `clientAddress`, `normalizeAddress`, `withSecureCookies`, `CLIENT_IP_HEADER` (`x-boardyard-client-ip`), `DEFAULT_HOST_NAME`, `HOSTS_REBUILD_MS`, and the `ClientInfo` type. |
| `src/auth/principal.ts` | `Principal`, `Credential`, `Scope`, `PrincipalResolver`, `OWNER`, `SESSION_SCOPES`, `TOKEN_SCOPES`, `ADMIN_SOCKET_PRINCIPAL`, `adminSocketResolver`, `nobodyResolver`, and `principalMiddleware`. |
| `src/auth/better-auth.ts` | `createAuth` (the Better Auth instance), `loadAuthSecret`, `authResolver`, `bearerKey`, `credentialCheck`, `resetOwnerPassword`, `noOwnerError`, `TOKEN_PREFIX` (`by_`), `COOKIE_PREFIX` (`boardyard`), `SESSION_EXPIRES_IN_S`, `TOKEN_MAX_LIFETIME_DAYS` (3653). |
| `src/auth/bearer.ts` | `verifyBearer`: an agent token to a principal through the API key plugin's verification, and the `last_ip` column. |
| `src/auth/first-run.ts` | `registerFirstRunRoutes`, `singleOwnerHook`, `ownerExists`, `ownerExistsError`, `OWNER_EXISTS`, `DEFAULT_OWNER_NAME`. |
| `src/auth/routes.ts` | `registerAuthRoutes` (the Better Auth routes the server serves, and `resetPassword`), `authError`, `authOf`, and the `AuthServices` type (`{ auth, limiter, sockets, clock, tokens, deviceAuth, port }`). |
| `src/auth/tokens.ts` | `TokenService` (list, create, issue, replace, revoke, the expiry schedule), `REPLACING_PREFIX` (`~replacing-`), `tokenOwnerCheck`, `tokenExpiry`, `serverAddresses`, `configCommand`, `EXPIRY_CHECK_MS` (60 s), `REMEMBERED_ENDS` (1000), `CLI_CONFIG_FILE`, and the `ServerOrigin`, `TokenEnd` and `TokenServiceOptions` types. The routes are `src/api/tokens.ts` ([the API technical document](api-technical.md#server-routes)). |
| `src/auth/rate-limit.ts` | `LoginLimiter`, `WindowLimiter`, `limitKey`, `LOGIN_LIMIT`, and the `LoginAttempt` and `LoginLimitOptions` types. |
| `src/auth/device-auth.ts` | `DeviceAuthService` (a sign-in of `by` through the browser), `DEVICE_AUTH_LIMITS`, `LOOKUP_LIMIT`, `normalizeUserCode`, `suggestedName`. The routes are `src/api/device-auth.ts` ([the API technical document](api-technical.md#server-routes)). |
| `src/auth/ws-registry.ts` | `WsRegistry`, `AUTH_ENDED_CLOSE`, `CREDENTIAL_SWEEP_MS`, and the `CredentialCheck` type. |
| `src/auth/scope.ts` | `scopeMiddleware`, `checkRoutesRegistered`, `UnregisteredRouteError`, `isApiPath`, and `noRoute`. |

`createApp` in `src/app.ts` ([the server technical document](server-technical.md#the-http-app)) installs, for every request in this order: the security headers, `requestGuard` (when the app has `guard`), `principalMiddleware(resolve)`, `scopeMiddleware(operationResolver(operations))`, `originGuard` (when the app has `guard`), then the route. A WebSocket upgrade is a GET request and goes through the same middlewares. `startServer` builds the TCP app with `guard` and `authResolver`; the admin socket's app has neither guard nor Better Auth's resolver, because its file mode is its authentication ([the admin CLI technical document](admin-cli-technical.md)).

1. `requestGuard` reads `Host` with `hostnameOf` (lower case, no port, no IPv6 brackets, no trailing dot) and refuses it `forbidden` unless `AllowedHosts.allows` it: a DNS-rebinding guard on every request, `/healthz` included. It then works out the client and stores it as `c.var.client`:
   - `ip`: the socket's remote address (`::ffff:` stripped). When the socket is a trusted proxy (`BOARDYARD_TRUSTED_PROXY`), `clientAddress` walks `X-Forwarded-For` from the right and takes the first address that is not a trusted proxy.
   - `tls`: true only when a trusted proxy sends `X-Forwarded-Proto: https`.
   - `forwardedIgnored`: true when the request carried one of the proxy headers below and the socket is not a trusted proxy, so they were dropped; the Authorize page shows it next to the address.
   - `headers`: a copy of the request's headers without `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`, `X-Real-IP` and `Forwarded`, and with `x-boardyard-client-ip` set to `ip` (whatever the client sent in it is replaced). Better Auth only ever sees these headers; its `ipAddressHeaders` is `["x-boardyard-client-ip"]`, so the session's `ip_address` is the address the server saw.
2. `principalMiddleware` calls the resolver with the raw `Request` and `c.var.client` and stores the result as `c.var.principal`, or `null` without valid credentials. When the principal carries `setCookies` (a session Better Auth extended while reading it), they are appended to the response.
3. `scopeMiddleware` looks the request up with `findOperation(method, path, transport)`, where `transport` is `ws` when `Upgrade` is `websocket` (any case). `HEAD` resolves like `GET`.
   - No entry, and the path is an API path (`/api`, anything under `/api/`, or `/healthz`, `isApiPath`): `not_found`, whatever handler might exist, so the check fails closed. Better Auth's routes live under `/api/v1/auth/`, so the ones the registry does not list (sign-up among them) are `not_found` too. Outside the API the request goes on to the web UI's pages, which `webUi` serves on the TCP port ([the server technical document](server-technical.md#the-web-ui)).
   - An entry: stored as `c.var.operation`. A `public` route runs with no principal. Any other route needs a principal (`unauthorized` otherwise; with a different message when an `Authorization` header was sent) whose `scopes` contain the route's scope (`forbidden` otherwise).
4. `originGuard` is the CSRF protection: a public POST (sign-in, first run), and a request of a `session` principal that is a mutation (any method but GET, HEAD and OPTIONS) or a WebSocket upgrade, needs an `Origin` that `sameOrigin` matches with `Host`: same host and port, the port compared with the origin's scheme default (`http://boardyard.local` matches `Host: boardyard.local:80`). `null` and schemes other than `http` and `https` never match. Token requests need no `Origin`: browsers never send a Bearer header on their own. The two public POSTs of a sign-in through the browser, `startDeviceAuth` and `pollDeviceAuth` (`CLI_POSTS`), need none when they carry none, since `by` sends them and they read no cookie; with an `Origin` that is not the server's they are refused like any public POST, so a page on another site cannot start sign-ins from the owner's browser.

Handlers read the caller as `c.var.principal` and pass `principal.owner` to the lease engine, which uses it for ownership and the per-token limit ([the leases technical document](leases-technical.md#interfaces)).

### Allowed hosts

`AllowedHosts` holds `os.hostname()`, its first label, `<first label>.local`, `boardyard.local`, `localhost`, `127.0.0.1`, `::1`, every address of `os.networkInterfaces()` (zone IDs and `::ffff:` dropped), and `BOARDYARD_EXTRA_HOSTS`. A host outside the set rebuilds it, at most once per `HOSTS_REBUILD_MS` (1000 ms), so an address the machine gains later (DHCP, a new interface) is accepted without a restart. Ports are not compared here; `originGuard` compares them.

### Principals

`Principal` is `{ kind, owner, scopes, credential?, setCookies? }`:

| `kind` | Who | `owner` | `scopes` | `credential` |
|---|---|---|---|---|
| `session` | The owner's browser, by the `boardyard.session_token` cookie | `OWNER` (`{ kind: "owner", name: "owner" }`) | `agent`, `owner` (`SESSION_SCOPES`) | `{ kind: "session", id: <session row ID> }` |
| `token` | An agent, by `Authorization: Bearer <key>` | `{ kind: "token", name: <the key's name> }` | `agent` (`TOKEN_SCOPES`) | `{ kind: "token", id: <apikey row ID> }` |
| `admin-socket` | `boardyard admin` (`ADMIN_SOCKET_PRINCIPAL`, `adminSocketResolver`) | `OWNER` | `owner` | none |

A token's leases belong to its name, so names are unique (below). The owner has no lease limit; tokens are held to `leaseLimitPerToken`.

`PrincipalResolver` is `(request, client?) => Principal | null | Promise<Principal | null>`. `startServer` takes one as `options.resolve` in place of `authResolver`, which the tests of other features use to inject principals; the request guard and the account routes stay. `nobodyResolver` resolves nobody; `boardyard openapi` builds its app with it.

### Better Auth

`createAuth({ db, secret, logger })` builds Better Auth 1.7 on the server's Drizzle handle (`drizzleAdapter`, provider `sqlite`, the tables `user`, `session`, `account`, `verification` and `apikey` of `src/db/schema.ts`). The settings plan KTD13 fixes:

| Setting | Value | Why |
|---|---|---|
| `basePath` | `/api/v1/auth` (`AUTH_BASE_PATH`) | Every route stays under the API base path and the fail-closed scope check. |
| `baseURL` | `http://boardyard.local` | The farm answers to many names; trusted origins come from each request instead. |
| `trustedOrigins` | the request's `Origin` when `sameOrigin` matches it with `Host` | The guard has already checked `Host`. |
| `emailAndPassword` | enabled, `autoSignIn`, passwords 8 to 128 characters (`PASSWORD_MIN_LENGTH`, `PASSWORD_MAX_LENGTH`) | Single owner, no email. |
| `session.expiresIn` | 30 days (`SESSION_EXPIRES_IN_S`), extended once a day of use | |
| `databaseHooks.user.create.before` | `singleOwnerHook` | Registration is blocked on the server. |
| API key plugin | `rateLimit.enabled: false`, `enableSessionForAPIKeys: false`, `requireName: true`, `defaultPrefix: "by_"`, no metadata, `keyExpiration` from 0 to `TOKEN_MAX_LIFETIME_DAYS` days | The plugin's default limit (10 requests a day) would break agents; a key never becomes a session, so Better Auth's own routes stay closed to agent tokens. `TokenService` checks the expiry; the plugin's default allows 1 to 365 days. |
| `rateLimit.enabled` | false | The sign-in limit is `LoginLimiter`, keyed by the socket's address. |
| `advanced.useSecureCookies` | false | v1 serves plain HTTP; `Secure` is added per response behind TLS (`withSecureCookies`). Better Auth would otherwise mark cookies `Secure` under `NODE_ENV=production`. |
| `advanced.defaultCookieAttributes` | `httpOnly: true`, `sameSite: "lax"` | Spec, Security. |
| `advanced.cookiePrefix` | `boardyard` | The cookie is `boardyard.session_token`. |
| `advanced.ipAddress.ipAddressHeaders` | `["x-boardyard-client-ip"]` | The guard's address, never a client header. |
| `telemetry.enabled` | false | |
| `logger` | warnings and errors to the server's logger prefixed `auth: `; `Failed to validate API key` is dropped | An unknown token is answered, not logged. |

`loadAuthSecret(file)` reads `<dataDir>/auth-secret` (`config.authSecretFile`), creating it on the first start with 32 random bytes in base64url and mode `0600`, and refuses a file holding fewer than 32 characters. A new secret signs every browser out; tokens keep working, since they are stored as hashes.

### The Better Auth routes the server serves

`registerAuthRoutes` registers three Better Auth routes, each a registry entry, and hands each request to `auth.handler` with `c.var.client.headers` and the body (`forward`). The answer is rewritten: a status of 400 or more becomes the shared error format (400 and 422 `invalid_request`, 401 `unauthorized`, 403 `forbidden`, 404 `not_found`, 429 `rate_limited`, anything else `internal_error`, with Better Auth's message), `token` and `session.token` are removed from the JSON body (the cookie carries the session; JavaScript never needs it), `Secure` is appended to each `Set-Cookie` when `c.var.client.tls`, and `cache-control: no-store` is set.

| Registry ID | Route | Scope | Besides forwarding |
|---|---|---|---|
| `signIn` | `POST /api/v1/auth/sign-in/email` | public | `LoginLimiter.begin(client ip)` first; a failure waits `failureDelayMs`, a success frees its slot. An `unauthorized` answer gets the hint `Check the email and password; boardyard admin reset-password sets a new password on the server.` |
| `signOut` | `POST /api/v1/auth/sign-out` | owner | Closes the session's WebSockets (`WsRegistry.close`). |
| `getSession` | `GET /api/v1/auth/get-session` | owner | |

`resetPassword`, `POST /api/v1/admin/reset-password` (owner scope), is ours: it answers `forbidden` to any principal but `admin-socket`, calls `resetOwnerPassword` with the server's clock and closes every session's WebSockets (`closeKind("session")`).

### Agent tokens

`authResolver(auth, db)`:

- With an `Authorization` header, the request is a token request and nothing else: `bearerKey` takes the key of `Bearer <key>` (any case, one key), and `verifyBearer` calls the plugin's `verifyApiKey`, which hashes the key (SHA-256), checks `enabled` and `expires_at` (an expired key is deleted), and stamps `last_request` (with the plugin's limit off, on every request). `verifyBearer` then writes the client address to `apikey.last_ip`, only when it differs from the stored one. Another scheme, a malformed header or a key the plugin refuses resolves to null, whatever cookie comes with it. The plugin's own `x-api-key` header is not read.
- Without one, a request whose `Cookie` holds `boardyard.session_token` is looked up with `auth.api.getSession`; Better Auth's `Set-Cookie` of an extended session travels as `setCookies`.

Better Auth's API key routes (`/api-key/create`, `/list`, `/update`, `/delete`) are not served; tokens are created, listed and revoked by `TokenService` below.

### Agent token management

`TokenService` (`src/auth/tokens.ts`, plan U23), built by `startServer` with the database, Better Auth, the lease engine, the WebSocket registry and the server's clock, serves the owner's token routes (`listTokens`, `createToken`, `revokeToken`, owner scope, `src/api/tokens.ts`) through `AuthServices.tokens`:

- `list()`: every `apikey` row, oldest first, as `Token`: `id`, `name`, `start` (the first 6 characters, `by_` included), `createdAt`, `lastUsedAt` (`last_request`), `lastIp` (`last_ip`), `expiresAt`, and `activeLeases`, the IDs of the leases owned by `{ kind: "token", name }` that have not ended. The token itself is never stored, so never listed.
- `create({ name, expiresAt? }, servers)`: refuses a name another key has (`invalid_request`, `details.field` `name`), an `expiresAt` that is not after the server's clock or more than `TOKEN_MAX_LIFETIME_DAYS` days ahead (`details.field` `expiresAt`), and a farm without an owner account (`not_found`). It calls the plugin's server-side `auth.api.createApiKey({ body: { name, userId: <owner's ID>, expiresIn? } })` (`expiresIn` the seconds to `expiresAt`, rounded up), then writes `expires_at` to exactly the time asked for and adds it to the expiry schedule. A unique-index failure from a concurrent creation with the same name is answered like a taken name. It answers `{ token, key, servers, configCommand }`; the route sends it with `cache-control: no-store`.
- `issue({ name, expiresAt })`: what `create` does without `servers` and the command, for a sign-in through the browser; `create` calls it. `checkName(name)` and `checkExpiry(expiresAt)` throw what it would before anything is created, for the approval.
- `find(id)`: token `id` as `Token` with its active leases, or undefined.
- `replace(id, expiresAt)`: a new key for the token `id` under the same name, for a sign-in from the machine that holds it. It creates the key with the plugin under a temporary name, `~replacing-` and 12 hex digits (a token name starts with a letter or digit, so no owner's name collides), then, in one transaction, deletes the old row and gives the new row the old name. The name's leases and tickets stay; the old key's WebSockets are closed with `4401` at once (`sockets.close`), not at the next sweep; the old ID leaves the expiry schedule and the new one joins it when it has an expiry. It answers `{ token, key, replaced: { name, activeLeases } }`, or null, having created nothing, when token `id` no longer exists. When the transaction fails, or finds the old token gone, the new key is deleted again. Once the transaction committed, the new key holds the name, so what follows (closing the sockets, the schedule, reading the row back) cannot keep the key from the caller: a failure there goes to `onError` (logged as `token expiry:`), and the answer is built from what is known. `list()` leaves out keys under the temporary name, which exist for a moment during every replacement, and `start()` deletes those a crash left between the two steps.
- `revoke(id)`: for an ID with no row, `not_found`: `Token <id> was replaced by a new sign-in of by; its leases belong to the new token.` for one of the last `REMEMBERED_ENDS` tokens `replace` replaced (no reason, so not the done answer); `Token <id> has already been revoked.` with reason `token_revoked` for one of the last `REMEMBERED_ENDS` tokens that were revoked since the server started (the registry's done answer of `revokeToken`, so a client that resends after a lost answer reports success), `Token <id> has expired.` with reason `token_expired` for one that expired, and `No token <id>.` with no reason otherwise. For an existing token it ends it (below) and answers `{ token, endedLeases, cancelledTickets }`, `token` as it was before. When ending fails, nothing changed but the closed sockets, and the revocation can be sent again.

Ending a token, for revocation (`token_revoked`) and expiry (`token_expired`), is one lease engine command, `endOwner({ kind: "token", name }, by, deleteKey)` ([the leases technical document](leases-technical.md#interfaces)): in its transaction it deletes the `apikey` row, cancels the name's queued tickets (`ticket.cancelled`, `by` `token_revoked` or `token_expired`) and ends its active leases `revoked_by_user` with `by` as `end.detail` (each tunnel gets `lease.ended` after the commit and closes with `1000` and the reason). The key and the leases thus end together or, when the command fails, not at all. Then, also after a failure, every other WebSocket of the key is closed with 4401 (`WsRegistry.close`). After a failure that frame is premature, since the key was kept: the agent reconnects and is accepted, which is the safer side for an owner revoking a leaked token. For an expired token whose name another key already took, only the key is deleted, and the leases and tickets are left alone: they are the new token's.

A request of the token can be authenticated just before the token ends and reach its handler after it, while its body is still arriving. Two checks close that gap. On a server with real accounts (`startServer` without an injected `resolve`), the lease engine runs `tokenOwnerCheck` first in every `requestLease` command (`LeaseEngine.setOwnerCheck`): a token owner whose name no key has any more is refused `unauthorized` with the message of a refused token, so no lease or ticket is created after `endOwner`. A key that takes the name again in between owns what the request creates, as it owns the name's leases. `startServer` also sets `tokenExpiry` as the engine's owner expiry (`LeaseEngine.setOwnerExpiry`): the `expires_at` of the key with the token's name, null for a key without expiry, a missing key or the owner, so a long lease's `until` never passes the expiry of its token (plan U27). And `WsRegistry.track` checks the credential of a socket opened after its authentication (below), so its sockets close at once and not at the next sweep. Other requests of the token that were already running finish; none of them creates anything the token holds.

The expiry schedule: the plugin deletes an expired key when it refuses it, and deletes every expired key whenever any key is verified or created, so expiry cannot be found from the rows. `TokenService` keeps the ID, name and expiry of every key that has one, loaded by `start()` (which `startServer` calls once the lease engine and restart recovery run, before the server listens) and added by `create`. A timeout on the server's clock fires at the earliest expiry, or after `EXPIRY_CHECK_MS` (60 s) if that is sooner, so a wall clock that jumps (NTP after boot, plan KTD3) is noticed within a minute; each firing ends every token whose expiry is not after `clock.now()` and arms the next. A failure ending one token is logged as `token expiry:` and tried again `EXPIRY_CHECK_MS` later. `stop()`, at shutdown, disarms it. Tokens that expired during downtime end at `start()`, before the first request, when the wall clock is right at startup; on a Raspberry Pi without a real-time clock that lost power, the clock may start behind (plan KTD3), and then they end within a minute of the clock being set, while the plugin, which compares with the same clock, still accepts them until then.

`serverAddresses({ port, request?, hostname?, addresses? })` lists the addresses a new token's command may name, first the most likely to work: the request's origin (`https` when a trusted proxy reported TLS) unless its host is `localhost`, `127.0.0.0/8` or `::1`; `http://<first label of os.hostname()>.local` unless that is `localhost`; `http://<address>` for each IPv4 address of `os.networkInterfaces()` that is not internal, not link-local (`169.254.0.0/16`) and not on an interface named `docker*`, `br-*`, `veth*`, `virbr*`, `cni*`, `flannel*` or `podman*`. The port is added unless it is 80; duplicates are dropped. Without any, it is `http://127.0.0.1[:port]`. Over the admin socket there is no request origin. `configCommand(server, key)` is

```sh
mkdir -p ~/.config/boardyard && (umask 077 && printf 'server = "%s"\ntoken = "%s"\n' '<server>' '<key>' > ~/.config/boardyard/config.toml) && chmod 600 ~/.config/boardyard/config.toml
```

which writes the file `by` reads ([the CLI technical document](cli-technical.md)) with mode 0600, also over an existing file with a wider mode, which `by` would refuse.

`adopt(tokens)` puts tokens that a backup import wrote straight into `apikey` ([the backup technical document](backup-technical.md#import)) on the expiry schedule, as `create` does for a new token, and arms it; a token without an expiry needs nothing. The import adds a token only when no key has its name, so its leases are never another token's ([the decision](../decisions/auth.md#a-first-run-restore-does-not-sign-the-browser-in)).

### Sign-in through the browser

`DeviceAuthService` (`src/auth/device-auth.ts`), built by `startServer` with the clock and `TokenService` and reached as `AuthServices.deviceAuth`, keeps the sign-ins of `by` through the browser in memory: the device authorization flow of RFC 8628, without its wire format (every poll answer is `200` with a `status`, [the decision](../decisions/auth.md#a-sign-in-through-the-browser-answers-every-poll-with-its-status)). Its routes are in `src/api/device-auth.ts`.

- `start({ client, ip, forwardedIgnored, replaces })`: refuses `rate_limited` when the address (`limitKey`) has `DEVICE_AUTH_LIMITS.pendingPerAddress` (5) requests waiting, when `pending` (100) wait in all, and, through a `WindowLimiter`, after `startsPerMinute` (10) starts of the address in a minute. A request waits while it is `pending` or `approved` and not yet collected. It makes a `deviceCode` of 32 random bytes (base64url, 43 characters), keeps only its SHA-256, and a `userCode` of 8 letters of `USER_CODE_ALPHABET` (`BCDFGHJKLMNPQRSTVWXZ`, about 2.6 × 10¹⁰ codes), unique among the requests kept, shown as `XXXX-XXXX`. `replaces` is the token the request carried, when its principal is a `token` (`{ id, name }` of its credential); an invalid token resolves to no principal on a public route, so the sign-in is a new token's. The route answers `201` `DeviceAuthStarted` with `cache-control: no-store`.
- `poll(deviceCode)`: by the state of the request: `pending`, or `slow_down` with the interval raised by `slowDownS` (5) when the poll comes more than `pollLeewayMs` (1 s) before `interval` after the previous one; `denied`; `expired`. On the first poll of an `approved` request it creates the token, `tokens.replace(replaces.id, expiresAt)` or, without `replaces` or when that token is gone, `tokens.issue({ name, expiresAt })`, and answers `approved` with `{ key, name, expiresAt, replaced }`. A concurrent poll waits for the same creation; a failure (a name taken since, no owner) is thrown and leaves the request `approved`, so the next poll tries again. For `reissueMs` (60 s) after, a poll gets the same answer, so `pollDeviceAuth` is `resend: safe`; then the key is dropped and a poll is `not_found` (`This sign-in request's token was handed over already.`). An unknown `deviceCode` is `not_found` too.
- `lookup(userCode, ip)`: the request as `DeviceAuthRequest` for the owner, in any state; the code is read in any case, without dashes and spaces (`normalizeUserCode`). A code with no request is `not_found` and counts against `LOOKUP_LIMIT` for the address. `suggestedName` is the replaced token's name, or `suggestedName(hostname)`: `by-` and the host name's first label in lower case, other characters than letters, digits and `._-` turned into `-`, cut to 32.
- `approve(userCode, { name?, expiresAt? })`: an expired request is `invalid_request` with reason `expired`, a denied one with reason `decided`. With `replaces`, the name is the replaced token's, so `name` may be left out, and another name is refused; without, `name` is required (`Give the new token a name.`) and `tokens.checkName` refuses a taken one now. `expiresAt` left out is the replaced token's expiry (`tokens.find`), or none for a new token; `null` is none; `tokens.checkExpiry` checks it. It records the name (also as `approvedName`) and the expiry only: the token is made by the poll, so an approval nobody collects creates nothing. Approving an approved request again under the same name answers it as it is (resend rule `safe`); under another name it is `decided`.
- `deny(userCode)`: denies a pending request; a denied one is answered as it is, an approved or expired one refused as above.
- The view of `replaces` (`DeviceAuthReplaces`) adds to the name and active leases the token's `expiresAt`, `lastUsedAt` and `lastIp` (`tokens.find`), which the server recorded itself, so the page can show where the token is usually used.
- `clear()`: forgets every request. The password reset and every backup import call it, so an approval given under the old password or before the account and tokens changed creates nothing.

Every call first sweeps: a `pending` request past its `expiresAt` (`DEVICE_AUTH_EXPIRES_IN_S`, 600 s, on the monotonic clock) becomes `expired`, and an `approved` one one `interval` and `pollLeewayMs` later, so an approval given in the last seconds reaches the poll after it; and a request is forgotten `keptAfterExpiryMs` (10 minutes) after its expiry, so a late poll still learns `denied` or `expired` and only an older one is `not_found`. A restart loses every request.

The owner routes (`lookupDeviceAuth`, `approveDeviceAuth`, `denyDeviceAuth`) are owner scope, so the admin socket reaches them too: `boardyard admin` could approve a sign-in without a browser, though it has no command for it.

### First run

`registerFirstRunRoutes`:

- `GET /api/v1/first-run` (public) answers `{ needed }`, true while the `user` table is empty.
- `POST /api/v1/first-run` (public, needs a same-origin `Origin`) takes `FirstRunRequestSchema` (`email`, `password`, optional `name`, `Owner` by default) and calls `auth.api.signUpEmail` with the guard's headers and `returnHeaders`. It answers 201 `{ user: { id, email, name } }` with the session cookie, so the browser is signed in. Once an owner exists it is `forbidden` with `OWNER_EXISTS`.

Registration is blocked in three layers: Better Auth's sign-up route is not served (not in the registry); `singleOwnerHook` refuses any user creation once one exists (`APIError` 403, code `OWNER_EXISTS`), whichever call creates it; and migration `0008_single_owner.sql` adds the trigger `user_single_owner`, which aborts an insert into a non-empty `user` table with `boardyard: the owner account already exists`, so two first runs that pass the hook together still create one account. The losing request is answered `forbidden` too.

In place of `POST /api/v1/first-run`, an empty install can restore a backup: `POST /api/v1/first-run/restore/preview` and `POST /api/v1/first-run/restore` (public, same-origin `Origin`, `src/api/backup.ts`). The restore inserts the backup's `user` row and a `credential` `account` row with the backup's password hash directly, in one lease engine command that checks first that the `user` table is empty (`forbidden`, `The owner account already exists; a backup restores in place of the first run only on an empty install.`); Better Auth's hook does not run, and the trigger of migration 0008 still refuses a second row. It sets no cookie: the browser signs in with the account's email and password afterwards ([the decision](../decisions/auth.md#a-first-run-restore-does-not-sign-the-browser-in); [the backup technical document](backup-technical.md)).

### The sign-in limit

`LoginLimiter` keeps, per client address (`limitKey`: an IPv4 address as it is, an IPv6 address by its /64 prefix such as `2001:db8:1:2::/64`, because a client may change its address within its /64 at will; an IPv4-mapped address is normalized to its IPv4 address first), the monotonic times of attempts that count: attempts still running and failed ones. `begin(address)` refuses with `rate_limited` (429) when `attempts` (5) of them fall within `windowMs` (60 s), with `details.retryAfter` in seconds and the `Retry-After` header; otherwise it records the attempt. `succeeded()` removes it; `failed()` keeps it and resolves after `failureDelayMs` (1000 ms), before the failure is answered. The address is the socket's, so spoofing `X-Forwarded-For` does not reset the count; behind a trusted proxy it is the forwarded client. Addresses whose attempts all left the window are forgotten once more than 10 000 are kept. `startServer` takes `options.loginLimit` to change the defaults (tests shorten the delay). `LoginLimitOptions.what` names what was tried in the message (`sign-in attempts` by default). The lookup of a sign-in code uses another `LoginLimiter` with `LOOKUP_LIMIT` (5 wrong codes a minute, `what` `wrong codes`; `options.lookupLimit` changes it). `WindowLimiter` is the plain kind, for actions whose every use counts: `take(address)` refuses `rate_limited` with `details.retryAfter` once `limit` uses of the address (by `limitKey`) fall within `windowMs`, and delays nothing.

### Open WebSockets

`WsRegistry` tracks each open `WS /api/v1/events` and tunnel socket under its principal's credential (`track`, from the routes' `onOpen`; the returned function untracks it on close). A principal without a credential (the admin socket, a test principal) is not tracked. Once `start` gave it the check, `track` checks the credential again, so a socket whose token was revoked between the upgrade's authentication and `onOpen` is closed at once. `close(credential)` and `closeKind(kind)` close sockets with `AUTH_ENDED_CLOSE`: code `4401`, reason `The session or token that opened this socket has ended.` `startServer` starts a sweep every `CREDENTIAL_SWEEP_MS` (60 s) on the server's clock with `credentialCheck`, which keeps a session whose row exists and has not expired, and an API key whose row exists, is not disabled and has not expired; the sockets of any other credential are closed. Sign-out, the password reset, token revocation and token expiry (`TokenService`) close at once; deletion, disabling or session expiry by any other path takes up to a minute. Shutdown stops the sweep.

### Resetting the password

`resetOwnerPassword(db, password, now)` hashes the password with Better Auth's `hashPassword` (scrypt), then, in one transaction, sets it on the owner's `credential` account (creating the row if there is none) and deletes every session of the owner. It answers `{ email, sessionsEnded }`, or throws `not_found` (`No owner account exists yet.`) without an owner. It works on the database alone, so `boardyard admin reset-password` runs it directly when no server answers ([the admin CLI technical document](admin-cli-technical.md#reset-password)).

### The startup check

`createApp` ends with `checkRoutesRegistered(app.routes, operations)`: every route Hono registered (middleware, method `ALL`, aside) must be in `operations` with the same method and the same path in Hono syntax. Otherwise it throws `UnregisteredRouteError`, whose `routes` lists them as `<METHOD> <path>`, and the server does not start.

## Interfaces

| Function | What it does |
|---|---|
| `requestGuard({ hosts, trustedProxies })` | Hono middleware: the Host check and `c.var.client`. |
| `originGuard()` | Hono middleware: the Origin check, after the scope check. |
| `principalMiddleware(resolve)` | Hono middleware: `c.var.principal = await resolve(c.req.raw, c.var.client)`, and the principal's `setCookies` on the response, through `withSecureCookies`, so a session Better Auth extends keeps `Secure` behind a TLS proxy. |
| `scopeMiddleware(findOperation)` | Hono middleware: the scope check above. |
| `authResolver(auth, db)` | The TCP port's resolver: a Bearer token, else the session cookie. |
| `verifyBearer(auth, db, key, clientIp)` | A token's principal, or null. |
| `credentialCheck(db, now)` | Whether a credential still holds, for the sweep. |
| `resetOwnerPassword(db, password, now)` | The password reset. |
| `loadAuthSecret(file)` | Better Auth's secret, created on first use. |
| `checkRoutesRegistered(routes, operations)` | The startup check. |
| `noRoute(method, path)` | The `not_found` error of a path no route serves. |

## Configuration

| Variable | `Config` field | Effect |
|---|---|---|
| `BOARDYARD_EXTRA_HOSTS` | `extraHosts` | Comma-separated host names or IP addresses added to the allowed hosts; lower-cased, a trailing dot dropped. A port, a scheme or another character is a `ConfigError`. |
| `BOARDYARD_TRUSTED_PROXY` | `trustedProxies` | Comma-separated IP addresses of reverse proxies whose `X-Forwarded-For` and `X-Forwarded-Proto` count. Anything but an IP address is a `ConfigError`. |
| (`BOARDYARD_DATA_DIR`) | `authSecretFile` | `<dataDir>/auth-secret`. |

`BOARDYARD_INSECURE_OPEN` is no longer read; the server always requires credentials. Read by `loadConfig` in `src/config.ts` ([the server technical document](server-technical.md#configuration)).

## Failure modes

| Condition | Code | Message |
|---|---|---|
| A `Host` outside the allowed hosts | `forbidden` (403) | `This boardyard server does not answer to the host name <name>.`, hint `Reach it as boardyard.local or by its address, or add the name to BOARDYARD_EXTRA_HOSTS in the server's environment.` |
| No or an unparsable `Host` | `forbidden` (403) | `The request has no valid Host header.`, same hint |
| A public POST or a session mutation or upgrade without `Origin` | `forbidden` (403) | `This request needs an Origin header naming this server (CSRF protection).`, hint `Send it from a page this server serves; agents use a token instead of the owner's session.` |
| The same with another origin | `forbidden` (403) | `The request comes from <origin>, which is not this server (CSRF protection).`, same hint |
| No principal on a non-public route | `unauthorized` (401) | `Authentication is required.` |
| The same with an `Authorization` header (unknown, revoked, disabled or expired key, or not Bearer) | `unauthorized` (401) | `The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.`, hint `Send Authorization: Bearer <token> with a token the farm owner created for you.` |
| The principal lacks `owner` scope (an agent token on an owner route) | `forbidden` (403) | `This operation needs owner access.` |
| The principal lacks `agent` scope (the admin socket on an agent route) | `forbidden` (403) | `This operation needs agent access; the admin socket serves owner operations only.`, hint `Call it over HTTP with an agent token or an owner session.` |
| An API path with no registry entry (Better Auth's sign-up, list or change-password routes among them) | `not_found` (404) | `No route <METHOD> <path>.`, hint `GET /api/v1/openapi.json lists every route of this server.` |
| A first run after the owner exists | `forbidden` (403) | `The owner account already exists; boardyard has one account.`, hint `Sign in with the owner's email and password; boardyard admin reset-password sets a new password.` |
| A wrong email or password | `unauthorized` (401) | `Invalid email or password` (Better Auth's) |
| The sixth sign-in attempt from one address within a minute | `rate_limited` (429), `Retry-After` | `Too many sign-in attempts from <address>; try again in <n> s.` |
| A second token with a name already used | `invalid_request` (400), `details.field` `name` | `A token named <name> exists already; token names are unique.`, hint `Choose another name, or revoke the old token first (DELETE /api/v1/tokens/<id>).` |
| A token name that is not 1 to 32 letters, digits and `._-` starting with a letter or digit | `invalid_request` (400) | The validation message `Not a token name: 1 to 32 letters, digits and ._-, starting with a letter or digit, e.g. laptop-claude.` |
| `expiresAt` not after the server's clock | `invalid_request` (400), `details.field` `expiresAt` | `expiresAt must be in the future; the server's time is <time>.` |
| `expiresAt` more than 3653 days ahead | `invalid_request` (400), `details.field` `expiresAt` | `expiresAt may be at most 3653 days ahead; leave it out for a token that does not expire.` |
| A token created before the owner account exists (the admin socket) | `not_found` (404) | `No owner account exists yet.`, hint `Create it with POST /api/v1/first-run (docs/features/auth-user.md, First run); tokens belong to it.` |
| Revoking a token the server does not know | `not_found` (404) | `No token <id>.`, hint `GET /api/v1/tokens lists the tokens; a revoked token no longer exists.` |
| Revoking a token that was revoked, or expired, since the server started | `not_found` (404), reason `token_revoked` or `token_expired` | `Token <id> has already been revoked.` or `Token <id> has expired.`, hint `Its leases and tickets have ended; GET /api/v1/tokens lists the tokens left.` |
| A lease request of a token that ended after the request was authenticated | `unauthorized` (401) | `The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.` |
| A token request without a session (or with an agent token) | `unauthorized` (401) / `forbidden` (403) | As for every owner route |
| A password reset by anything but the admin socket | `forbidden` (403) | `Only boardyard admin on the server's machine can reset the password.`, hint `Run boardyard admin reset-password where the server runs (docker exec -it boardyard …).` |
| A password reset with no account | `not_found` (404) | `No owner account exists yet.`, hint `Create it with POST /api/v1/first-run (docs/features/auth-user.md, First run); a password reset needs an account.` |
| A sign-in start with five requests of the address waiting | `rate_limited` (429) | `5 sign-in requests from <address> are already waiting for the owner.`, hint `Approve or deny them in the farm's web UI (/authorize), or wait until they expire (10 minutes).` |
| A sign-in start with a hundred requests waiting | `rate_limited` (429) | `100 sign-in requests are already waiting for the owner.`, hint `Try again in a few minutes.` |
| The eleventh sign-in start of an address within a minute | `rate_limited` (429) | `Too many sign-in requests from <address>; try again in <n> s.` |
| A poll with a device code the server does not know (expired long ago, collected, or before a restart) | `not_found` (404) | `The farm does not know this sign-in request: it expired, was already used, or the server restarted.`, hint `Run by login again.` |
| A poll a minute after the token was handed over | `not_found` (404) | `This sign-in request's token was handed over already.`, hint `Run by login again for a new one.` |
| A code with no request (lookup, approve, deny) | `not_found` (404) | `No sign-in request has this code.`, hint `Check the code by shows in the terminal; it expires after 10 minutes, and then by login starts again.` |
| The sixth wrong code from one address within a minute | `rate_limited` (429) | `Too many wrong codes from <address>; try again in <n> s.` |
| Approving or denying a request that expired, or has the other decision (or an approval under another name) | `invalid_request` (400), reason `expired` or `decided` | `This sign-in request has expired; run by login again.`, `This sign-in request was denied already.`, `This sign-in request was approved already.` |
| Approving a new token's sign-in without a name | `invalid_request` (400), `details.field` `name` | `Give the new token a name.` |
| Approving a replacing sign-in under another name | `invalid_request` (400), `details.field` `name` | `This sign-in replaces the token <name>, so the new token keeps that name.` |
| Revoking a token a sign-in replaced | `not_found` (404) | `Token <id> was replaced by a new sign-in of by; its leases belong to the new token.`, hint `GET /api/v1/tokens lists the tokens; revoke the new one to end its leases.` |
| A route missing from the registry | does not start | `Routes missing from the operation registry (OPERATIONS in packages/shared/src/operations.ts): <METHOD> <path>, …. Register each route there with its scope first (plan KTD13).` |

A refused WebSocket upgrade gets the status and the `X-Boardyard-Error` header ([the API technical document](api-technical.md#failure-modes)). The bodies are the shared error format.

## Tests

| Test file | What it covers |
|---|---|
| `packages/server/test/auth/first-run.test.ts` | On an empty install first run creates the account and signs in (an HttpOnly, SameSite=Lax cookie without Secure; `get-session` works and holds no token; `needed` turns false); after setup a second first run is `forbidden`, Better Auth's sign-up route is `not_found`, `auth.api.signUpEmail` is refused by the hook and a direct insert by the trigger; three racing first runs create one account; a foreign, missing or other-port `Origin` and a `Host` outside the list are refused, `/healthz` included; a name from `BOARDYARD_EXTRA_HOSTS` with its port works; an `/events` upgrade with a foreign `Host` or a session without a same-origin `Origin` is refused. |
| `packages/server/test/auth/login.test.ts` | Sign-in sets the cookie without a token in the body; a session older than Better Auth's `updateAge` is extended on its next use behind a trusted TLS proxy with `Secure` kept; a wrong password is `unauthorized` with the sign-in hint; the sixth failed attempt in a minute is `rate_limited` with `Retry-After` although each spoofs another `X-Forwarded-For`, and the right password is refused too; successes free their slots and a failure waits the delay; behind a trusted proxy the forwarded address is counted and `Secure` is added for `X-Forwarded-Proto: https`; sign-in needs a same-origin `Origin`; a session mutation without or with a foreign `Origin` is refused, a read is not; sign-out stops the cookie and closes the session's `/events` socket with 4401. |
| `packages/server/test/auth/bearer.test.ts` | A token (prefix `by_`, stored hashed, per-key limit off) reaches an agent route and records `last_request` and `last_ip`; a token's lease belongs to its name; no credentials is 401 in the spec's error format, an unknown token gets the "not accepted" message, `x-api-key` and `Basic` are not read; 30 requests in a row with one token, three times the plugin's default limit of 10, all succeed; a token cannot be created through `POST /api/v1/tokens` without a session (even naming the user ID), with an agent token, or with a foreign `Origin`; a duplicate name is refused; an `/events` socket opened with a token closes with 4401 once the key is disabled and the sweep runs. |
| `packages/server/test/auth/scope.test.ts` | A valid agent token is `forbidden` on every owner route of the registry; every non-public route answers 401 without credentials while the version, health and first-run status answer; the owner's session reaches agent and owner routes; Better Auth routes outside the registry are `not_found`; the password reset refuses the owner's session. |
| `packages/server/test/api/tokens.test.ts` | [The API technical document](api-technical.md#tests): creation (also concurrent, and over the admin socket), the list, revocation with a lease, a ticket, an `/events` socket and a tunnel, its done answer, a failed revocation, the owner check, expiry live, after a failure, with a successor and across a restart, `serverAddresses` and `configCommand`. |
| `packages/server/test/auth/device-auth.test.ts` | On real accounts and a fake clock: the token handed over on the first poll after the approval and again within a minute, then `not_found`, with one token made; the lookup in any case without the dash, with the client, address and `suggestedName`; `slow_down` with its leeway and the remembered interval; `denied`, `expired` after 10 minutes and forgotten 10 minutes later; an approval that expired before its poll creates nothing; a taken name refused at the approval; a replacing sign-in: the old key works until the hand-over, then is refused, its `/events` socket closes with `4401`, the lease stays with the new key, another name is refused, and the old ID's revocation says it was replaced; a token revoked before the poll gives a new token of the name; no `Origin` needed by the start, a foreign one refused, the owner routes refused without a session, to an agent token and without `Origin`; the socket's address with `forwardedIgnored`; five waiting requests per address and five wrong codes a minute; a password reset drops the requests. Edges: the replaced token's expiry kept, or dropped with `null`; a new token's approval without a name; the other decision refused and the same one answered again; an approval two seconds before the expiry still collected; two polls at once give one token; a backup import drops the requests; a key under `~replacing-` not listed and deleted by `start()`. On the service alone: ten starts a minute per address, and the hundred waiting from every address. `suggestedName` and `normalizeUserCode`. |
| `packages/server/test/auth/ws-registry.test.ts` | A socket tracked after its credential ended is closed at once once the registry has its check, and not before; a valid credential's socket stays tracked. |
| `packages/server/test/auth/rate-limit.test.ts` | `WindowLimiter`: every use counts, another address is not limited, the window frees them. `limitKey` for IPv4, compressed and full IPv6, an embedded IPv4 address and an IPv4-mapped one; a sixth attempt from another address of the same IPv6 /64 is refused, another /64 is not, and the window frees the slots. |
| `packages/server/test/auth/request-guard.test.ts` | `hostnameOf`, `sameOrigin` with default ports, `clientAddress` behind trusted and untrusted peers, and `AllowedHosts` with its rebuild throttle. |
| `packages/server/test/auth/principal.test.ts` | `unauthorized` for a resolver that returns null, while `/healthz` still answers, and the message for a refused token; `forbidden` for an agent route on the admin socket principal and for an owner route without owner scope; an API path missing from the registry is `not_found` although a handler exists; the startup check; two principals injected through one resolver get separate leases and `lease_not_owned` on each other's, and an unknown one `unauthorized`; the per-token limit counted per principal. |
| `packages/server/test/admin/reset-password.test.ts` | [The admin CLI technical document](admin-cli-technical.md#tests). |

On the Raspberry Pi 4 of the hardware checklist (2026-12-03, on a copy of a farm's data, which migrations `0007` and `0008` brought to accounts), the server started without `BOARDYARD_INSECURE_OPEN` and created `auth-secret` with mode `0600`; `GET /api/v1/boards` without credentials answered 401; first run created the account with an `HttpOnly`, `SameSite=Lax` cookie and a second one was refused; a token (`by_…`) got 403 on `GET /api/v1/status`; `by boards` exited 1 with `Authentication is required.` without the token and listed the boards with it; `by exec --board c3-6a7b8c -- esptool --port '$BY_PORT' chip-id` with the token leased the ESP32-C3, read its MAC through the tunnel and released the lease, which belonged to the token's name. `boardyard admin reset-password` with the password on stdin closed the session's `/events` socket with 4401, the old cookie and the old password got 401, the new password 200, and the token kept working. From another machine on the LAN, the Pi's IP address, `<host name>.local`, `<host name>` and `boardyard.local` were allowed as `Host` and `evil.example` refused; a sign-in with a foreign `Origin` got 403; six failed sign-ins in a row, each with another `X-Forwarded-For`, got 401 five times and then 429 naming that machine's own address, with `Retry-After`; a token request from it set `last_ip` to that address. The image built from this tree passed the container smoke test, and with `--network host` allowed the same host names. Deleting a token's row with Python's `sqlite3` in the image (the interim procedure before plan U23's revocation) made the next request 401 and closed its `/events` socket with 4401 after 22 s. On the same Pi (2026-12-03, this tree on a copy of a farm's data, the request made from another machine on the LAN), `POST /api/v1/tokens` answered `servers` `http://<LAN address>:8080` (the request's origin, which was also its LAN address) and `http://<host name>.local:8080`; its `configCommand`, run in an empty home directory, wrote `config.toml` with mode `600`, and `by acquire --board c3-6a7b8c` and `by attach` used it, with esptool reading the ESP32-C3's MAC through the tunnel. The token list showed the lease, the last use and the client address. Revoking the token ended `by attach` with `Lease <id> has ended. (revoked_by_user)`, an `/events` socket of the token got `lease.ended` (detail `token_revoked`) and closed with 4401 at once, the token's next request got 401, a second revocation answered `Token <id> has already been revoked.` (reason `token_revoked`), and the board went through its full cleanup.

The tests of other features run a server whose resolver returns `TEST_PRINCIPAL` (`packages/server/test/helpers.ts`), a token named `development` with agent and owner scope; `startTestServer({ realAuth: true })` keeps Better Auth.

## See also

- [Authentication](auth-user.md), the user document.
- [The admin CLI technical document](admin-cli-technical.md): the admin socket principal and `reset-password`.
- [The API technical document](api-technical.md#the-operation-registry): the registry and its scopes.
- [The server technical document](server-technical.md#accounts-and-api-keys): the auth tables.
