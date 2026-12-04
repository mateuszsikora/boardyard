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
| `label` | | Up to 100 characters, to recognize the lease later. |

The answer is one of:

- `201` with `{"kind": "lease", "lease": {…}}`: a board was free and is yours now. The lease has its `id`, absolute deadlines (`idleExpiresAt`, `hardExpiresAt`), and per board in `items` the board's slot, interfaces, capabilities and tags, the interface the tunnel uses, and `logCursor`, where its serial log ends now.
- `202` with `{"kind": "ticket", "ticket": {…}}`: every matching board is busy. The ticket has its `id`, `position` in the queue (1 is next), and `heartbeatExpiresAt`.
- `409` `no_matching_board`: no board of the farm could ever serve the selector, not even a busy one. `details` lists the families, chips, tags and interfaces that exist and the closest boards, so you can relax the selector.
- `429` `lease_limit`: your token already holds as many leases and waiting tickets as it may (4 by default): `This token holds <n> leases and <m> queued tickets; the limit is <limit>.`

Send an `Idempotency-Key` (1 to 255 visible ASCII characters, such as a UUID made once per request) whenever you might send the request again, after a timeout or a dropped connection. For 10 minutes, the same key with the same body returns the same lease or ticket, as it is now, instead of a second one, even across a server restart. The same key with another body is refused: `The Idempotency-Key <key> was used for another request in the last 10 minutes; send a new key with a new request.`

`"mode": "long"` is refused for now: `Long leases are not supported by this server yet; request mode normal.`

## Wait in the queue

A ticket needs a heartbeat: `POST /api/v1/tickets/<id>/heartbeat` at least every 60 seconds (`ticketTtl`), or it expires. Each answer has the new `heartbeatExpiresAt`. When a board frees up, it goes to the oldest waiting ticket it can serve, after the board was cleaned. To learn that your ticket was granted, either:

- keep `WS /api/v1/events` open and wait for `ticket.granted` with your `ticketId` ([events](api-user.md#events)), or
- poll `GET /api/v1/tickets/<id>`: a granted ticket has `state` `granted` and its `leaseId`.

Then claim the lease by calling any lease route with that `leaseId`, such as `GET /api/v1/leases/<leaseId>`, within its `idleTimeout`. Until the claim, the ticket's heartbeat keeps the granted lease alive; after it, only activity on the lease does.

To leave the queue, `DELETE /api/v1/tickets/<id>`. If the ticket was granted in the meantime, the answer is the granted ticket with its `leaseId`: release that lease if you no longer want it.

The farm owner sees every waiting ticket in the web UI's Queue page (`GET /api/v1/tickets`) and can remove yours (`POST /api/v1/tickets/<id>/remove`); your next heartbeat then answers `ticket_cancelled` with reason `owner`. Joining the queue sends a `ticket.queued` event to you and to the owner.

A waiting ticket's `state` is `waiting`, or `starving` for a ticket of several boards that has waited `starvationTimeout` ([several boards in one lease](#several-boards-in-one-lease)). A ticket ends without a lease when it gets no heartbeat in time (state `expired`), when it was cancelled (`cancelled`), or when no board that could serve it was left for 60 seconds (`unsatisfiable`). `GET /api/v1/tickets/<id>` still shows it, with `ended.error` saying why; a heartbeat or a cancel on it answers that error: `410` `ticket_expired`, `410` `ticket_cancelled` (`reason` says by whom: `client`, `owner`, `token_revoked` or `token_expired`), or `409` `no_matching_board` with `The ticket ended: no board could serve it for 60 s.` A second cancel of your own ticket answers `ticket_cancelled` with `reason` `client`, which means your first cancel had already worked.

## Several boards in one lease

`items` asks for up to 8 boards at once, for example two ESP32-C6 boards for a test between them:

```bash
curl -X POST http://boardyard.local/api/v1/leases -H "Authorization: Bearer $BOARDYARD_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"items": [{"chip": "esp32c6"}, {"chip": "esp32c6", "tags": ["psram"]}]}'
```

Each item gets its own board, all at once or not at all: when only some are free you get a ticket, and no board is taken until all of them can be. The farm finds an assignment whenever one exists, also when the items overlap (an item for any C6 and one for a C6 with `psram`). A request the farm could never serve at once, such as three C6 boards on a farm with two, is `409` `no_matching_board` with `The farm has too few boards to serve all 3 items at once.`

The lease has one ID, one `idleTimeout` and one end. Its `items` are in the order you asked for them, each with its board, and activity on any board, through its tunnel or a lease route, keeps the whole lease alive. Flash, reset, power and the tunnel take `board` to name one of the boards. When one board fails, the whole lease ends and `ended.boardId` names that board: `board_error`, or `board_removed` when it was unplugged.

A ticket for several boards could wait forever while single-board requests take each board as it frees up. After `starvationTimeout` (5 minutes by default, set by the owner) the ticket's `state` becomes `starving`: from then on, a free board it can use is reserved for it. A reserved board stays `free`, but `GET /api/v1/boards` shows it with `unavailableReason` `reserved` (`The board is reserved for a multi-item request that has waited too long.`), and requests for one board queue behind the ticket instead of taking it. Only the oldest starving ticket reserves boards; the next one starts reserving when it is granted or leaves the queue. A starving ticket still needs its heartbeat: when it expires or is cancelled, the boards reserved for it go to the next ticket at once.

## Keep and end a lease

| Request | What it does |
|---|---|
| `GET /api/v1/leases/<id>` | The lease now. Counts as activity. |
| `POST /api/v1/leases/<id>/renew` | Counts as activity, with no body; answers the lease with its new `idleExpiresAt`. |
| `DELETE /api/v1/leases/<id>` | Releases the lease; the answer is the ended lease. |
| `GET /api/v1/leases?owner=me&active=true` | Your active leases, oldest first, to find a lease again after losing its ID (`label` helps). Not activity. Without `active` it lists ended leases too; `active=false` only those. At most the newest `limit` (100 by default, up to 1000). |

Every call that names a lease counts as activity and moves `idleExpiresAt` to now plus `idleTimeout`. While a flash, reset or power action runs on one of its boards, the lease's `state` is `busy` (or `power_cycling`) and its `idleExpiresAt` is null: the idle deadline is paused and starts again, at a full `idleTimeout`, when the operation ends; `operation` names the running operation ([flash, reset and the serial log](api-user.md#flash-reset-and-the-serial-log)). A lease ends:

| `ended.reason` | When |
|---|---|
| `released` | You released it. |
| `expired_idle` | Nothing named it for `idleTimeout` seconds. |
| `expired_max` | It reached `maxDuration` (2 hours by default) after its grant, however active. Request a new one. |
| `revoked_by_user` | The farm owner ended it, or your token ended: `end.detail` is `token_revoked` when the owner revoked the token and `token_expired` when it expired. |
| `board_error` | A board failed, including when a leased simulator could not start or its process exited; `ended.boardId` names it. |
| `board_removed` | One of its boards was unplugged; `ended.boardId` names it. |
| `board_replaced` | Another board appeared in the slot of one of its boards while it was away; `ended.boardId` names the board that was replaced. |
| `server_restart` | One of its boards was not plugged in when the server started again; `ended.detail` is `board_missing` and `ended.boardId` names the board. |

The contract also defines `expired_until`.

### When the server restarts

An update, a crash or a reboot of the Raspberry Pi does not end your lease or take your place in the queue: both are stored and come back when the server starts again.

- Your lease and your ticket get at least 2 minutes after the start: `idleExpiresAt` and `heartbeatExpiresAt` are no earlier than that, so the downtime alone ends neither. Call the lease or heartbeat the ticket within those 2 minutes.
- Your board is not reset: the server finds it again by its USB slot and serial number without probing it, and the serial log of the lease marks the gap.
- `maxDuration` still counts the downtime. When only the server restarted (an update or a crash, without a reboot), your lease keeps its `hardExpiresAt` exactly, unless it was restored after a power loss and the clock has not synchronized since: then it waits for the clock again, as after the power loss. After a power loss the Raspberry Pi's clock is wrong until it synchronizes with NTP, so a lease that ran out while the server was down ends `expired_max` once the clock is synchronized, at most 15 minutes after the start. Without internet, the server then trusts its clock as it is, and the farm owner gets the notification `The system clock did not synchronize within 15 minutes of the server start; lease deadlines from before the restart are enforced on the clock as it is, which may lag behind.` Your lease then runs later than its `hardExpiresAt` until the clock synchronizes; a lease granted while the clock was synchronized ends at its real `hardExpiresAt` from then on, at once if that time has passed. When no lease from before the restart waited for the clock, the notification says `The system clock did not synchronize within 15 minutes of the server start; times the server shows and stores may lag behind.` instead.
- A flash or reset that was running answers nothing more: its `lease.operation.finished` event says `interrupted` (`The operation was interrupted by a server restart.`). The lease stays active; run the operation again.
- A board missing after the restart ends its lease with `server_restart`.

An ended lease never comes back: every call on it answers `410` `lease_ended` with the reason, for example `The lease has ended: expired_idle.` A second release of the same lease answers `lease_ended` with `reason` `released`, which means your release had already worked. Another token's lease answers `403` `lease_not_owned`, even with its ID.

## See also

- [API](api-user.md): every route, events, and the error format
- [Admin CLI](admin-cli-user.md): the owner's view of every lease, force release, and the lease settings
- [Leases, tickets and the queue: technical](leases-technical.md)

## Simulated boards

Request `family: "sim"` or a specific simulated board ID to lease a simulator. A chip-only request matches physical boards. If the farm has no matching physical board, the request returns `no_matching_board`. A busy matching physical board can cause the request to queue. See [simulated boards](sim-boards-user.md).
