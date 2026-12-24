# Leases, tickets and the queue

Recording starts when a board is granted and continues while the lease is active, including while its tunnel is disconnected. [Serial session logs](serial-logs-user.md)

A lease is the only way to use a board of the farm: you ask for a board by what it must be (a selector), the farm gives you one that matches, and nobody else can use it until your lease ends. When every matching board is busy, you get a ticket, a place in a queue that turns into a lease when a board frees up. This document describes the lease routes of the HTTP API; the [`by` CLI](cli-user.md) wraps them (`by acquire`, `by release`, `by run`). A lease belongs to the token that created it (by the token's name), and each token has its own lease limit; the owner's browser session leases as the owner, without a limit ([authentication](auth-user.md)).

## Ask for a board

```bash
curl -X POST http://boardyard.local/api/v1/leases -H "Authorization: Bearer $BOARDYARD_TOKEN" \
  -H 'content-type: application/json' -H 'Idempotency-Key: 6f1c0a52-9a1e-4c55-8d1e-3f0e2b8f9a10' \
  -d '{"selector": {"chip": "esp32c6", "tags": ["psram"]}, "label": "blink test"}'
```

The body takes:

| Field | Default | Meaning |
|---|---|---|
| `selector` | | What the board must be: `chip`, `family`, `tags`, `interface`, or one board by `boardId`. |
| `items` | | Instead of `selector`, up to 8 selectors to get several boards at once, all or nothing. |
| `idleTimeout` | `300` | Seconds without activity before the lease ends, from 10 to 1800. |
| `label` | | Up to 100 characters, to recognize the lease later. `GET /api/v1/boards` shows it in the `holder` of the board the lease holds, to every token, and `by boards` after the holder's name, so give parallel leases different labels; write nothing in it you would not show the rest of the farm. No control characters (a newline, a terminal escape), line separators or text direction marks: `invalid_request`, `label: must not contain control characters, line separators or text direction marks.` |
| `mode` | `normal` | `long` for a [long lease](#long-leases) that ends at `until` instead of on idleness or `maxDuration`. |
| `until` | | With `mode` `long` only, and required with it: when the long lease ends, an ISO 8601 time. |

The answer is one of:

- `201` with `{"kind": "lease", "lease": {…}}`: a board was free and is yours now. The lease has its `id`, absolute deadlines (`idleExpiresAt`, `hardExpiresAt`), and per board in `items` the board's slot, interfaces, capabilities and tags, the interface the tunnel uses, and `logCursor`, where its serial log ends now.
- `202` with `{"kind": "ticket", "ticket": {…}}`: every matching board is busy. The ticket has its `id`, `position` in the queue (1 is next), `waitingFor`, and `heartbeatExpiresAt`. `waitingFor` lists the boards that could serve it, each with its `status` and `unavailableReason`: a board that is `cleaning` after its last lease is free again in seconds, a `leased` one only when its lease ends. `unavailableReason` is null for a board you can have, also one reserved for your ticket, while the ticket waits for its other boards, and `long_lease_limit` for a free board that the owner's [limit on long leases](#long-leases) keeps from your long request. `unservedItems` lists the items (by index in `items`) that no board is left for, for example because it was unplugged: when that lasts 60 seconds, the ticket ends with `no_matching_board`.
- `409` `no_matching_board`: no board the farm can lease, not even a busy one, could serve the selector. `details` lists the families, chips, tags and interfaces of the boards that can be leased (`available`; an `efuse_writable` board only when the selector allows one) and the closest boards, so you can relax the selector, and in `unavailable` up to 3 boards that match but are `offline`, in `error`, `tainted`, `disabled`, `unreachable`, held by the owner or excluded from the pool, each with its `status`, its `unavailableReason` as `GET /api/v1/boards` gives it, and for an `offline` board `lastSeenAt`; `unavailableMore` counts those beyond the 3. A request does not wait for such a board, because it may never come back; when it is the board you need, the owner has to plug it back in or fix it. The message says so: `Board c6-8e97f7 is offline (last seen 2026-12-16T09:12:00.000Z); a request does not wait for an offline board.` for a `boardId` that names such a board, and `No board that can be leased matches the selector; 2 matching boards are offline.` (or `…; 3 matching boards cannot be leased now (2 offline, 1 in error).`) when only such boards match; the hint then stops telling you to relax the selector.
- `429` `lease_limit`: your token already holds as many leases and waiting tickets as it may (16 by default, a lease of several boards counting once): `This token holds <n> leases and <m> queued tickets; the limit is <limit>.` The request is refused even when a matching board is free, and does not wait. Agent sessions that share a token share the limit, so release only leases you took, or try again when one ends.

Send an `Idempotency-Key` (1 to 255 visible ASCII characters, such as a UUID made once per request) whenever you might send the request again, after a timeout or a dropped connection. For 10 minutes, the same key with the same body returns the same lease or ticket, as it is now, instead of a second one, even across a server restart. The same key with another body is refused: `The Idempotency-Key <key> was used for another request in the last 10 minutes; send a new key with a new request.`

A long request can also be refused `409` `long_lease_limit` or `400` `invalid_request` for its `until` ([long leases](#long-leases)).

### Name your agent session

Leases belong to the token, and every agent session on a machine signed in with `by login` uses the same token, so `GET /api/v1/leases?owner=me` lists the leases of all of them. To tell them apart, send a `Boardyard-Session` header (1 to 128 visible ASCII characters, such as a UUID made once per agent session) with the request: the lease, or the lease a ticket's grant creates, carries it as `session` (null without the header), and a lease whose `session` is not yours belongs to another session of your token, or to yours before a restart. A bad value is `400` `invalid_request`. `by` and `by mcp` send it for you ([the CLI](cli-user.md#agent-sessions)). The session only marks the lease: the token can still read, renew and release the leases of every one of its sessions.

## Wait in the queue

A ticket needs a heartbeat: `POST /api/v1/tickets/<id>/heartbeat` at least every 60 seconds (`ticketTtl`), or it expires. Each answer has the new `heartbeatExpiresAt`. When a board frees up, it goes to the oldest waiting ticket it can serve, after the board was cleaned. To learn that your ticket was granted, either:

- keep `WS /api/v1/events` open and wait for `ticket.granted` with your `ticketId` ([events](api-user.md#events)), or
- poll `GET /api/v1/tickets/<id>`: a granted ticket has `state` `granted` and its `leaseId`.

Then claim the lease by calling any lease route with that `leaseId`, such as `GET /api/v1/leases/<leaseId>`, within its `idleTimeout`. Until the claim, the ticket's heartbeat keeps the granted lease alive; after it, only activity on the lease does.

To leave the queue, `DELETE /api/v1/tickets/<id>`. If the ticket was granted in the meantime, the answer is the granted ticket with its `leaseId`: release that lease if you no longer want it.

`GET /api/v1/tickets` (`by leases` on the command line) lists your own waiting tickets with their positions. The farm owner sees every waiting ticket in the web UI's Queue page (`GET /api/v1/tickets?owner=all`) and can remove yours (`POST /api/v1/tickets/<id>/remove`); your next heartbeat then answers `ticket_cancelled` with reason `owner`. Joining the queue sends a `ticket.queued` event to you and to the owner.

A waiting ticket's `state` is `waiting`, or `starving` for a ticket of several boards that has waited `starvationTimeout` ([several boards in one lease](#several-boards-in-one-lease)). A ticket ends without a lease when it gets no heartbeat in time (state `expired`), when it was cancelled (`cancelled`), or when no board that could serve it was left for 60 seconds (`unsatisfiable`). `GET /api/v1/tickets/<id>` still shows it, with `ended.error` saying why; a heartbeat or a cancel on it answers that error: `410` `ticket_expired`, `410` `ticket_cancelled` (`reason` says by whom: `client`, `owner`, `token_revoked` or `token_expired`), or `409` `no_matching_board` with `The ticket ended: no board could serve it for 60 s.` and the `details` above, describing the boards as they are when you ask. A second cancel of your own ticket answers `ticket_cancelled` with `reason` `client`, which means your first cancel had already worked.

## Several boards in one lease

`items` asks for up to 8 boards at once, for example two ESP32-C6 boards for a test between them:

```bash
curl -X POST http://boardyard.local/api/v1/leases -H "Authorization: Bearer $BOARDYARD_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"items": [{"chip": "esp32c6"}, {"chip": "esp32c6", "tags": ["psram"]}]}'
```

Each item gets its own board, all at once or not at all: when only some are free you get a ticket, and no board is taken until all of them can be. The farm finds an assignment whenever one exists, also when the items overlap (an item for any C6 and one for a C6 with `psram`). A request the farm could never serve at once, such as three C6 boards on a farm with two, is `409` `no_matching_board` with `The farm has too few boards to serve all 3 items at once.`

The lease has one ID, one `idleTimeout` and one end. Its `items` are in the order you asked for them, each with its board, and activity on any board, through its tunnel or a lease route, keeps the whole lease alive. Flash, reset, power and the tunnel take `board` to name one of the boards. Flash, reset and power actions run one at a time per lease: one sent while another runs, also for another board, is `409` `board_busy_operation`, which names the running one (`A flash of c6-a1b2c3 is running, and a lease runs one operation at a time.`). Take boards you must flash at the same time in separate leases, which are then not granted all at once. When one board fails, the whole lease ends and `ended.boardId` names that board: `board_error`, or `board_removed` when it was unplugged.

A ticket for several boards could wait forever while single-board requests take each board as it frees up. After `starvationTimeout` (5 minutes by default, set by the owner) the ticket's `state` becomes `starving`: from then on, a free board it can use is reserved for it. A reserved board stays `free`, but `GET /api/v1/boards` shows it with `unavailableReason` `reserved` (`The board is reserved for a multi-item request that has waited too long.`), and requests for one board queue behind the ticket instead of taking it. Only the oldest starving ticket reserves boards; the next one starts reserving when it is granted or leaves the queue. A starving ticket still needs its heartbeat: when it expires or is cancelled, the boards reserved for it go to the next ticket at once.

## Keep and end a lease

| Request | What it does |
|---|---|
| `GET /api/v1/leases/<id>` | The lease now. Counts as activity. |
| `POST /api/v1/leases/<id>/renew` | Counts as activity, with no body; answers the lease with its new `idleExpiresAt`. On a long lease, `{"until": "<time>"}` moves its end. |
| `DELETE /api/v1/leases/<id>` | Releases the lease; the answer is the ended lease. |
| `GET /api/v1/leases?owner=me&active=true` | Your token's active leases, oldest first, to find a lease again after losing its ID (`label` and `session` help: other agent sessions that share the token have theirs listed too). Not activity. Without `active` it lists ended leases too; `active=false` only those. At most the newest `limit` (100 by default, up to 1000). |

Every call that names a lease counts as activity and moves `idleExpiresAt` to now plus `idleTimeout`. While a flash, reset or power action runs on one of its boards, the lease's `state` is `busy` (or `power_cycling`) and its `idleExpiresAt` is null: the idle deadline is paused and starts again, at a full `idleTimeout`, when the operation ends; `operation` names the running operation ([flash, reset and the serial log](api-user.md#flash-reset-and-the-serial-log)). A lease ends:

| `ended.reason` | When |
|---|---|
| `released` | You released it. |
| `expired_idle` | Nothing named it for `idleTimeout` seconds. |
| `expired_max` | It reached `maxDuration` (2 hours by default) after its grant, however active. Request a new one. |
| `expired_until` | A long lease reached its `until`. |
| `revoked_by_user` | The farm owner ended it, or your token ended: `end.detail` is `token_revoked` when the owner revoked the token, `token_expired` when it expired, and `hold` when the owner took the board for a manual hold. |
| `board_error` | A board failed, including when a leased simulator could not start or its process exited; `ended.boardId` names it. |
| `board_removed` | One of its boards was unplugged; `ended.boardId` names it. |
| `board_replaced` | Another board appeared in the slot of one of its boards while it was away; `ended.boardId` names the board that was replaced. |
| `server_restart` | One of its boards was not plugged in when the server started again; `ended.detail` is `board_missing` and `ended.boardId` names the board. |

## Long leases

A long lease is for a test that runs for hours or days, such as an overnight soak test: you take the board, start the test, disconnect, and come back later. Ask for it with `mode` `long` and `until`:

```bash
curl -X POST http://boardyard.local/api/v1/leases -H "Authorization: Bearer $BOARDYARD_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"selector": {"chip": "esp32c6"}, "mode": "long", "until": "2026-12-05T08:00:00Z", "label": "soak"}'
```

`by acquire --chip esp32c6 --until 2026-12-05T08:00:00Z --label soak` sends the same request, and takes a duration from now too, such as `--until 4h` ([the CLI](cli-user.md#a-long-lease-acquire---until)); so does the `acquire` tool of `by mcp` with `until` ([the MCP server](mcp-user.md#a-long-lease)).

- It is allocated like any other request: at once when a matching board is free, otherwise as a ticket in the same queue, which needs its heartbeat like any ticket. A long ticket still waiting at its `until` expires (`ticket_expired`, `reason` `until`, `The ticket expired: its until passed before a board was free.`), also when its `until` passed while the server was down: it is never granted a lease that would already be over.
- It has no idle deadline and no `maxDuration`: `idleTimeout`, `idleExpiresAt` and `hardExpiresAt` are null, and the lease ends at `until` with `expired_until`, whatever its activity. A long lease granted from a ticket still has to be claimed within its `idleTimeout`, like any granted lease; the claim ends that window.
- `until` must be in the future, at most `longLeaseMaxDuration` (7 days by default, set by the owner) after the lease is granted, and not after your token expires. Otherwise the request is `400` `invalid_request` with `details.field` `until`, for example `until may be at most 7d after the lease started: 2026-12-11T10:00:00.000Z at the latest.` or `until may not be after the token expires, at <time>.`
- `POST /api/v1/leases/<id>/renew` with `{"until": "<time>"}` moves the end, later or earlier, within the same limits counted from the grant. `until` on a lease of another mode is `400` `invalid_request`: `until can only be renewed on a long lease; this lease is mode normal.`
- The server records the serial output of the board all the time, with or without a tunnel. Come back with the same token and the lease ID, from any session: `GET /api/v1/leases?owner=me&active=true` finds it again, and the serial log reads from any time ([flash, reset and the serial log](api-user.md#flash-reset-and-the-serial-log)).
- A board's log in a long lease has its own limit, 1 GB by default, set by the owner. Past it, the oldest 16 MiB segments of the log are deleted, except the first, which holds the start of the test; the log then has a `gap` marker such as `log cap of 1000000000 bytes reached; segments 2 to 5 (67108864 bytes) deleted, the first segment kept`.
- The farm owner can cap how many boards of one chip long leases hold at once. No cap applies by default: two agents get two long leases whenever two boards are free. With a cap, a long request that only boards of chips at the cap could serve, or that needs more boards of one chip than the cap leaves (two C6 boards under a cap of one), is refused at once with `409` `long_lease_limit` (`Long leases may hold at most <n> boards of each chip at once; the limit is reached for esp32c6.`, `details.limit` and `details.chips`) instead of waiting; request a normal lease or try again later. A long ticket already waiting gets only boards of a chip that still has room, and keeps waiting while the cap leaves it none.
- The owner sees long leases highlighted in the web UI and can end one; it then ends with `revoked_by_user`.

### When the server restarts

An update, a crash or a reboot of the Raspberry Pi does not end your lease or take your place in the queue: both are stored and come back when the server starts again.

- Your lease and your ticket get at least 2 minutes after the start: `idleExpiresAt` and `heartbeatExpiresAt` are no earlier than that, so the downtime alone ends neither. Call the lease or heartbeat the ticket within those 2 minutes.
- Your board is not reset: the server finds it again by its USB slot and serial number without probing it, and the serial log of the lease marks the gap.
- A long lease keeps its `until`: it ends at that time even when the server was down then, as soon as the clock can be trusted, as below.
- `maxDuration` still counts the downtime. When only the server restarted (an update or a crash, without a reboot), your lease keeps its `hardExpiresAt` exactly, unless it was restored after a power loss and the clock has not synchronized since: then it waits for the clock again, as after the power loss. After a power loss the Raspberry Pi's clock is wrong until it synchronizes with NTP, so a lease that ran out while the server was down ends `expired_max` once the clock is synchronized, at most 15 minutes after the start. Without internet, the server then trusts its clock as it is, and the farm owner gets the notification `The system clock did not synchronize within 15 minutes of the server start; lease deadlines from before the restart are enforced on the clock as it is, which may lag behind.` Your lease then runs later than its `hardExpiresAt` until the clock synchronizes; a lease granted while the clock was synchronized ends at its real `hardExpiresAt` from then on, at once if that time has passed. When no lease from before the restart waited for the clock, the notification says `The system clock did not synchronize within 15 minutes of the server start; times the server shows and stores may lag behind.` instead.
- A flash or reset that was running answers nothing more: its `lease.operation.finished` event says `interrupted` (`The operation was interrupted by a server restart.`). The lease stays active; run the operation again.
- A board missing after the restart ends its lease with `server_restart`.

An ended lease never comes back: every call on it answers `410` `lease_ended` with the reason, for example `The lease has ended: expired_idle.` A second release of the same lease answers `lease_ended` with `reason` `released`, which means your release had already worked. Another token's lease answers `403` `lease_not_owned`, even with its ID.

## Hold a board for yourself

The farm owner can keep a board for themselves with a manual hold: "Hold for me" in the Board view of the web UI ([the web UI](web-ui-user.md#a-board)), or `POST /api/v1/boards/<id>/hold` with an optional note such as `on my desk` ([the API](api-user.md#boards-settings-and-holds)). Only the owner can place or release a hold; an agent token gets `403` `forbidden`, and `lease_not_owned` when it tries to release one.

- A hold is a lease of the owner with `mode` `hold` and no deadline: no `idleTimeout`, no `maxDuration`. It ends only when the owner releases it (`DELETE /api/v1/leases/<id>`, Release hold in the web UI); then the board is cleaned and returns to the pool. A hold does not count toward a limit and survives a server restart.
- The held board is `leased`, and `GET /api/v1/boards` shows its `holder` with `mode` `hold` and the note, and `unavailableReason` `held` (`The owner holds the board.`).
- The board can be unplugged: its hold stays, nothing raises an alarm, and when it is plugged back into any slot it returns to the hold (a board bound to its slot by a weak fingerprint only in the same slot).
- A request that names the board (`{"boardId": "c6-a1b2c3"}`) waits in the queue for the hold to end, and does not end as unsatisfiable meanwhile. Any other request gets other boards; one only the held board could serve is `409` `no_matching_board` at once.
- A board an agent leases cannot be held as it is, because there are no priority tickets. The owner either force-releases it and holds it in one step (Force release and hold, `"forceRelease": true`: the agent's lease ends `revoked_by_user` with `end.detail` `hold`, and the board goes to the hold without being cleaned first; it is cleaned when the hold ends), or queues an ordinary ticket for the board (Queue for this board), waits behind the agents already waiting, and holds the board once that ticket's lease is granted, before its `idleTimeout` ends it: holding a board under the owner's own lease ends that lease `released` and keeps the board.
- A hold ends the whole lease it takes over: when that lease holds several boards (an agent's multi-board lease, or your own), it ends on all of them, and the others are cleaned and return to the pool. The dialog in the web UI names them.
- A board reserved for a ticket that has waited too long for several boards can still be held; the ticket then waits for another board.
- Placing the hold again with a note replaces its note; the note is in the answer and in the board's `holder`.
- A board that is being cleaned, probed or power-cycled cannot be held until that has finished, and a board in `error`, `unreachable` or `tainted` has to be retried or re-baselined first (`409` `board_unavailable`). A board excluded from the pool, or unplugged, can be held.

## See also

- [API](api-user.md): every route, events, and the error format
- [Admin CLI](admin-cli-user.md): the owner's view of every lease, force release, and the lease settings
- [Leases, tickets and the queue: technical](leases-technical.md)

## Simulated boards

Request `family: "sim"` or a specific simulated board ID to lease a simulator. A chip-only request matches physical boards. If the farm has no matching physical board, the request returns `no_matching_board`. A busy matching physical board can cause the request to queue. See [simulated boards](sim-boards-user.md).
