# Authentication

Who may call the boardyard server, and with which rights. The farm has one account, the owner's, created once on a fresh install (first run); agents use API tokens the owner creates. Everything but the health check, the version, first run and sign-in needs one or the other.

## First run: creating the owner account

On a fresh install the user table is empty, and the owner creates the account with one request. Open the farm in a browser (`http://boardyard.local`): every page goes to the account creation screen, which sends it ([the web UI](web-ui-user.md#creating-the-owner-account)). Without a browser, `curl` sends the same request:

```bash
curl -i http://boardyard.local/api/v1/first-run \
  -H 'content-type: application/json' -H 'origin: http://boardyard.local' \
  -d '{"email":"me@example.com","password":"at least 8 characters"}'
```

It answers `201` with the account and the session cookie `boardyard.session_token`, so the browser is signed in. `GET /api/v1/first-run` says whether this is still needed (`{"needed": true}`).

Moving a farm, the owner can restore a backup of the old one instead: its account, with the same email and password, comes with it, and the browser then signs in with them ([the backup document](backup-user.md#restoring-a-new-install)).

There is one account. Once it exists, the server refuses to create another, whatever asks: a second first run gets `403` with `The owner account already exists; boardyard has one account.`, and there is no sign-up route.

## Signing in

`POST /api/v1/auth/sign-in/email` with `{"email", "password"}` signs the owner in; the web UI's sign-in screen sends it ([the web UI](web-ui-user.md#signing-in-and-out)). The session lasts 30 days and extends itself while you use it. `POST /api/v1/auth/sign-out` ends it.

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

### Creating a token

The owner creates a token in the web UI: **Tokens**, **New token** shows the token once, with the command that saves it for `by` on the agent's machine ([the web UI](web-ui-user.md#tokens)). The same route works with the session cookie, for example the one `curl -i` printed at first run:

```bash
curl http://boardyard.local/api/v1/tokens \
  -H 'content-type: application/json' -H 'origin: http://boardyard.local' \
  -H 'cookie: boardyard.session_token=<value from sign-in>' \
  -d '{"name":"laptop-claude","expiresAt":"2027-06-30T00:00:00Z"}'
```

- `name` is the client's name: 1 to 32 letters, digits, `.`, `_` and `-`, starting with a letter or digit. Another token with that name gets `400` `A token named laptop-claude exists already; token names are unique.`
- `expiresAt` is optional: the time the token stops working, in the future and at most 3653 days (about ten years) ahead. Without it the token never expires.

The answer (`201`) is the only one that ever holds the token:

```json
{
  "token": { "id": "…", "name": "laptop-claude", "start": "by_AbC", "createdAt": "…", "lastUsedAt": null, "lastIp": null, "expiresAt": "2027-06-30T00:00:00.000Z", "activeLeases": [] },
  "key": "by_…",
  "servers": ["http://boardyard.local", "http://farm-pi.local", "http://192.168.1.20"],
  "configCommand": "mkdir -p ~/.config/boardyard && (umask 077 && printf …) && chmod 600 ~/.config/boardyard/config.toml"
}
```

`key` is the token. Paste `configCommand` into a shell on the agent's machine: it writes the server address, the token and the farm's ID ([below](#the-farms-id)) to `~/.config/boardyard/config.toml`, readable only by you, where `by` finds them. `servers` lists the addresses the server found for itself, the one the command uses first: the address you reached it by (unless it is `localhost` or `127.0.0.1`), then `http://<host name>.local` and its LAN IPv4 addresses, each with the port unless it is 80. If the agent reaches the farm another way, edit `server` in the file.

### Signing in a client through the browser

A client can also get its token without anyone copying it: the client asks the farm for a sign-in, shows a short code, and the owner approves it in the web UI. This is the device authorization flow of RFC 8628, as `gh auth login` uses it, and what `by login` does ([the CLI](cli-user.md#sign-in-with-by-login)).

1. The client sends `POST /api/v1/device-auth` with what it says about itself, and gets a `userCode` such as `WDJB-MJHT` and a secret `deviceCode`:

   ```bash
   curl http://boardyard.local/api/v1/device-auth \
     -H 'content-type: application/json' \
     -d '{"client":{"hostname":"laptop","version":"0.3.0","platform":"darwin"}}'
   ```

   ```json
   { "deviceCode": "…", "userCode": "WDJB-MJHT", "verificationPath": "/authorize", "expiresIn": 600, "interval": 5, "replaces": null }
   ```

2. The client shows the code and the page `http://boardyard.local/authorize`. The link never carries the code, so a link someone sends you approves nothing on its own.
3. The owner opens the page, signs in if needed, and types the code. The page shows who asks ([the web UI](web-ui-user.md#signing-in-by)):
   - checked by the farm: the address the request came from, when it was made, how long the code stays valid, and the token it replaces, if any;
   - said by the client, which the farm cannot check: the machine's name, its platform and the client's version.

   The owner compares the code with the one in the terminal, names the token (by default `by-` and the machine's name), may set an expiry, and clicks **Authorize** or **Deny**. Through the API the approval is `POST /api/v1/device-auth/approve` with `{"userCode", "name", "expiresAt"}` (`expiresAt` optional, `null` for none). Sending the same decision again, after a lost answer, gets the same answer; the other decision is refused.
4. The client polls `POST /api/v1/device-auth/token` with `{"deviceCode": "…"}` every `interval` seconds. The answer is `{"status": "pending"}` until the owner decides, then:
   - `{"status": "approved", "key": "by_…", "name": "by-laptop", "expiresAt": null, "replaced": null}`: the token is created by this poll, not before, so an approval the client never collects creates nothing;
   - `{"status": "denied"}` or, ten minutes after the start, `{"status": "expired"}`. An approval given in the last seconds still reaches the poll that follows it.
   - `409` `sign_in_failed` when the farm approved the sign-in but could not create the token, with `The farm approved the sign-in but could not create the token: <why>.` and a `reason`: `name_taken` when another token took the approved name since (`another token is named by-laptop now`; the owner names it differently in a new sign-in, or revokes the other token), or `expiry_passed` when the approved expiry passed before the poll (below). A client tells the two apart by `reason`, without reading the message.

   A poll that comes more than a second before its interval gets `{"status": "slow_down", "interval": 10}`, and the client waits five seconds more from then on. A lost answer can be fetched again: the same `deviceCode` gets the same token for a minute, and after that `404`.

The code is valid for ten minutes and used once. The farm keeps requests in memory only: a restart of the server, a password reset or a backup import drops them, and their polls answer `404` `The farm does not know this sign-in request: it expired, was already used, or the server restarted.`, hint `Run by login again.` One address may have five requests waiting and start ten a minute; the farm holds at most a hundred. A sixth code that does not match, entered from one address within a minute, gets `429` until the minute is over.

**A new sign-in from a machine that has a token.** When the start request carries a valid token (`Authorization: Bearer by_…`), the sign-in replaces that token: its answer and the page name it with its active leases, its expiry, and the address and time the farm last saw it used before this sign-in (the start request itself, which carries the token, does not count), and the page marks that address when it is not the one the sign-in comes from, since a sign-in started with a stolen token would replace the token of the machine it was stolen from. The mark is a hint, not proof: whoever holds the token can use it once from their own address before starting the sign-in, and then nothing is marked. The new token keeps the name, so the approval needs none, and keeps the old token's expiry unless the approval sets another (or `null`, none). To renew a token about to expire, set a later date: the page says so when the kept date is less than a week away. When the kept date passes before the client collects the token, nothing is made: the poll answers `409` `sign_in_failed`, reason `expiry_passed`, `The farm approved the sign-in but could not create the token: the token was to stop working at <time>, which has passed.` once, then `expired`. When the client collects the new token, the old one stops working at once (`401`), its open event streams and tunnels close with `4401`, and its leases and queued tickets stay: they belong to the name, now the new token's. A `by run` or `by exec` still running with the old token loses its tunnel and cannot release its lease; release it with the new token (`by release`) or let its idle timeout end it. Revoking the old token's ID afterwards answers `404` `Token <id> was replaced by a new sign-in of by; its leases belong to the new token.`

### Listing tokens

`GET /api/v1/tokens` (with the session cookie) lists every token, oldest first: `name`, `start` (the first characters of the token, to tell them apart), `createdAt`, `lastUsedAt` and `lastIp` (the last accepted request and the address it came from), `expiresAt`, and `activeLeases` (the IDs of its leases that have not ended). The token itself is never shown again; a lost token is replaced by revoking it and creating a new one.

### Revoking a token

```bash
curl -X DELETE http://boardyard.local/api/v1/tokens/<id> \
  -H 'origin: http://boardyard.local' -H 'cookie: boardyard.session_token=<value from sign-in>'
```

From that moment the token is refused (`401`), a request of it that was still arriving gets no lease or ticket, and:

- its leases end with reason `revoked_by_user` and detail `token_revoked`; a tunnel on one of them (for example a running `by attach`) gets the end and closes, and the boards go to cleanup;
- its waiting tickets are cancelled (`ticket_cancelled`, reason `token_revoked`);
- its open event streams close with code `4401` (`The session or token that opened this socket has ended.`).

The answer lists the token as it was, `endedLeases` and `cancelledTickets`. The token is gone from the list, and its name is free for a new token. Revoking it again answers `404` `Token <id> has already been revoked.` (reason `token_revoked`), which means the first revocation worked; the server remembers the last 1000 revocations until it restarts. Any other ID, including one revoked before a restart, answers `No token <id>.`

### A token revoking itself

A token can revoke itself, which is what `by logout` does ([the CLI](cli-user.md#sign-out-with-by-logout)):

```bash
curl -X DELETE http://boardyard.local/api/v1/token -H 'authorization: Bearer by_…'
```

It answers like the owner's revocation, `{ token, endedLeases, cancelledTickets }`, and ends the token the same way, its WebSockets with `4401` included. While the token holds an active lease or a queued ticket, it refuses with `409` `token_in_use`, `The token by-laptop holds 1 active lease (lease_…) and 1 queued ticket (ticket_…).`, the IDs in `details.leases` and `details.tickets`, and changes nothing; `?force=true` ends them as the owner's revocation does (`revoked_by_user`, `token_revoked`). A repeat after it worked answers `401`, since the token is gone. Only an agent token can revoke itself this way: the owner's session and the admin socket get `403` `Only an agent token can sign itself out; the owner revokes tokens in the web UI (Tokens).`

### When a token expires

At its `expiresAt` the token is refused and ends exactly like a revoked one, with `token_expired` in place of `token_revoked` (the lease's `end.detail`, the ticket's `reason`). A token that expired while the server was down ends when the server starts again, before it accepts requests, provided the server's clock is right at that moment. A Raspberry Pi without a battery-backed clock may start with its clock behind after a power loss; the token then keeps working until the clock is set (by NTP) and ends within a minute after that.

A request without credentials gets `401` `Authentication is required.`; a token the server does not know (mistyped, revoked, expired) gets `401` `The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.`

An open event stream (`WS /api/v1/events`) or tunnel closes with code `4401` at once when the session that opened it signs out or is reset or its token is revoked, and at the expiry of its token.

## The names the farm answers to

To stop a web page on another site from reaching the farm through a host name it controls (DNS rebinding), the server answers only requests addressed to one of its own names: its host name and `<hostname>.local`, `boardyard.local`, `localhost`, and its IP addresses. Any other `Host` gets `403`:

```text
This boardyard server does not answer to the host name boardyard.lan.
```

with the hint to add it. Add more names, separated by commas, in `BOARDYARD_EXTRA_HOSTS`, for example in `.env` next to the compose file:

```bash
BOARDYARD_EXTRA_HOSTS=boardyard.lan,farm.home
```

### The farm's ID

The farm makes a key of its own on the first start (`farm-key` in the data directory, mode `0600`) and is named by it: `GET /api/version` answers `"farm": {"id": "farm_…", "publicKey": "…"}`. `by login` and the command a new token comes with save that ID beside the token, and `by` then sends the token to another of the farm's addresses (its IP address instead of `boardyard.local`, say) only after the server there signed a fresh challenge with the farm's key ([the CLI](cli-user.md#which-farm-a-token-belongs-to)). The ID is not a secret; the key is. A new data directory without the old `farm-key`, a restore of a backup included, is a new farm with a new ID: sign in again with `by login`.

## Behind a reverse proxy

The server counts sign-in attempts, and shows the address of a sign-in of a client through the browser, by the address that connects to it. Behind a reverse proxy (for example Caddy serving HTTPS; the farm itself serves plain HTTP) that would be the proxy's, so list the proxy's IP address in `BOARDYARD_TRUSTED_PROXY`; the server then believes its `X-Forwarded-For` and `X-Forwarded-Proto`, and marks the session cookie `Secure` when the proxy says the browser used HTTPS. From anyone else those headers are ignored; the Authorize page then shows the address that connected and says that proxy headers from it were ignored, which behind an unlisted proxy is the proxy's address.

A flash uploads up to 16 MiB of image plus 64 KiB of form framing in one request, so the proxy's body limit must allow that: nginx refuses more than 1 MB unless `client_max_body_size` is raised, for example to `17m`. What `by` says when the proxy refuses an upload is in [the CLI](cli-user.md#point-by-at-the-farm).

## The owner's commands

`boardyard admin`, run where the server runs, always acts as the owner, through a socket only the server's user can open. See [the admin CLI](admin-cli-user.md).

## See also

- [Authentication: technical](auth-technical.md)
- [Server: configuration](server-user.md)
