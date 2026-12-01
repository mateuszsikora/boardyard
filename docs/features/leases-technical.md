# Leases, tickets and the queue: technical

The engine calls `onLeaseStarted` listeners after a new grant commits and when startup restores an active lease. The serial recorder subscribes before startup and uses the board IDs to open a log for each item. Lease end schedules each recording to close.

How the lease engine in `packages/server/src/leases/` decides who gets which board and when a lease ends: lease requests, allocation of one or several boards all at once, the FIFO queue of tickets, ticket heartbeats, idle and `maxDuration` expiry, activity accounting, ownership, the per-token limit, the end reasons, and the order of things after a lease ends (plan U9, plan R5, plan R6, plan KTD2, plan KTD3, plan KTD10, plan KTD11, plan KTD12). It is the domain core that later units call: the API routes (plan U11), the board registry (plan U6), the tunnel (plan U12), power (plan U16), cleanup (plan U15) and restart recovery (plan U10).

`startServer` constructs the engine, registers the cleanup pipeline of plan U15 with `setCleanupHandler` ([the cleanup technical document](cleanup-technical.md#the-cleanup-pipeline)), then starts it ([the server technical document](server-technical.md#startup-and-shutdown)). The agent's lease and ticket routes ([the API technical document](api-technical.md#lease-and-ticket-routes)) call it for every request, the board list and the owner routes read and end leases through it (`listLeases`, `endLease`), and `WS /events` hears its events through the scheduler. What an agent sees is in [the leases user document](leases-user.md).

## Data flow

| Module | What it holds |
|---|---|
| `src/leases/engine.ts` | `LeaseEngine`, the public API below; the constants `ACTIVITY_WRITE_INTERVAL_MS` (30 s), `UNSATISFIABLE_AFTER_MS` (60 s) and `MAINTENANCE_INTERVAL_MS` (10 min); the types `LeaseView`, `LeaseItemView`, `LeaseRequestInput`, `LeaseRequestOutcome`, `LeaseEnded`, `CancelledBy`, `RuntimeLeaseState`, `LeaseEngineOptions`. |
| `src/leases/scheduler.ts` | `Scheduler`: runs one command at a time in one SQLite transaction, stores the command's events, and runs its effects and publishes its events after the commit. `CommandContext`, `EventInput`, `EventColumns`, `EventListener`. |
| `src/leases/allocator.ts` | Pure functions over board snapshots (`CandidateBoard`): `isEligible`, `isMatchable`, `isAllocatable`, `isGenericSerialSelector`, `comparePreference`, `hasAssignment`, `assignBoards`, `assignQueue`, `isSatisfiable`, `noMatchingBoardError`, and `MATCHABLE_STATUSES`. |
| `src/leases/timers.ts` | `Timers`: named deadlines on the monotonic clock, one clock timeout armed for the earliest. |
| `src/leases/activity.ts` | `TunnelActivity`: tunnel clients per lease item, and tunnel bytes turned into activity only while a client is connected. |
| `src/leases/cleanup.ts` | The cleanup seam: `CleanupHandler`, `CleanupRequest`, `CleanupOutcome`, and `resetOnlyCleanup`, the engine's default and the stand-in that tests of other features pass to `startServer`. |
| `src/leases/settings.ts` | `LEASE_SETTINGS` and `readLeaseSettings`: lease parameters from the `setting` table with their defaults. |
| `src/leases/store.ts` | The engine's queries: `loadBoards`, `getLease`, `activeLeases`, `listLeases`, `leaseItems`, `getTicket`, `ticketSelectors`, `queuedTickets`, `queuePosition`, `nextQueueOrder`, `countHeld`, `getBoardStatus`, `boardsNeedingCleanup`, `findIdempotencyKey`, `rememberIdempotencyKey`, and `QUEUED_STATES` (`waiting`, `starving`, `allocating`). |
| `src/leases/unavailable.ts` | `unavailableReason(status, detail, leaseMode)`: the `unavailableReason` of a board in a status. |
| `src/clock.ts` | `Clock`, `systemClock` and `FakeClock` ([the server technical document](server-technical.md#clock)). |

### Commands

Every mutation is a command: `scheduler.run(name, (ctx) => …)` runs the function synchronously inside `Repository.transaction` (`BEGIN IMMEDIATE`, `synchronous = FULL`). A command reads and writes through `ctx.tx`, and has three ways to act beyond the database:

- `ctx.emit(event)` inserts the event row into `event` in the same transaction and queues the event for subscribers. The row's ID becomes the event's `id` (a decimal string), `at` is the command's wall time, `level` defaults to `info`, and the row's `notification` column comes from the input's `notification` (default false), which marks an event the owner should see in the notifications list (plan U28). The row's `board_id`, `lease_id` and `ticket_id` come from the input's `boardId`, `leaseId` and `ticketId`; subscribers get them beside the event as `EventColumns` (`{ boardId, leaseId, ticketId }`), so `WS /events` decides who sees an event from the same columns `GET /events` filters on. An event about a lease or a ticket must set `leaseId` or `ticketId`: visibility reads only these columns, so an event that names its lease only in `data` (as `board.interface_changed` will) reaches every token.
- `ctx.commit(update)` queues an update of in-memory state (deadlines, timers). Updates run right after the commit, before `run` returns, so the caller of `run` already sees them.
- `ctx.effect(fn)` queues a side effect (lease-end listeners, starting a cleanup).

An update that throws is reported to `onError` and the other updates, the events and the effects still run, because the transaction is already committed and its events are in the `event` table. After the commit, events and effects run from one queue in the order the command produced them. A subscriber or an effect that runs a command of its own appends that command's jobs to the same queue, so subscribers see every event in commit order. A command that throws (a refused request, a SQLite error such as a full disk) is rolled back: no update, effect or event of it runs, so in-memory state never runs ahead of SQLite (plan KTD2). Starting a command while another one's transaction is open throws. A subscriber or effect that throws is reported to `onError` and the queue goes on.

### Requests and allocation

`requestLease(owner, body, { idempotencyKey? })` parses the body with `LeaseRequestSchema` and, in one command:

1. With an `idempotencyKey` (the `Idempotency-Key` header, plan KTD11), looks it up for this owner (`findIdempotencyKey`: the `idempotency_key` row of owner kind, owner name and key, created less than `IDEMPOTENCY_KEY_TTL_MS`, 10 minutes, ago; older rows wait for the maintenance prune and count as absent). A row whose `request_hash` differs from this request's is refused `invalid_request` with `The Idempotency-Key <key> was used for another request in the last 10 minutes; send a new key with a new request.` and `details.header` `Idempotency-Key`. A row with the same hash answers its `lease_id` or `ticket_id` as it is now, with `replayed: true`, and nothing below runs: no limit, no matching, no new row. The hash is SHA-256 of the request after defaults, as JSON with keys sorted by `compareCodeUnits`, so `{selector}` and `{selector, idleTimeout: 300}` are the same request ([the decision](../decisions/api.md#an-idempotency-key-names-one-request-compared-after-defaults)).
2. For a token owner, refuses `lease_limit` when the token's active leases (holds left out) plus its queued tickets reach `leaseLimitPerToken`. The owner (`kind: "owner"`) has no limit.
3. Loads every board (`loadBoards`: status, `recoverable`, `needs_cleanup`, the tags, eFuse protection and exclusion from `board_settings`, the interface types, the active lease on it, and when its last lease ended).
4. Refuses `no_matching_board` when no assignment of distinct matchable boards to the items exists (`isSatisfiable`).
5. Assigns distinct allocatable boards to all items (`assignBoards` with `isAllocatable`). Success creates the lease: a `lease` row (mode `normal`, `claimed_at` set at once, `idle_expires_at` = now + `idleTimeout`, `hard_expires_at` = now + `maxDuration`), one `lease_item` per item (`position` in request order, the selector as sent), and each board `leased` with a `board.status` event.
6. Otherwise creates a ticket: a `ticket` row in state `waiting` with `queue_order` one more than any ticket ever had, `last_heartbeat_at` = now (null for the owner, whose tickets need no heartbeat), and one `ticket_item` per selector.
7. With an `idempotencyKey`, stores it (`rememberIdempotencyKey`) with the request hash, the new lease or ticket ID and `created_at` = now, replacing an expired row of the same key. It is in the same transaction as the lease or ticket, so a retry after a crash or a restart gets the same answer; a request refused above stores nothing, so its retry runs again.

The answer is `{ kind: "lease", lease, replayed }` (the API's 201) or `{ kind: "ticket", ticket, replayed }` (202).

Which boards count (plan KTD12), in `allocator.ts`:

- **Eligible** (`isEligible`), whatever the selector's own fields say: a board under a manual hold (a lease with mode `hold`, present or unplugged) only for a boardId selector naming it; otherwise a board in `free`, `leased`, `cleaning`, `probing`, `power_cycling` or `powered_off` (`MATCHABLE_STATUSES`), and an `unidentified` board only for an attribute selector with `family: "generic-serial"` (`isGenericSerialSelector`). Boards in `error`, `tainted`, `disabled`, `offline` and `unreachable` never count, and neither does a board excluded from the pool in `board_settings`, whatever its status: it counts as `disabled` ([the decision](../decisions/leases.md#a-board-excluded-from-the-pool-counts-as-disabled-whatever-its-status)).
- **Matchable** (`isMatchable`): eligible and `matchesSelector` from `@boardyard/shared` (family, chip, tags, interface, and `efuse_writable` only with `allowEfuseWritable`).
- **Allocatable** (`isAllocatable`): no active lease, no `needs_cleanup`, not excluded in `board_settings`, in `free` or `powered_off` (or `unidentified` for a generic-serial selector), and matching. No slot powers a board off in v1, so the wake-up of a `powered_off` board (ticket state `allocating`) is not built.

Boards are offered in preference order (`comparePreference`): `recoverable` first, then powered on (not `powered_off`), then least recently used (a board never leased before one that was; by the latest `ended_at` of its leases), then by board ID. `hasAssignment` decides whether every selector can get its own fitting board: it lists the fitting boards of each selector (none for one selector: no), then runs a maximum bipartite matching with augmenting paths (Kuhn's algorithm). `assignBoards` then gives each item in turn the most preferred board that still leaves a full matching for the items after it, so overlapping selectors such as `{chip: "esp32c6"}` and `{chip: "esp32c6", tags: ["psram"]}` are served whenever they can be. Both are polynomial (at most items² × boards × edges steps for `assignBoards`), so a request of 8 items over many boards, one of them impossible, answers in microseconds rather than walking every arrangement. Allocation is all or nothing: the engine never holds part of a set.

### The queue

`#afterBoardsChanged` runs in every command that can free a board or change which boards count (`finishCleanup`, `setBoardStatus`, `boardsChanged`, every lease end, `start`):

1. **Grants.** `assignQueue` goes through the `waiting` tickets in `queue_order` and serves a ticket when its items and those of every older ticket served in this pass fit the allocatable boards together (`hasAssignment`); then `assignBoards` assigns boards to all served items at once, in queue order. A freed board therefore goes to the oldest ticket it can serve, whatever selector a younger ticket has (plan AE2); preferences never leave a younger ticket waiting, because an older ticket that would take, by preference, the only board a younger one can use gets another board instead (plan KTD12); and a younger ticket can still take boards an older multi-item ticket cannot use yet, holding boards for a starving multi-item ticket being plan U32. A grant creates the lease as in step 4 above with `claimed_at` null and `ticket_id` set, sets the ticket to `granted` with its `lease_id`, and emits `ticket.granted`.
2. **Unsatisfiable tickets.** For each ticket still queued, if no assignment of matchable boards exists, a 60 s countdown starts (`UNSATISFIABLE_AFTER_MS`); if one exists again, the countdown stops. When it runs out and the ticket is still unsatisfiable, it ends in state `unsatisfiable` with `end_error_code` `no_matching_board` and a `ticket.ended` event whose `error` is the `no_matching_board` error body, with the details of `noMatchingBoardError`.

A queued ticket's position is 1 plus the number of queued tickets with a lower `queue_order` (`queuePosition`); a ticket out of the queue has position null.

Ticket heartbeats: a token's ticket has a heartbeat deadline of `ticketTtl` after its last heartbeat. `heartbeatTicket` moves it in memory and writes `last_heartbeat_at` at most every 30 s. When the deadline passes, the ticket ends `expired` (`end_error_code` `ticket_expired`) with a `ticket.expired` event. `cancelTicket` (the client) and `removeTicket` (the owner, or a revoked or expired token) end it `cancelled` with `end_error_code` `ticket_cancelled`, `end_reason` the `by` of the `ticket.cancelled` event (`client`, `owner`, `token_revoked`, `token_expired`).

### Lease lifetime

The engine keeps, per active lease, an in-memory state (`active`, `busy`, `power_cycling`, `reenumerating`) and two monotonic deadlines (plan KTD3): the idle deadline and the `maxDuration` deadline, counted from the grant.

- **Claim** (plan KTD11). A lease granted at once is claimed by the request. A granted lease is claimed by the first `useLease` or `renewLease` on it, which writes `claimed_at`. Until then a heartbeat on its granted ticket counts as activity on the lease; after the claim it changes nothing, so a client that keeps heartbeating its ticket cannot keep an abandoned lease alive.
- **Activity** (plan KTD10) sets the idle deadline to now + `idleTimeout`: every `useLease` and `renewLease`, a tunnel client connecting (`activity.connected`), and tunnel bytes in either direction while a client of that board is connected (`activity.bytes`). Bytes while no client is connected (server-side recording, the UI preview) are not activity, nor is a client disconnecting. Activity moves only the in-memory deadline; `last_activity_at` and `idle_expires_at` are written at most every 30 s per lease (`ACTIVITY_WRITE_INTERVAL_MS`), so tunnel traffic never becomes a transaction per chunk. `renewLease` writes at once and emits `lease.renewed`.
- **Overlapping board operations.** Each power operation, each flash or reset (`busy`, see Flash and reset operations) and each leased USB return window calls `beginBoardActivity(id, state)` and receives its own completion callback. The effective lease state is the highest outstanding state in the order `power_cycling`, `busy`, `reenumerating`, then `active`. Finishing one board’s work keeps the remaining operations and their deadlines in effect.
- **Frozen idle deadline.** `setLeaseState(id, "busy")` and `setLeaseState(id, "power_cycling")` stop the idle deadline (`idleExpiresAt` is null meanwhile) and store `idle_expires_at` as null; returning to `active` or `reenumerating` starts a full `idleTimeout` from then and stores it. `setLeaseState` is a command, but the state itself is kept in memory only. `maxDuration` runs on regardless.
- **Expiry.** The idle deadline passing ends the lease `expired_idle`; the `maxDuration` deadline ends it `expired_max`, however active it is. Idle timers are lazy: an armed timer that fires before the moved deadline re-arms itself, so activity costs no timer work.

### Flash and reset operations

`BoardOperations` (`packages/server/src/leases/board-operations.ts`) runs the flash and reset of plan U13 as lease operations; `startServer` builds it and wires its `BoardOperationsHardware` to the lease recordings, the board registry and the power service. `flash(leaseId, boardId, image, capture)` and `reset(leaseId, boardId, mode, capture)` each:

1. reserve the board through `hardware.reserve`, the power service's `withBoard`, which power actions and the tunnel's resets take too, so a second operation on the board is refused with `board_busy_operation`;
2. wait for the lease item's logical port, refuse a lease that ended (`lease_ended`), one that is not `active` (`board_busy_operation`: an operation on any board of the lease, a power cycle; operations run one at a time per lease, [the decision](../decisions/leases.md#board-operations-run-one-at-a-time-per-lease)) and a port that is not open (`board_unavailable`, `The board's serial port is not open: the board is away or re-enumerating.`);
3. call `beginBoardActivity(id, "busy")`, which freezes the idle deadline and makes `acceptsTunnelInput` false, so agent tunnel bytes, baud and control requests are dropped while the operation runs, and purge requests are acknowledged without touching the tty (a transmit purge still cancels queued writes); insert an `operation` row (`kind` `flash` or `reset`, `state` `running`) and emit `lease.operation.started` with the `Operation`;
4. do the work, then write the row's `state` (`succeeded`, `failed` or `interrupted`) and `error_code`, emit `lease.operation.finished` (`ok`, the error body or null, and the log cursor at the end; level `warning` on failure), and end the `busy` activity.

The work of a flash: the logical port is lent to the driver (`yieldTo`, with a `reset` marker `bootloader`, since esptool leaves the chip there, or `run` when it resets it itself; a failed write appends `failed: <error>` to it), which writes the image with `flash(target, image, call, { reset: false })` within `flashTimeoutMs(bytes)` (a minute plus the time to send the image uncompressed at 115200 baud: about 25 min for 16 MiB, 3 min for 1 MiB; the esp driver writes at 460800 over a UART bridge, so this only stops an esptool that hangs; a simulated board gets four times as long, `simDeadlineMs`, [the simulated boards technical document](sim-boards-technical.md)); the port reopens, and the board is reset into the new firmware with the driver's DTR/RTS sequence (`resetLines`) on the open port (`LogicalPort.pulse`), so the session log, and a capture, holds its first bytes ([the decision](../decisions/boards.md#flash-and-reset-reset-the-board-with-the-lines-on-the-open-port)). The choice of the line sequence is `resetLinesOf(driver, port, kind)`, which the tunnel's recognised resets use too. The work of a reset is that line sequence alone, `run` for `mode: "normal"` and `bootloader` for `mode: "bootloader"`. When the driver has no sequence for the interface (native USB: USB-Serial/JTAG and `usb-cdc`), the driver resets the board itself with the port lent to it: after the write (`reset: true`), or with `reset` or `enterBootloader` within `RESET_TIMEOUT_MS` (30 s). After the write, in its own command, `recordServerFlash` (plan U15) puts the written ranges on the lease item's `flash_regions`, so the cleanup's partial erase covers them, and counts the write in `board_health` (`flash_writes`, `last_verify_*`); a write that fails keeps the ranges (it may have written part of them) and counts a failed verify only when esptool's MD5 check failed ([the cleanup technical document](cleanup-technical.md#flash-health-and-the-deep-test)). The answer's `logCursor` is the log position just before the `reset` marker. With `capture`, the reset runs inside `recordWindow` ([the serial logs technical document](serial-logs-technical.md#capture)), and the window is then read from that cursor with `hardware.read` in the requested format, as `{ from, log, duration }`.

Errors: a `BoardyardError` from the work passes through; once the lease has ended, the answer is `lease_ended` with its reason; a driver error of the write is `flash_failed` (`Flashing failed: <driver message>`, `reason` `timeout` past the deadline); a line reset that fails after a successful write is `operation_failed` with `reason` `reset_failed`, `details.written: true`, `retryable: false` (the code's row says true; this answer overrides it, so a client that resends retryable errors does not write the flash again), the hint `Reset the board with POST /leases/<id>/reset; the image is written, so do not flash again.`, and `The image was written and verified, but the reset into it failed: <message>.` (what to do is in the hint only); any other failure `operation_failed` (`The <kind> failed: <message>`). The lease stays active in both cases. `close()` (server shutdown) aborts the running operations, which answer and record `interrupted`; `recover()` at startup turns every `flash`, `reset` or `capture` row still `running` into `interrupted` and emits `lease.operation.finished` with the `interrupted` error for each flash and reset (plan U10).

### The end of a lease

`releaseLease` (`released`), `endLease` (every other reason) and the two expiries share `#endLease`, one command that writes `ended_at`, `end_reason`, `end_detail`, `end_board_id` and the last activity, sets `needs_cleanup` on every board of the lease, and sets each board that is `leased` or `power_cycling` to `cleaning`. A board that is not (unplugged, already in `error`) keeps its status and its `needs_cleanup`, and is cleaned when it comes back: `setBoardStatus` turns `free`, `powered_off` or `unidentified` into `cleaning` for a board with `needs_cleanup` (see Boards from outside). After the commit, in this order (plan R5):

1. the lease-end listeners (`onLeaseEnded`), with `{ leaseId, end, boardIds }`: the tunnel layer closes the lease's tunnels here (plan U12);
2. `lease.ended` to subscribers, with level `error` for `board_error`, `warning` for `board_removed`, `board_replaced` and `server_restart`, `info` otherwise;
3. `board.status` `cleaning` for each board;
4. the cleanup of each board that went to `cleaning`: `handler.clean({ boardId, leaseId })`.

From then on every call that names the lease is refused with `lease_ended` and the end reason. When the cleanup resolves, `finishCleanup` (a command) returns the board to the pool: outcome `free` clears `needs_cleanup` and sets `free`; `error`, `tainted` or `unreachable` set that status with the outcome's `detail` in `status_detail` and keep `needs_cleanup`. A cleanup that rejects counts as `error` with detail `cleanup_failed`. Outcome `unidentified` clears `needs_cleanup` and returns the board as `unidentified`, which only generic-serial selectors get. A board excluded from the pool meanwhile becomes `disabled` instead of `free` or `unidentified`. A board that leaves `cleaning` while its cleanup runs (unplugged) makes that cleanup's outcome void: it is ignored when it arrives, `needs_cleanup` stays set, and the board is cleaned again from the start when it comes back. Only then does the queue get the board. The handler cleans one board once at a time: a cleanup started while a void one still runs waits for it to finish.

The engine's own default handler is `resetOnlyCleanup()`: it awaits a `reset(boardId)` function (none by default) and answers `free`. It never answers `unidentified`, so with it an `unidentified` board comes back `free` after a lease. The server replaces it with the cleanup pipeline ([the cleanup technical document](cleanup-technical.md#the-cleanup-pipeline)), which answers `unidentified` for generic-serial boards. A `board.status` to `error`, `tainted` or `unreachable` is emitted with level `warning` and stored as a notification.

### Boards from outside

`setBoardStatus(boardId, status, detail)` is how board handling (plan U6), cleanup (plan U15) and power (plan U16) change a board's status: it writes `status` and `status_detail`, emits `board.status` (`previous`, and `unavailableReason` from `unavailableReason`) when the status changed, and re-evaluates the queue. A board with `needs_cleanup` that is set `free`, `powered_off` or `unidentified` (one that came back after being unplugged during its lease or its cleanup; a generic-serial board comes back `unidentified`, because it has no probe) goes to `cleaning` instead, and its cleanup starts from the beginning (`leaseId` null, plan KTD20). A board coming back out of the pool (`error`, `tainted`, `unreachable`, `disabled`) keeps `needs_cleanup` set; it keeps no request waiting, and the owner's retry (plan U15) takes it through probing and back to one of the statuses above. It ends no lease: a caller that removes or replaces a leased board ends the lease with `endLease`. `boardsChanged()` re-evaluates the queue after changes made outside the engine (a new board, settings).

### Startup and maintenance

`start()` rebuilds the in-memory state from SQLite in one command: for each active lease its idle and `maxDuration` deadlines from the persisted `idle_expires_at` and `hard_expires_at` (a hold has neither; a normal lease whose `idle_expires_at` is null was frozen by an operation the restart interrupted and gets a full `idleTimeout` from startup), for each queued ticket its heartbeat deadline from `last_heartbeat_at` + `ticketTtl`; it sets every board with `needs_cleanup` that is `cleaning`, `free`, `powered_off` or `unidentified` (`boardsNeedingCleanup`) to `cleaning` and starts its cleanup (`leaseId` null); then it grants and reviews the queue. Deadlines already past expire at once. The restart grace period, the clock-sync wait and the board checks after a restart are restart recovery's (plan U10). `start` also arms the maintenance timer, which every 10 minutes deletes events and idempotency keys past their retention (`Repository.pruneEvents`, `Repository.pruneIdempotencyKeys`). `stop()` clears every timer; a cleanup still running then finishes without changing anything, and activity is ignored. Every method that changes state throws before `start()` and after `stop()`, so nothing changes during a shutdown.

## Schema

The engine reads and writes the tables of [the server technical document](server-technical.md#leases-and-the-queue): `lease`, `lease_item`, `ticket`, `ticket_item`, `board` (`status`, `status_detail`, `needs_cleanup`), `board_settings`, `board_interface`, `event` and `setting`. It writes `idempotency_key` for requests with a key, and does not write `ticket_item.reserved_board_id` (plan U32). Leases it creates have mode `normal`; tickets mode `normal`.

In memory only, rebuilt by `start`: per active lease its state, idle timeout, idle and `maxDuration` deadlines (monotonic), last activity and when it was last written; per queued ticket its heartbeat deadline, last heartbeat, when it was last written, and since when it has been unsatisfiable; and the connected tunnel clients per lease item. Timer keys are `idle:<leaseId>`, `max:<leaseId>`, `ttl:<ticketId>`, `unsat:<ticketId>` and `maintenance`.

`LeaseView`, what lease methods return, is the shared `Lease` without `operation` and with `items` of `{ position, boardId, selector, tunnelConnected }` instead of full boards and log cursors (the routes add them, `leaseResponse` in `api/leases.ts`), plus `ticketId`, the ticket the lease was granted from. `state` is the in-memory state, or `ended`. `idleExpiresAt` and `hardExpiresAt` of an active lease are computed from the monotonic deadlines (null while the idle deadline is frozen); those of an ended lease are the stored ones. Ticket methods return the shared `Ticket` as it is: `heartbeatExpiresAt` is null for owner tickets and tickets out of the queue, and `ended.error` is the error body of `end_error_code` with `end_reason` as its `reason`.

## Interfaces

`new LeaseEngine({ repo, clock?, cleanup?, onError?, newId? })`: `clock` defaults to `systemClock`, `cleanup` to `resetOnlyCleanup()`, `onError` to `console.error("lease engine:", error)`, `newId` to `<kind>_<16 base64url characters>` (`lease_…`, `ticket_…`, from 12 random bytes). Then `start()`, and `stop()` on shutdown.

Principals are the shared `Owner` (`{ kind: "token" | "owner", name }`); the principal seam resolves each request to a principal whose `owner` the routes pass here ([the auth technical document](auth-technical.md#principals)). In M1 every HTTP caller is the token `development`, so they share one per-token limit. The owner has no access to a token's lease through the agent methods (`lease_not_owned`); it ends one with `endLease(id, "revoked_by_user")`.

| Method | What it does |
|---|---|
| `requestLease(owner, body, { idempotencyKey? })` | `POST /leases`, see Requests and allocation. `body` is the request before defaults (`LeaseRequestInput`); the options are `LeaseRequestOptions`, and the route checks the key with `IdempotencyKeySchema` first. |
| `useLease(owner, id)` | Any call that names the lease: checks owner and end, claims, counts as activity. Returns the `LeaseView`. |
| `renewLease(owner, id, { until? })` | As `useLease`, writes the activity at once and emits `lease.renewed` (`until` null). |
| `releaseLease(owner, id)` | Ends the lease `released`. |
| `endLease(id, reason, { detail?, boardId? })` | Ends the lease for any reason; false when it had already ended. |
| `getLease(id)` | The `LeaseView` without checks, or undefined. Not activity. |
| `listLeases(owner?, { active? })` | The leases of `owner` (every owner when undefined), oldest first; `active` true or false filters on `ended_at`. |
| `beginBoardActivity(id, state)` | Puts the lease into `power_cycling`, `reenumerating` or `busy` for one board activity; returns the function that ends it. See Lease lifetime. |
| `setLeaseState(id, state)` | `active`, `busy`, `power_cycling` or `reenumerating`, as a command, see Lease lifetime. Returns true; false, changing nothing, when the lease has ended (an operation can outlive its lease: a release, `maxDuration`, an unplugged board), so the caller just stops; `not_found` (`No lease <id>.`) for an unknown ID. |
| `getTicket(owner, id)` | The ticket in any state; not a heartbeat. |
| `heartbeatTicket(owner, id)` | See The queue and the claim above. |
| `cancelTicket(owner, id)` | Leaves the queue; a granted ticket is returned unchanged with its `leaseId`, so a client that gives up can release it (plan KTD11). |
| `removeTicket(id, by = "owner")` | The same for the owner or token revocation (`token_revoked`, `token_expired`), without an owner check. |
| `setBoardStatus(id, status, detail?)` | Opens a scheduler command. See Boards from outside. |
| `transitionBoard(ctx, id, status, detail?)` | Uses the caller’s active `scheduler.run` transaction for the status change, event and queue evaluation. If cleanup is required, the command schedules it to start after commit. |
| `boardsChanged()` | Re-evaluates the queue. |
| `onLeaseEnded(listener)` | Adds a lease-end listener; returns the function that removes it. |
| `setCleanupHandler(handler)` | Replaces the cleanup handler. |
| `settled()` | Resolves when no cleanup is running, for tests and shutdown. |
| `scheduler` | The engine's `Scheduler`; `scheduler.subscribe(listener)` hears every event after its commit, as `listener(event, columns)`, and returns the function that removes it. The event bus of `WS /events` is one such subscriber. |
| `activity` | The `TunnelActivity`: `connected(leaseId, boardId)` (false, counting nothing, for a lease that is not active), `disconnected(leaseId, boardId)`, `bytes(leaseId, boardId, count)`, `isConnected(leaseId, boardId)`. |

`Timers` (`new Timers(clock, onError)`): `set(key, at, callback)` with a monotonic time (replacing the key's deadline), `get(key)`, `clear(key)`, `clearAll()`, `size`. Due deadlines run one at a time, earliest first and ties in the order they were set, so a clock that jumps over several processes them in order; a throwing callback is reported to `onError(error, key)` and the others still run.

## Configuration

Lease parameters are rows of the `setting` table (`LEASE_SETTINGS`), read at each use, so a change applies to the next request, grant or heartbeat. The owner sets them with `PATCH /api/v1/settings` (`boardyard admin settings set`, [the admin CLI](admin-cli-user.md#changing-the-lease-settings)), which writes them in a scheduler command; the UI's settings page arrives with plan U25.

| Key | Default | Meaning |
|---|---|---|
| `maxDuration` | `7200` (2 h) | Seconds from the grant after which a normal lease ends `expired_max`. Stored on the lease (`max_duration`) when it is created. |
| `ticketTtl` | `60` | Seconds without a heartbeat after which a token's ticket ends `expired`. |
| `leaseLimitPerToken` | `4` | Active leases plus queued tickets one token may hold; a multi-item lease counts once, holds and the owner are not counted. |

A value that is not a positive whole number is ignored for the default, and `onError` gets `setting <key> has an invalid value <JSON>; using the default` the first time each key and value is read. `idleTimeout` comes with the request (10 to 1800 s, default 300, `IDLE_TIMEOUT` in `@boardyard/shared`). The 60 s unsatisfiable window and the 30 s write interval are constants.

## Failure modes

Every refusal is a `BoardyardError` from `@boardyard/shared`, thrown by the method and, inside a command, after rolling the command back:

| Code | Message | Cause |
|---|---|---|
| `invalid_request` | the zod issues' messages, joined by spaces; `details.issues` lists `{ path, message }` | A body `LeaseRequestSchema` refuses. |
| `invalid_request` | `Long leases are not supported by this server yet; request mode normal.` (`details.field` `mode`) | `mode: long`; long leases are plan U27. |
| `invalid_request` | `until can only be renewed on a long lease, and this server has none yet.` (`details.field` `until`) | `renewLease` with `until`. |
| `lease_limit` | `This token holds <L> leases and <T> queued tickets; the limit is <N>.` (`details`: `limit`, `leases`, `tickets`) | The per-token limit. |
| `no_matching_board` | `No board matches the selector.`, `No board matches item <n> of the request.` (several items), or `The farm has too few boards to serve all <n> items at once.` (each item matches some board, but not all at once) | No assignment of matchable boards. `details` is `NoMatchingBoardDetails` of the first item no board matches on its own (the first item otherwise), built from the boards eligible for it, plus `item`, its index. |
| `not_found` | `No lease <id>.`, `No ticket <id>.`, `No board <id>.` | An unknown ID, including in `endLease`, `setLeaseState`, `removeTicket` and `setBoardStatus`. |
| `lease_not_owned` | `The lease belongs to another token.` | Another principal names the lease; checked before the end, so an ended lease of another token answers this too. |
| `lease_ended` | `The lease has ended: <reason>.`, `reason` the end reason, `details.end` the `LeaseEnd` | Any call that names an ended lease, including a second release (reason `released`). |
| `ticket_not_owned` | `The ticket belongs to another token.` | Another principal names the ticket. |
| `ticket_expired` | `The ticket expired because it got no heartbeat in time.` | Heartbeat or cancel of an expired ticket. |
| `ticket_cancelled` | `The ticket was cancelled.`, `reason` who cancelled it | Heartbeat or cancel of a cancelled ticket. |
| `no_matching_board` | `The ticket ended: no board could serve it for 60 s.` | Heartbeat or cancel of an unsatisfiable ticket. |

Programming errors throw a plain `Error`: `Scheduler: command <inner> started inside command <outer>.`, `LeaseEngine.start: already started`, `LeaseEngine: not running; call start() first, and nothing after stop()` (a method that changes state before `start` or after `stop`).

What has no caller goes to `onError`: a timer callback that throws (wrapped as `timer <key>` with the cause), a listener, effect or subscriber that throws, a cleanup that rejects (`cleanup of <boardId> failed`, after which the board is set to `error` with detail `cleanup_failed`), and invalid settings.

## Tests

| Test file | What it covers |
|---|---|
| `packages/server/test/leases/engine.test.ts` | Against a database in a temporary directory, `FakeClock`, and a cleanup the test finishes by hand (`test/leases/helpers.ts`): a free board leased at once; a ticket at position 1 granted only after cleanup, with the events in order; the older of two tickets served first though the newer is more specific (AE2); `no_matching_board` listing the chips and tags that exist (AE3), and for items that exist only one at a time; several items allocated at once or queued together; `lease_limit` with tickets counted and the owner exempt; `mode: long` and invalid bodies refused; ticket expiry after `ticketTtl` and the heartbeat that prevents it; owner tickets without heartbeats; a ticket unsatisfiable 60 s after its last matchable board went offline, and kept when the board returns within 60 s; cancel, repeated cancel, and cancel of a granted ticket; removal by the owner; `ticket_not_owned`; an unclaimed granted lease ending `expired_idle` after its `idleTimeout`, kept by ticket heartbeats, and not kept by them after the claim; activity resetting the idle deadline while tunnel bytes without a client do not; tunnel bytes with a client; activity written at most every 30 s; `expired_max` despite activity; the frozen idle deadline while power cycling; `lease.renewed`; `lease_not_owned` for another principal and the owner; `lease_ended` with the reason on every operation; a repeated release; listing leases; tunnels closed before the board enters cleaning and before the ticket is granted; a failed and a throwing cleanup; a board unplugged during its lease; events stored with the IDs subscribers see; a failing command leaving SQLite, memory and subscribers unchanged; nested commands refused; a new engine rebuilding leases, deadlines and queue order from SQLite, and restarting a cleanup left running; invalid settings, reported once; event pruning; the least recently used of two free boards chosen; a board unplugged during its lease cleaned when it comes back and then granted, also a generic-serial board that comes back `unidentified`, and an `unidentified` board with `needs_cleanup` cleaned at startup; `setLeaseState` answering false on a lease that ended during the operation and `not_found` for an unknown one; a board unplugged during its cleanup cleaned again, with the void outcome ignored; a board with `needs_cleanup` cleaned at startup; excluded boards refused and returned as `disabled`; an `unidentified` outcome; an older ticket not taking the only board a younger one can use; idempotency keys kept across a restart with the lease or ticket they produced, a replay passing no check, a key reused with another body refused, and nothing stored for a refused request; a frozen idle deadline stored as null and a full `idleTimeout` after a restart, and the deadline stored when the operation ends; commands refused before `start` and after `stop`; no tunnel connection counted on an ended lease; events and effects run when an in-memory update throws. |
| `packages/server/test/leases/allocator.test.ts` | Preference order; a recoverable board chosen for a selector without an interface; overlapping selectors where the greedy choice would fail; all-or-nothing assignment; matchable statuses; `unidentified` boards for generic-serial selectors only; held boards only for their boardId; leased and uncleaned boards matchable but not allocatable; excluded boards never eligible; `assignQueue` (an older ticket served with another board so a younger one gets its only board, the oldest of two tickets for one board, a multi-item ticket skipped); 8 items over 16 boards with an impossible last item answered under 200 ms; `efuse_writable`; the details and messages of `noMatchingBoardError`. |
| `packages/server/test/api/flash.test.ts` | The flash and reset operations through their routes ([the API technical document](api-technical.md#tests)): the `busy` state with a frozen idle deadline and tunnel input refused, `board_busy_operation` to a second flash, a reset and a power action, the operation row and events, `flash_failed` with the lease still active. |
| `packages/server/test/leases/timers.test.ts` | `FakeClock` (timeouts in due order, wall steps without timeouts), `systemClock` (monotonic, timeouts and clearing), and `Timers`: order after a jump, ties, replacing and clearing keys, deadlines set by a callback, deadlines in the past, a throwing callback, `clearAll`, one clock timeout armed. |

Not covered: the `starving` and `allocating` ticket states and the `reenumerating` lease state beyond the frozen deadline, which plan U32, plan U16 and plan U6 drive; `BoardOperations.recover` and an operation interrupted by a shutdown; multi-item ticket heartbeats beyond one ticket; `systemClock` delays above `MAX_TIMEOUT_MS` (about 24.8 days), which would need a real wait.

## See also

- [The server technical document](server-technical.md): the tables, the clock, and the repository the scheduler writes through.
- [The API technical document](api-technical.md): selectors and `matchesSelector`, the error table, events.
- [Lease engine decisions](../decisions/leases.md).
- [Invariants](../invariants.md) 1 to 6.

The tunnel reports connections and traffic to `TunnelActivity`. Its decoder consults `LeaseEngine.acceptsTunnelInput` before applying data or settings while the lease is busy or power cycling.

## Simulated boards

The shared selector excludes the sim family from implicit family matches. The allocator includes a UART interface for each sim candidate. See [simulated boards](sim-boards-technical.md).

The cleanup handler must await simulator release before it returns a simulated board to the pool, so each new lease starts with the owner image. The cleanup pipeline releases the simulator after its last step (`CleanupBoards.begin` in `startServer`), and so does the wrapper `startServer` puts around a handler passed as its `cleanup` option.
