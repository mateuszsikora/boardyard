# Authentication

Who may call the boardyard server, and with which rights. The farm has one account, the owner's, created once on a fresh install (first run); agents use API tokens the owner creates. Everything but the health check, the version, first run and sign-in needs one or the other.

## First run: creating the owner account

On a fresh install the user table is empty, and the owner creates the account with one request. There is no web UI yet (it arrives with plan U24, and will show an account creation screen sending the same request), so today `curl` does it:

```bash
curl -i http://boardyard.local/api/v1/first-run \
  -H 'content-type: application/json' -H 'origin: http://boardyard.local' \
  -d '{"email":"me@example.com","password":"at least 8 characters"}'
```

It answers `201` with the account and the session cookie `boardyard.session_token`, so the browser is signed in. `GET /api/v1/first-run` says whether this is still needed (`{"needed": true}`).

There is one account. Once it exists, the server refuses to create another, whatever asks: a second first run gets `403` with `The owner account already exists; boardyard has one account.`, and there is no sign-up route.

## Signing in

`POST /api/v1/auth/sign-in/email` with `{"email", "password"}` signs the owner in (with `curl` today; the web UI's login screen from plan U24). The session lasts 30 days and extends itself while you use it. `POST /api/v1/auth/sign-out` ends it.

- A wrong email or password is answered `401` (`Invalid email or password`), after a pause of a second.
- After five failed attempts within a minute from one address (for IPv6, from one /64 network, since a device may change its address within it; on a home network that is usually the whole LAN, so another device's failed attempts can block sign-in over IPv6 for the minute, while IPv4 still works), the server refuses sign-in from it until the minute is over: `429`, `Too many sign-in attempts from <address>; try again in <n> s.`, with a `Retry-After` header. The right password is refused too during that time.
- The session cookie is `HttpOnly` and `SameSite=Lax`, and `Secure` when you reach the farm over TLS through a proxy you trust (below).
- Changes made with the session (settings, board actions, tokens) must come from a page served by the farm itself: the browser sends an `Origin` header, and a request whose `Origin` is another site, or missing, is refused with `403` (CSRF protection).

## Forgot the password

Run on the Raspberry Pi:

```bash
docker exec -it boardyard boardyard admin reset-password
```

It asks for the new password twice, signs out every browser, and works whether the server runs or not. See [the admin CLI](admin-cli-user.md#resetting-the-owners-password).

## Agent tokens

Agents authenticate with an API token sent as `Authorization: Bearer <token>`; `by` sends it from `--token`, `BOARDYARD_TOKEN`, or `~/.config/boardyard/config.toml` ([the CLI](cli-user.md)). A token:

- starts with `by_`, and is shown once when it is created; the farm keeps only its hash;
- has a name (e.g. `laptop-claude`), unique on the farm; the leases and tickets it creates belong to that name, and other tokens get `lease_not_owned` on them;
- reaches the agent operations (boards, leases, flash, reset, power, logs, tunnels, events), and none of the owner's: an owner route answers `403` `This operation needs owner access.`;
- has no request limit per day; only the lease limit per token applies.

Until the token routes and screens exist (plan U23 and U24), the owner creates a token with the session cookie, for example the one `curl -i` printed at first run:

```bash
curl http://boardyard.local/api/v1/auth/api-key/create \
  -H 'content-type: application/json' -H 'origin: http://boardyard.local' \
  -H 'cookie: boardyard.session_token=<value from sign-in>' \
  -d '{"name":"laptop-claude"}'
```

The answer's `key` is the token. Add `"expiresIn": <seconds>` (at least one day) to make it expire.

There are no routes yet to list or revoke tokens; they arrive with plan U23, which also ends a revoked or expired token's leases. Until then a token stays valid until its `expiresIn` runs out, or forever without one, and a leaked token is deleted from the database on the Raspberry Pi, by its name:

```bash
docker exec boardyard python3 -c "import sqlite3; c = sqlite3.connect('/data/boardyard.db'); print(c.execute('DELETE FROM apikey WHERE name = ?', ('laptop-claude',)).rowcount); c.commit()"
```

It prints `1` when it deleted the token. The token is refused from the next request on, and its open event streams and tunnels close with code `4401` within a minute; its leases end on their own when idle, or at once with [`boardyard admin lease release`](admin-cli-user.md#ending-a-lease). The image has Python's `sqlite3` module but no `sqlite3` command. The name is free again afterwards, and a token's name owns its leases: a new token with the same name (the agent's new key) takes over the deleted token's active leases, while a new name leaves them to end, which `boardyard admin lease release` does at once. A request without credentials gets `401` `Authentication is required.`; a token the server does not know (mistyped, revoked, expired) gets `401` `The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.`

An open event stream (`WS /api/v1/events`) or tunnel closes with code `4401` (`The session or token that opened this socket has ended.`) when the session that opened it signs out or is reset, at once, or when its token expires (or, from plan U23, is revoked), within a minute.

## The names the farm answers to

To stop a web page on another site from reaching the farm through a host name it controls (DNS rebinding), the server answers only requests addressed to one of its own names: its host name and `<hostname>.local`, `boardyard.local`, `localhost`, and its IP addresses. Any other `Host` gets `403`:

```text
This boardyard server does not answer to the host name boardyard.lan.
```

with the hint to add it. Add more names, separated by commas, in `BOARDYARD_EXTRA_HOSTS`, for example in `.env` next to the compose file:

```bash
BOARDYARD_EXTRA_HOSTS=boardyard.lan,farm.home
```

## Behind a reverse proxy

The server counts sign-in attempts by the address that connects to it. Behind a reverse proxy (for example Caddy serving HTTPS; the farm itself serves plain HTTP) that would be the proxy's, so list the proxy's IP address in `BOARDYARD_TRUSTED_PROXY`; the server then believes its `X-Forwarded-For` and `X-Forwarded-Proto`, and marks the session cookie `Secure` when the proxy says the browser used HTTPS. From anyone else those headers are ignored.

## The owner's commands

`boardyard admin`, run where the server runs, always acts as the owner, through a socket only the server's user can open. See [the admin CLI](admin-cli-user.md).

## See also

- [Authentication: technical](auth-technical.md)
- [Server: configuration](server-user.md)
