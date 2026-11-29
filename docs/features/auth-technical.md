# Authentication: technical

How the server decides who a request comes from and whether it may call a route: the principal seam, open mode, and the scope check against the operation registry (plan U4, plan KTD13, plan R19). Accounts, sessions and API keys (Better Auth) replace open mode in plan U22, behind the same types.

## Data flow

| Module | What it holds |
|---|---|
| `src/auth/principal.ts` | `Principal`, `Scope`, `PrincipalResolver`, `OWNER`, `ADMIN_SOCKET_PRINCIPAL`, `adminSocketResolver`, and `principalMiddleware`. |
| `src/auth/open-mode.ts` | `DEVELOPMENT_PRINCIPAL`, `openModeResolver`, `OPEN_MODE_REFUSAL`, and `openModeWarning(address)`. |
| `src/auth/scope.ts` | `scopeMiddleware`, `checkRoutesRegistered`, `UnregisteredRouteError`, `isApiPath`, and `noRoute`. |

`createApp` in `src/app.ts` ([the server technical document](server-technical.md#the-http-app)) installs, for every request in this order: the security headers, `principalMiddleware(resolve)`, then `scopeMiddleware(operationResolver(operations))`, then the route. A WebSocket upgrade is a GET request and goes through the same two middlewares.

1. `principalMiddleware` calls the resolver with the raw `Request` and stores the result as `c.var.principal`: a `Principal`, or `null` when the request carries no valid credentials. It runs on every request, public routes included.
2. `scopeMiddleware` looks the request up with `findOperation(method, path, transport)`, where `transport` is `ws` when the `Upgrade` header is `websocket` (any case) and `http` otherwise. `HEAD` resolves like `GET`.
   - No entry, and the path is an API path (`/api`, anything under `/api/`, or `/healthz`, `isApiPath`): `not_found`, whatever handler might exist, so the check fails closed. Outside the API the request goes on (the web UI's paths, plan U24); today nothing serves them and the app's not-found handler answers.
   - An entry: it is stored as `c.var.operation`. A `public` route runs with no principal. Any other route needs a principal (`unauthorized` otherwise) whose `scopes` contain the route's scope (`forbidden` otherwise).

Handlers read the caller as `c.var.principal` and pass `principal.owner` to the lease engine, which uses it for ownership and the per-token limit ([the leases technical document](leases-technical.md#interfaces)).

### Principals

`Principal` is `{ kind, owner, scopes }`:

- `kind`: `development` (open mode) or `admin-socket`. Plan U22 adds `session` and `token`.
- `owner`: the shared `Owner` that owns the leases and tickets the principal creates. The per-token limit counts owners of kind `token`; the owner (`{ kind: "owner", name: "owner" }`, `OWNER`) has none.
- `scopes`: a set of `agent` and `owner`. A route's scope comes from the registry: `agent` routes accept an agent token or the owner's session, `owner` routes the owner's session or the admin socket.

| Principal | `kind` | `owner` | `scopes` | Who gets it |
|---|---|---|---|---|
| `DEVELOPMENT_PRINCIPAL` | `development` | `{ kind: "token", name: "development" }` | `agent`, `owner` | Every HTTP request in open mode (`openModeResolver`). |
| `ADMIN_SOCKET_PRINCIPAL` | `admin-socket` | `OWNER` | `owner` | Every request on the admin socket (`adminSocketResolver`, [the admin CLI technical document](admin-cli-technical.md)). |

The development principal's owner is a token, so the per-token limit applies to it in M1 ([the decision](../decisions/server.md#the-development-principal-owns-its-leases-as-a-token)). The admin socket principal has no agent scope, so agent routes are refused on the socket.

`PrincipalResolver` is `(request: Request) => Principal | null | Promise<Principal | null>`: the seam plan U22 replaces. `startServer` takes one as `options.resolve` in place of `openModeResolver`; the tests inject several principals with it.

### Open mode

`startServer` refuses to start unless the configuration has `insecureOpen` (`BOARDYARD_INSECURE_OPEN=1`, [the server technical document](server-technical.md#configuration)): it throws a `StartupError` with `OPEN_MODE_REFUSAL` before it opens the database, so a refused start writes nothing to the data directory. Once the HTTP server listens, it logs `openModeWarning(url)` at level `warn`, every start.

### The startup check

`createApp` ends with `checkRoutesRegistered(app.routes, operations)`: every route Hono registered (middleware, method `ALL`, aside) must be in `operations` with the same method and the same path in Hono syntax. Otherwise it throws `UnregisteredRouteError`, whose `routes` lists them as `<METHOD> <path>`, and the server does not start. The check covers routes the app registers; a registry entry without a route (most of plan U11 to U16 today) is allowed.

## Interfaces

| Function | What it does |
|---|---|
| `principalMiddleware(resolve)` | Hono middleware: `c.var.principal = await resolve(c.req.raw)`. |
| `scopeMiddleware(findOperation)` | Hono middleware: the scope check above, over any `FindOperation` (`operationResolver(operations)` from `@boardyard/shared`). |
| `checkRoutesRegistered(routes, operations)` | The startup check. `routes` are `{ method, path }`, as `app.routes` lists them. |
| `noRoute(method, path)` | The `not_found` error of a path no route serves, used by the scope check and the app's not-found handler. |
| `openModeWarning(address)` | The warning text for the address the server listens on. |

## Configuration

`BOARDYARD_INSECURE_OPEN`: unset (or empty) refuses to start, `1` runs open mode, anything else is a `ConfigError`. Read by `loadConfig` in `src/config.ts`.

## Failure modes

| Condition | Code | Message |
|---|---|---|
| No principal on a non-public route | `unauthorized` (401) | `Authentication is required.` Cannot happen in open mode, whose resolver never returns null. |
| The principal lacks `owner` scope on an owner route | `forbidden` (403) | `This operation needs owner access.` |
| The principal lacks `agent` scope on an agent route (the admin socket) | `forbidden` (403) | `This operation needs agent access; the admin socket serves owner operations only.`, hint `Call it over HTTP with an agent token or an owner session.` |
| An API path with no registry entry | `not_found` (404) | `No route <METHOD> <path>.`, hint `GET /api/v1/openapi.json lists every route of this server.` |
| Start without `BOARDYARD_INSECURE_OPEN=1` | exit 1 | `boardyard: This boardyard server has no authentication yet (milestone M1, development only): every client that reaches it gets agent and owner access. Set BOARDYARD_INSECURE_OPEN=1 to run it anyway on a development network.` |
| A route missing from the registry | does not start | `Routes missing from the operation registry (OPERATIONS in packages/shared/src/operations.ts): <METHOD> <path>, …. Register each route there with its scope first (plan KTD13).` |

The bodies are the shared error format ([the API technical document](api-technical.md#failure-modes)).

## Tests

| Test file | What it covers |
|---|---|
| `packages/server/test/auth/principal.test.ts` | Open mode resolves every request, with or without an `Authorization` header, to the development principal with both scopes; a request without credentials reaches `/api/v1/boards` on a running server and the startup log has exactly the warning; owner routes are reachable over HTTP in open mode; without `BOARDYARD_INSECURE_OPEN=1` `startServer` throws and `node src/main.ts` exits 1 with the refusal on stderr, and a value other than `1` is refused; `unauthorized` for a resolver that returns null, while `/healthz` still answers; `forbidden` for an agent route on the admin socket principal and for an owner route without owner scope; an API path missing from the registry is `not_found` although a handler exists; the startup check fails for a registered route missing from the registry, ignores middleware, and refuses a method the registry does not have on a known path; two principals injected through one header-based resolver get separate leases and `lease_not_owned` on each other's, and an unknown one `unauthorized`; the per-token limit counted per principal. |

A WebSocket upgrade goes through the same principal seam and scope check: `packages/server/test/api/events.test.ts` ([the API technical document](api-technical.md#tests)) opens `WS /api/v1/events` with a bearer-token resolver and has an upgrade without credentials refused with `401`.

Not covered: an upgrade refused `forbidden` for lack of scope, which no M1 principal can meet on an agent WebSocket route over TCP.

## See also

- [Authentication](auth-user.md), the user document.
- [The admin CLI technical document](admin-cli-technical.md): the admin socket principal.
- [The API technical document](api-technical.md#the-operation-registry): the registry and its scopes.
