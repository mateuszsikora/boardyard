# API and shared contract decisions

Decisions taken while building the wire contract in `packages/shared` (plan U2): schemas, the error and exit-code tables, the operation registry, and the version range. What the contract contains is in [the API technical document](../features/api-technical.md).

## The shared package ships TypeScript source, with no build step

Status: decided

`@boardyard/shared` exports `./src/index.ts` directly. Node 24 strips types when the server imports it, Vitest and Vite compile it, and `bun build --compile` bundles it into the CLI binary (plan KTD18), so no consumer needs JavaScript output. TypeScript 7 only type-checks ([the decision](tooling.md#typescript-7-type-checks-the-workspace)). Node refuses to strip types inside `node_modules`, but pnpm links workspace packages by symlink and Node resolves the real path under `packages/shared`, so the import works.

This holds only while `@boardyard/shared` stays a workspace link, which puts two requirements on the units that package the code. The npm package of the CLI (plan KTD18) is bundled, with `bun build` without `--compile`, so it carries the shared code inside and has no dependency on the private `@boardyard/shared`, which could not be installed from npm. The server's Docker image (plan U20) keeps the workspace layout, or bundles the server; it does not use `pnpm deploy` or injected packages, which would copy `shared` into `node_modules`, where Node refuses to strip types (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).

**Rejected:** compiling to `dist/` with declaration files, because it adds a build step to every test run and a stale-output failure mode, while the two packagings above need none.

## Requests are strict, responses are tolerant

Status: decided

Request schemas are `z.strictObject`: an unknown field fails validation with `invalid_request` instead of being dropped. A selector is the clearest case: `{"chip": "esp32c6", "tag": ["psram"]}` with a misspelt `tags` would otherwise match every C6, and the agent would get a board without the peripheral it asked for.

Response schemas are `z.object`, which drops fields it does not know. A server announces that it supports older clients down to `clients.min`, and breaking changes go to a new path (`/api/v2`), so a field, an error code or an event type that a newer server adds must not break an older client. For the same reason the error body accepts any non-empty `code` (an unknown one exits 1 with the body's `retryable` and `hint`) and a body in the specification's format without `retryable` and `hint` (`BoardyardError.fromBody` fills them from `ERRORS`, or with `false` and `""` for an unknown code), and `parseEvent` and `parseEventList` skip unknown event types. `parseEventList` also sets aside, in `invalid`, an event of a known type that it cannot parse, so one such event never keeps a client from reaching the list's `cursor`. A selector echoed in a response is the one exception to dropping fields: `SelectorInResponseSchema` keeps them (the two forms with `.loose()`), because dropping a narrowing field changes what the selector means, and `{slot: "1-1:1"}` stripped to `{}` reads as "any board". A newer server may have written it (a server's own strict request schema refuses fields it does not know, so nothing else can add one), and a client only shows it or sends it back, never matches boards against it. The board ID format is not tolerated in the same way: like the other closed enums, it is checked with `BoardIdSchema` wherever a response carries a board ID (`Board.id`, lease items, operations, results, events), and changing it raises `MIN_CLIENT_VERSION`, so older clients fail with `client_outdated` instead of with a schema error. A `boardId` that fails the boardId form anyway stays in the attribute form as an unknown field rather than being dropped, so an echoed selector never widens.

The other enums in responses (board statuses, end reasons, unavailable reasons, …) stay closed: a client cannot act on a status it does not know. Adding a value to one raises `MIN_CLIENT_VERSION`, so older clients fail with `client_outdated` instead of with a schema error.

**Rejected:** strict schemas everywhere, because every additive server change would break the clients the server says it supports. **Rejected:** zod's default of dropping unknown keys in requests too, because of the selector case above. **Rejected:** passing unknown keys through (`.loose()`) in requests and in responses other than the selector echo, because the server would then store and echo data no schema describes, and a client would carry fields it cannot read. **Rejected:** stripping unknown keys from the selector echo, because it widens the selector, as above.

## The attribute form has no boardId field, not even an undefined one

Status: decided

A request selector in the attribute form may not carry a `boardId` key at all; the strict schema refuses it with `boardId must be a board ID such as c6-a1b2c3, or left out.`, also when its value is `undefined`. JSON has no `undefined`, so this only affects a JS caller that validates an object it built with `{ boardId: flags.board, … }`; such a caller leaves the key out instead.

**Rejected:** a `boardId: z.never().optional()` field in the attribute form, because its JSON Schema is `"boardId": {"not": {}}`: OpenAPI and the MCP tool schemas would show a field that can never be filled, and some function-calling backends refuse `not`. **Rejected:** `boardId: z.undefined().optional()`, because zod cannot represent `undefined` in JSON Schema at all.

## Families and chips are strings, not enums

Status: decided

`family` and `chip` are lowercase strings, with `FAMILIES` and `ESP_CHIPS` as constants for what v1 supports. A selector for a chip the farm has no board for, such as `{"chip": "esp32h2"}`, must reach the lease engine and fail with `no_matching_board` and the list of chips that exist (plan AE3); an enum would reject it earlier as `invalid_request` with no such list. A string also means that a new driver family or a chip esptool learns to detect is not a schema change for clients.

Espressif writes the chips `ESP32-C3`, and agents copy that. `by` takes this form in `--chip` and `--item` and sends `esp32c3`; the API refuses it in a selector, with a message that gives the name to use, and `esp32-c3` too, which is a valid string but no chip's name and would otherwise end in `no_matching_board` (#207). Responses and backups still take any such string.

**Rejected:** enums of the v1 families and the four M1 chips, for the two reasons above. **Rejected:** converting the name in the shared schema, because a request would then differ from the selector stored and answered.

## Selectors match the interfaces a board has, not the ones present now

Status: decided

`selectorMismatches` and `available.interfaces` read the types of a board's interfaces and ignore `present`. A native-USB board can lose its interface for a few seconds when it resets (`reenumerating`): firmware with its own USB stack does, while an ESP32-C3 or -C6 on its USB-Serial/JTAG kept its port through esptool's resets on a Raspberry Pi 4. Firmware that takes over USB replaces it with `usb-cdc` until cleanup flashes the idle firmware back. Selector matching describes the board, like its chip and tags; whether a board can be granted right now is decided by the lease engine from its status (plan KTD12), and a cleanup that cannot bring the board back ends in `unreachable` or `error` (plan U15), not `free`.

**Rejected:** matching only interfaces with `present: true`, because a selector for `usb-serial-jtag` would then fail with `no_matching_board` while the board is merely re-enumerating, or wait for a board that cleanup is about to restore.

## A boardId selector needs allowEfuseWritable too

Status: decided

A board with the `efuse_writable` capability matches only a selector with `allowEfuseWritable: true`, including a `{boardId}` selector. The specification says an agent "never gets one by accident", and a board ID copied from `by boards` or an old script is exactly such an accident: the owner may have turned protection off since.

**Rejected:** letting a `boardId` selector imply the opt-in, because the ID alone does not show that the agent knows the board can be damaged.

## Capabilities are an object with fixed keys

Status: decided

`capabilities` is `{serial, reset, bootloader, flash, power, power_cycle, jtag, efuse_writable}`, with `power_cycle` one of `real`, `emulated` and `none` and the others booleans. Plan KTD14 needs a board without real power to advertise that `cycle` works but is emulated, which a plain list of names cannot say, and a fixed-key object shows every capability in the OpenAPI document and the MCP tool schemas.

**Rejected:** a list of capability names with a separate `powerCycle` field, because the power cycle would then be described in two places.

## Errors carry retryable and hint, and map to the spec's exit codes

Status: decided

The error body keeps the specification's `code`, `message` and `reason` and adds `retryable`, `hint` and optional `details`, all filled from one table (`ERRORS`), so an agent can decide what to do without parsing the message. `retryable` means that sending the same request again later, unchanged, may succeed. It is a hint, not a promise: `flash_failed`, `operation_failed` and `internal_error` are retryable because a flaky cable or a timeout passes, but a bad image fails the same way every time. So a client resends on its own, and only a bounded number of times, an operation whose `resend` in the registry is `safe`, or `with-idempotency-key` when its request carries `Idempotency-Key` (`createLease`, plan KTD11: without the header a resend may create a second lease); never one marked `never` (reset, power and flash, which a resend would run again and which wear flash, plan KTD24); anything else it reports. A resend of a release or a cancel whose first answer was lost meets an ended lease or ticket, which the specification refuses for every request, so the registry names that answer (`doneAnswer`: `lease_ended` with reason `released`, `ticket_cancelled` with reason `client`) and `isDoneAnswer` lets the client report success rather than the error. `ticket_cancelled` carries who cancelled the ticket as its `reason`, the same values as `by` in the `ticket.cancelled` event. `board_busy_operation` is retryable (the operation finishes); `ticket_expired` and `cursor_expired` are not, because the same heartbeat or the same cursor fails forever, and their hints say which other request to send (a new lease request, a read without the cursor).

Exit codes stay the specification's 0 and 2 to 7, plus 1 for every failure they do not cover (authentication, network, ownership, server errors). Errors the agent fixes by changing its input (`invalid_request`, `board_required`, `board_not_in_lease`, `payload_too_large`, `image_rejected`) exit 2; failures of the board or an operation on it (`capability_missing`, `board_busy_operation`, `tunnel_in_use`, `board_unavailable`, `flash_failed`, `operation_failed`, `interrupted`) exit 6; `ticket_expired` and `ticket_cancelled` exit 4 with `queue_timeout`, because waiting in the queue ended without a lease. The table also holds codes that only a client produces (`queue_timeout`, `server_unreachable`, `client_outdated`), so `--json` output has one error format whatever failed.

Beyond the specification and plan KTD17, the table adds `invalid_request`, `forbidden`, `not_found`, `ticket_not_owned`, `ticket_cancelled`, `board_required`, `board_not_in_lease`, `tunnel_in_use`, `board_unavailable`, `payload_too_large`, `operation_failed`, `cursor_expired` and `internal_error`, each a failure that plan U4 to U16 describe without naming a code.

`client_outdated` is a client-only code, like `queue_timeout` and `server_unreachable`: the CLI and the MCP server compare their own version with `GET /api/version` at startup, as the specification says, and the server never answers with it, so it has no HTTP status. The server cannot know a client's version anyway, because no request carries one.

**Rejected:** a boolean `idempotent` in the registry, because it could not say that `createLease` is safe to resend only with a key, nor that a resent release is answered `lease_ended`. **Rejected:** answering a repeated `DELETE` with 204, because the specification refuses every request for an ended lease. **Rejected:** new exit codes for authentication or ownership errors, because the specification fixes the list and the code in `--json` output already tells them apart. **Rejected:** a client-version header that the server checks on every request, because the startup check already covers it and every client would have to send the header correctly. **Rejected:** 426 (Upgrade Required) for `client_outdated`, because RFC 9110 requires it to carry an `Upgrade` header naming the protocol to switch to, and a client version outside the range is no protocol upgrade.

## The operation registry lists only routes that are specified

Status: decided

`OPERATIONS` holds the routes of the specification's API table, `GET /leases` and `GET /events` from plan U11, and `/api/version`, `/healthz` and `/api/v1/openapi.json`. No owner route is registered yet: the plan names owner operations (board retry, identify, tokens, settings) but not their paths, and each unit that builds one adds it to the registry first, as plan KTD13 asks. `WS /events` and `GET /events` share a path and are two entries told apart by `transport`.

No two entries may overlap, that is, be matched by one request (`/boards/:id` and a later `/boards/slots` would): Hono runs overlapping routes in registration order, while `findOperation` prefers the literal one, so the scope middleware could check one route and the server run another. A test refuses overlaps, so a later unit picks a path that does not overlap (`/slots` rather than `/boards/slots`).

**Rejected:** registering guessed paths for the owner routes now, because later units would then either follow paths nobody designed or change them.

## An owner's ticket is an ordinary ticket and grants an ordinary lease

Status: decided

A ticket has mode `normal` or `long`, never `hold`. Plan KTD12 says an owner who wants a board that is leased "either force-releases it first or queues an ordinary ticket", and plan U26 offers the same two choices in the UI, so a queued owner request is granted like anyone's: a `normal` lease with its `idleTimeout`. The owner turns a granted lease into a hold, or creates a hold on a free board, through the hold operations of plan U26, which no ticket models. This keeps a ticket's `idleTimeout` always set and a hold always created on a board the owner already has.

**Rejected:** a `hold` mode on owner tickets, because a queued hold would grant a lease without `idleTimeout` to a browser tab that may be closed by then, and plan KTD12 rules out priority or special tickets.

## Flash upload parts are told apart by name

Status: decided

A flash upload has a single `.bin` in the part `image`, or a build directory in parts `files`, one per file with its relative path as the filename. `multipartTextFields` removes exactly those two names and passes every other part to the strict `FlashOptionsSchema`. Removing parts by the shape of their value (anything that is a file, or an array of files) was tried first, and each shape it missed let a text field disappear: an `offset` sent as a file part was removed with the files, the schema passed, and the image would have been flashed at the default address.

**Rejected:** removing parts by the type of their value, for the reason above. **Rejected:** one part per build file named after the file, because the server could then not tell a file from a text field without knowing every file name in advance.

## Log reads answer JSON

Status: decided

`GET /leases/:id/log` and the captures of flash and reset return a `LogRead` object: timestamped entries and markers for `lines`, base64 data for `raw`, and in both a `cursor` and a `truncated` flag. The MCP `read_serial` tool (plan KTD19) and `by --json` need the cursor and the truncation in the same answer as the data, and a JSON body keeps one shape for the API, the captures, and the OpenAPI document. A cursor always starts with `c_`, so `since` tells it from a timestamp by its form, and a malformed time such as `2026-11-27` fails as `invalid_request` instead of being read as a cursor and answered with `cursor_expired`.

**Rejected:** `text/plain` and `application/octet-stream` bodies with the cursor in a header, because every client would need a second code path for these routes, and a capture embedded in a flash result could not use headers at all.

## The client range ends at the server's minor

Status: decided

`GET /api/version` reports `clients: {min, below}`. `below` is the lowest prerelease of the minor after the server's (`0.4.0-0` for a `0.3.2` server): a client of a later minor may send request fields this server does not know, which its strict request schemas would refuse as `invalid_request` (exit 2), so the client is refused up front with `client_outdated` (exit 7) and a message that names the version. The lowest prerelease, not `0.4.0`, because by semantic versioning `0.4.0-rc.1` precedes `0.4.0` and would pass. Request fields are therefore added in minor releases only, never in patches. A prerelease server (`0.4.0-rc.1`) stops at its own release instead (`below: "0.4.0"`), because the final `0.4.0` client may carry fields added after the candidate; a later candidate of the same release still passes, which is accepted for test builds. A `min` above the server's own version makes `supportedClientRange` throw, so a mistaken `MIN_CLIENT_VERSION` stops the server at startup instead of refusing the clients below `min`, the one built from the same commit included. `min` is `MIN_CLIENT_VERSION`, raised by hand when a server change breaks older clients. Every package has the same version (plan KTD21), so a client and a server from one release always agree, and the owner updates the server before the agents' CLIs.

`isClientSupported` returns false for a client version that is not a semantic version (`dev`), and for a range whose bounds are not, rather than throwing: the version comes from the client and the range from the network, and an exception there would surface as an unexpected failure instead of `client_outdated`.

The answer lists the API versions the server serves (`apis: ["v1"]`) rather than one value, and a client checks that its own `API_VERSION` is among them (`isServerCompatible`). A server that adds `/api/v2` keeps `/api/v1` for at least one major release, as the specification says; with a single `api` field, it would have to report one of the two and break the clients of the other at startup.

**Rejected:** accepting clients up to the server's next major, because a newer client's request fields would then fail as `invalid_request`, which tells the agent its request is wrong when the server is merely older. **Rejected:** a client that checks the server's version before sending each newer field, because every optional field would need its own version gate in the CLI and the MCP server. **Rejected:** raising `min` to the server's major (`1.0.0` for a 1.x server) automatically, because the specification keeps an old API path working for at least one major release, so clients of the previous major may still be served. **Rejected:** accepting only clients of exactly the server's version, because a server patch release would then break every agent until its CLI is updated too.

## The owner routes of M1 are status, force release and settings

Status: decided

Plan U4 needs `boardyard admin status` before an update, an admin command that changes the scheduler's state, and a configurable lease limit, so it registers four owner routes: `GET /status` (active leases of every mode and the queue length), `POST /leases/:id/force-release` (ends any lease with `revoked_by_user`, detail `force_release`), and `GET` and `PATCH /settings` (the lease settings `maxDuration`, `ticketTtl` and `leaseLimitPerToken`). Force release is a `POST` on its own path, not `DELETE /leases/:id` with owner scope, because one path keeps one scope (a test refuses overlaps) and the agent's release keeps its own ownership check (the leases decision on owner operations). A repeated force release meets `lease_ended` with reason `revoked_by_user`, its `doneAnswer`, and `boardyard admin lease release` reports success then, as every client of the registry does, while a lease that ended another way stays an error (exit 5). The settings answer is the whole set of lease parameters in force, so a client sees what applies without a second request.

**Rejected:** settings as environment variables, because the UI of plan U25 edits them while the server runs and two sources would disagree. **Rejected:** a `/admin/` prefix for owner routes, because from M2 the owner's browser calls the same routes and the scope, not the path, says who may.

## The OpenAPI document is committed and checked by a test

Status: decided

The specification wants the OpenAPI document generated from the backend and also in the repository. `boardyard openapi --out openapi.json` writes `packages/server/openapi.json` from the same app the server runs, and `test/api/version.test.ts` fails when the committed file differs from what the code generates, the way the schema snapshot test guards migrations. Its `info.version` is the API version (`v1`) rather than the server version, so a release bump does not change the file. Biome skips it, so its formatting stays `JSON.stringify`'s and the test compares text.

**Rejected:** generating the file in CI and committing it from there, because a pull request would not show its own API change.

## The board list is built from the database until drivers report boards

Status: superseded

Replaced by [the API shows presence and ttys from the board registry](boards.md#the-api-shows-presence-and-ttys-from-the-board-registry).

`GET /api/v1/boards` exists from plan U4, because the principal seam and the admin socket need a route to prove that a request without credentials reaches the API and that an admin command shows without a restart. Until the device layer and the drivers exist (plan U5, plan U6), `boardViews` derives what they will report: capabilities from the family (an ESP board resets, enters the bootloader, flashes and power cycles by RTS reset), `present` from the status, and no tty. The response already has the shape of `BoardSchema`, so plan U6 replaces the derivations without changing the contract.

**Rejected:** a placeholder board list with fewer fields, because `BoardSchema` is the contract and clients would parse two shapes.

## Simulated boards are boards of the sim family that the owner defines

Status: decided (#42)

The owner wants to test firmware on chip models the farm does not have, and to try code that may hang a board on a simulator first, since a hung simulator needs no one to cut its power. So a simulated board is a board the owner defines in the UI (chip, MAC, initial flash image, the fields plan U36 lists), on any farm, the production one included, and not a mode of the server. There is no environment variable or on/off switch for simulation: a farm on which nobody defined a simulated board has none. A board's simulator (an esp32sim process) starts when a lease needs the board, not when the server starts, so a defined board that nobody leases costs nothing. Defining a simulated board is an owner operation of the registry (plan KTD13): the UI calls it, and the end-to-end suite calls the same operation over the API or `boardyard admin`, so CI needs no setting of its own.

A simulated board has the family `sim`, which the farm sets and the owner cannot, so an agent always sees in the board, and in its lease, which kind it got. Selection follows `by run --chip esp32c6` (silicon) and `--family sim` (the simulator) of the specification: a selector matches a `sim` board only when it names it, with `family: "sim"` or with the board's `boardId`, the way an `unidentified` board serves only generic-serial selectors (plan KTD12). `{chip: "esp32c6"}` therefore never gets a simulator, not even when every physical C6 is busy, so a test of peripherals, RF, timing, flash wear or a power cycle cannot pass on a simulator by accident; `{family: "sim", chip: "esp32c6"}` asks for one.

A `sim` board is still an ESP board to everything but the transport: the esp driver drives it, through esptool on the RFC2217 loopback of plan U36, and its capabilities, cleanup, idle firmware and flash health are an ESP board's. Code that branches on `family === "esp"`, such as `capabilitiesOf` and the flash wear in `packages/server/src/api/boards.ts`, has to take `sim` in as well.

This replaces the explicit dev or CI setting of plan KTD16 and the setting the sim source of plan U36 reads; the transport of plan KTD16 stays (the esp32sim virtual serial transport and the in-process RFC2217 endpoint for esptool). Where a simulator runs, on the RPi as plan U36 builds it or on a provider machine as the specification describes, changes neither how simulated boards are defined nor how they are chosen.

**Rejected:** an environment switch such as `BOARDYARD_SIM_BOARDS`, because it would make simulation a property of the deployment instead of the boards, and adding one simulated model would need a restart. **Rejected:** the tags `physical` and `simulator`, because tags are the owner's labels in `board_settings` and nothing would keep a tag `physical` off a simulated board, while the family is set by the farm and selectors already match it. **Rejected:** simulated boards as candidates for selectors that name no family, because an agent asking for a chip would get a simulator exactly when the farm is busy and report a result silicon never gave. **Rejected:** starting every simulator when the server starts, because each esp32sim process costs memory whether or not anyone leases its board.

## An agent lists only its own leases

Status: decided (#10)

`GET /api/v1/leases` answers the caller's own leases whatever its scope, and `owner=me` (its only value) says so explicitly without changing the answer. Every agent route on one lease refuses another owner's lease with `lease_not_owned`, the owner's included (the leases decision on owner operations), so a list of other tokens' leases would show what no agent route lets the caller use. The owner's view of every active lease is `GET /api/v1/status`. The parameter stays in the contract because the plan and the CLI name `?owner=me`, and an owner listing with another value can be added beside it later without changing what `me` means.

**Rejected:** every owner's leases without `owner=me`, because an agent would then read other tokens' leases (their boards, selectors and deadlines) through a route while every route on those leases refuses it; the label of a lease that holds a board is shown beside the board ([the decision](#every-token-sees-the-label-of-a-boards-holder)). **Rejected:** refusing the request without `owner=me`, because it adds an error for a request whose answer is already clear.

## Every token sees the label of a board's holder

Status: decided (#148)

`holder` in `GET /boards` (and so `by boards`, `list_boards` and the web UI) carries `label`, the label of the lease that holds the board, or null, for every token and not only for the lease's own. One person often runs several agents, or one agent several `by exec` sessions, under one token name, and the owner, the token name, the lease ID and the deadlines do not tell their leases apart; the label the agent gave the lease does: `held by laptop-claude (uart-tout-c6) until …`. Every token is issued by the farm's owner, so another token's label tells a token nothing its owner would keep from it, and `holder` already shows another token's name and lease ID. A label is free text an agent writes to find its lease again, so an agent should not put in it what it would not show the rest of the farm, and an agent reading another lease's label reads data another agent wrote, not instructions. Because `by boards` prints it in a table and agents read it, `LeaseRequestSchema` refuses a label with a control character (U+0000 to U+001F, U+007F to U+009F), the line and paragraph separators U+2028 and U+2029, and the marks that change the direction of text (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069): a newline would add a fake row to the table, an escape would reach a terminal, a separator ends a line in some tools, and a direction mark can make a label read as something else. `by boards` shows any such character in a label stored before as `?`. The characters are listed as plain escapes in `LABEL_UNSAFE_CLASS`, not as `\p{Cc}` and `\p{Cf}`, because the pattern goes into the JSON Schema of the MCP tool `acquire` and not every function-calling backend reads `\p{…}`; the rest of `\p{Cf}` (zero-width characters, a soft hyphen) can hide part of a label but cannot fake a row or reverse text.

`label` is a required field of `Holder` (null without a label), so a client with it cannot read `GET /boards` of a server without it. It ships in a minor release (0.4.0), as a required response field must: a server of an earlier minor refuses that client with `client_outdated` ([the version range](#the-client-range-ends-at-the-servers-minor)) instead of a schema error, and it is not backported to a 0.3.x patch.

This does not change [the list of leases](#an-agent-lists-only-its-own-leases): `GET /leases` still answers the caller's own leases, because a list of other tokens' leases would carry their boards, selectors and deadlines too, and every route on those leases refuses the caller; only the label of a lease that holds a board is shown, beside the board.

**Rejected:** the label to the lease's own token only (null for others), because the person telling parallel leases apart may look from another token, and the owner who issued every token already sees every label in the web UI (`/queue`, `/sessions`). **Rejected:** a separate field or route for the caller's own labels, because `by boards` would then need a second request to name a board's lease.

## An agent sees the events of its own leases and tickets, and of boards

Status: decided (#10)

`GET /events` and `WS /events` apply one rule. A principal with owner scope sees every event, because the owner's UI (plan R26) shows the whole farm live. Any other principal sees an event whose stored `lease_id` names a lease it owns, else whose `ticket_id` names a ticket it owns, and every event that names neither: the board events (`board.status`, `board.added`, `board.removed`), which the spec's table lists for agents and which say when a busy board may free up. The rule reads the event row's columns, not its `data`, and the scheduler hands the same columns to subscribers, so a live event and the same event read later are seen by the same principals. In M1 the development principal has owner scope, so every HTTP client sees every event. From #23 that principal is gone: an agent token has agent scope only, and the owner's session sees every event.

**Rejected:** every event to every agent, because other tokens' tickets (granted, cancelled, expired, unsatisfiable), renewals and lease ends would reach the stream while the lease and ticket routes refuse them. Who holds a board, with its lease ID, is not the reason: `GET /boards` shows every agent each board's `holder`, and `board.added` carries the same board. **Rejected:** filtering by the IDs in `data`, because each event type would need its own rule and the stored columns already say which lease or ticket an event is about. The cost is that an emitter must set the `lease_id` or `ticket_id` column of an event about a lease or ticket, or every token sees it; `board.interface_changed`, whose `data` names a lease, is the first such case (plan U6, plan U12).

## A cursor below the highest pruned event has expired

Status: decided (#10)

`pruneEvents` records in the `setting` row `events.prunedThrough` the highest event ID it ever deleted, before it deletes, and `GET /events?since=` answers `cursor_expired` (410, not retryable) for a `since` below that mark, because events after it may be gone. A `since` equal to the mark holds although its own row is gone: no ID above the mark was ever deleted. A `since` above the mark must name a stored event, since rows above the mark are never deleted and a missing one never came from this store (a database restored from a backup, another server). The hint tells the client to read again without the cursor.

Pruning is selective: a notification is kept while unread and 30 days after it is read (plan U28), while the events around it go after 30 days. A rule that only asked whether the `since` row still exists would accept a cursor that names a kept notification while the events after it were deleted, and the client would miss them without a sign; it would also refuse the cursor of a client on an idle farm, whose last event aged out while nothing was missed. The mark answers both correctly with one setting read and, above the mark, one primary-key lookup. Writing it before the delete means a crash in between leaves it too high, refusing some cursors needlessly, never too low. It lives in the database, so a backup carries it with the events it describes.

A read without `since` starts after the mark too, not at the oldest stored row, and its cursor is never below the mark (the newest stored ID or the mark, whichever is higher). Otherwise a kept notification below the mark would come back as the cursor, the next read with it would be refused, and a client following the hint (read again without the cursor) would get the same cursor again, forever. Below the mark the stream has gaps anyway; the UI's unread notifications get a route of their own (plan U28) instead of the event stream.

**Rejected:** reading from the oldest stored row without `since`, because of that loop. **Rejected:** accepting any `since` whose row exists, because of the kept notification above. **Rejected:** comparing `since` with the oldest kept ID, because a kept notification can be older than the gap pruning left. **Rejected:** answering an expired cursor with an empty list, because a client would then wait forever on a cursor nothing follows.

## WS /events is live only

Status: decided (#10)

`WS /events` sends the events committed after the socket opened and nothing older; it takes no `since`. A client that must not miss events connects first and then reads `GET /events?since=<last ID it has>`, skipping IDs it already has: the server subscribes before the client can send its next request, so the two overlap and leave no gap. The stream then has a single error path, the close codes, and `cursor_expired` stays an HTTP answer with a body, which a refused WebSocket upgrade cannot carry (the node adapter writes no body). A subscriber with more than 1 MiB unsent is closed with 1013 rather than buffered without bound, and recovers the same way.

**Rejected:** a `since` on the upgrade that replays the gap, because an expired cursor would have to be reported in a frame or by a close code of its own, a second error path for the same case. **Rejected:** buffering without a limit for a slow subscriber, because one stalled client could hold the server's memory.

## An idempotency key names one request, compared after defaults

Status: decided (#10)

A `POST /leases` with an `Idempotency-Key` stores the key with the SHA-256 of the request after the schema's defaults, as JSON with sorted keys, in the transaction that creates the lease or ticket. A repeat with the same hash within 10 minutes gets that lease or ticket as it is now, with the same status code kind (201 for a lease, 202 for a ticket), and passes no check, so a retry never meets a `lease_limit` its first request caused. A repeat with another body is `invalid_request`, because the client reused a key for a different request and would otherwise be handed a lease for a selector it did not send. Comparing after defaults lets a client add `idleTimeout: 300` on a retry without the request counting as different. A request that failed stores nothing, since there is nothing to return the second time.

**Rejected:** a new error code such as `idempotency_key_reused`, because `invalid_request` already means a client error that resending unchanged cannot fix, and the message names the key. **Rejected:** ignoring the body and returning the stored lease for any request with the key, because a client bug that reuses keys would then get the wrong board silently. **Rejected:** storing the key after the lease, in a second transaction, because a crash between the two would let the retry create a second lease (plan KTD11).

## A lease list holds the newest 100 leases by default

Status: decided (#10)

`GET /api/v1/leases` takes `limit` (1 to 1000, 100 by default) and answers the newest `limit` leases that match its filters, oldest first. Leases are never deleted, so without a bound a request without `active` would return every lease a token ever had, built with a few queries per lease on the server's one thread; in M1 every HTTP client is the one `development` token, so that history is the whole farm's. An agent resuming after losing a lease ID asks for its active leases, which the per-token limit keeps to a handful, so the default never cuts that answer short. The route builds the boards and running operations of all listed leases with one query each.

**Rejected:** `active` defaulting to `true`, because `active` absent already means both, and changing that would make `active=false` the only way to see an ended lease while the schema documents three values. **Rejected:** a cursor for paging through all history, because no client needs more than the recent leases yet, and the owner's history view (plan U25) can add one beside `limit` without changing it.

## Session log limits and usage share an owner resource

Status: decided (#30)

The owner reads session log usage, free disk space and effective retention limits together at `GET /api/v1/settings/logs`. PATCH on that resource changes either limit. The Settings section in plan U25 can fetch storage measurements when opened. Existing clients of the lease settings resource keep their response schema and incur no filesystem reads.

**Rejected:** extending `GET/PATCH /api/v1/settings` with a logs section, because reading lease defaults would then require measuring indexed segment files and a filesystem error could prevent access to those defaults.

## Flash uploads are parsed as a stream with @fastify/busboy

Status: decided (#14)

`POST /leases/:id/flash` reads its multipart body with `@fastify/busboy` (MIT, no dependencies), part by part, writing each file to the upload's own directory under a name the server picks. A `Content-Length` over the limit is refused before anything is read, and a body without one once more than the limit has arrived, so an oversized upload is never held in memory (plan U13). The route's body schema in the OpenAPI document is a plain JSON Schema object rather than a zod schema, so `@hono/zod-openapi` adds no form validator, which would parse the whole form into memory before the handler runs. The limit is the 16 MiB image limit plus 64 KiB for the multipart framing and the text fields, so a merged image of exactly 16 MiB still fits; the parts themselves are held to 16 MiB by the image check.

**Rejected:** Hono's `parseBody` and its `bodyLimit` middleware, because both buffer the body (`bodyLimit` reads a chunked body into memory before the route runs). **Rejected:** a multipart parser of our own, because the format's edge cases (boundaries split across chunks, quoted parameters, `filename*`) are what a maintained parser is for. **Rejected:** a limit exactly equal to the image limit, because a 16 MiB image could then never be uploaded.

## The owner's views read owner routes of their own

Status: decided (#26)

The web UI's views (plan U25) need what no agent route answers, so each gets an owner route that does not overlap an agent one: `GET /slots` (every recorded slot that is a slot now, empty ones included, so the board grid is laid out by slot; [the boards decision](boards.md#the-slot-list-shows-only-what-is-a-slot-now)), `POST /tickets/:id/remove` (the engine's existing `removeTicket`; the queue itself, `GET /tickets`, was an owner route too until agents needed their own tickets, [the decision](#an-agent-lists-its-own-waiting-tickets-and-the-owner-every-one-with-ownerall)), `GET /leases/:id/session-log` (a lease's log for the owner) and `WS /boards/:id/preview` (the serial preview). The log read is a route of its own rather than the agent's `GET /leases/:id/log` with owner scope, because every agent operation on a lease checks ownership and counts as activity (the leases decision on owner operations), while the owner must read any lease's log, an ended one included, without keeping it alive. The removal is a `POST` on its own path, as force release is, because one path keeps one scope; a repeat answers `ticket_cancelled` with reason `owner`, its done answer.

**Rejected:** `/boards/slots`, which overlaps `GET /boards/:id` (the registry decision). **Rejected:** letting the owner's session through the agent's ticket and log routes, because the owner would then need an exception in every ownership check, and a UI action would count as the agent's activity.

## The owner lists every lease with owner=all on the agent's route

Status: decided (#26)

The Sessions view lists every owner's leases, active and ended, with `GET /api/v1/leases?owner=all`, which the agent's route answers only to a principal with owner scope; an agent token gets `forbidden`. The route already filters, limits and builds the `Lease` answers the view needs, and the decision on agent lease lists kept `owner` in the contract so that another value could be added beside `me` without changing it. `GET /status` stays the list of active leases before an update.

**Rejected:** a separate owner path such as `/leases/all`, which overlaps `GET /leases/:id`. **Rejected:** answering every owner's leases to the owner without `owner=all`, because `owner=me` and no `owner` mean the caller's own leases for every principal.

## An agent lists its own waiting tickets, and the owner every one with owner=all

Status: decided (#162)

`GET /api/v1/tickets` is an agent route that answers the caller's own tickets waiting in the queue, as `GET /api/v1/leases` answers its own leases; `owner=me` says so explicitly, and `owner=all`, every owner's queue, is answered only to the owner's session (the web UI's Queue page), which has owner and agent scope, while an agent token gets `forbidden`. The admin socket, which has owner scope alone, no longer reaches the route, as it never reached `GET /leases?owner=all`; no `boardyard admin` command lists tickets (`admin status` counts them through `GET /status`). `by leases` needs it: an agent that checks it holds nothing before it finishes, or finds its work again after a restart, has to see a ticket another `by` or `by mcp` with its token still waits with, and no agent route listed tickets. One path keeps one scope, so the owner's queue moved onto the agent's route with the same `owner` parameter as the lease list ([the decision](#the-owner-lists-every-lease-with-ownerall-on-the-agents-route)), and the web UI sends `owner=all`. A ticket's position counts every owner's tickets ahead of it, which `GET /tickets/:id` already tells its owner. The cost is a change to v1: `GET /tickets` without `owner` used to answer the owner's session every owner's queue and now answers its own tickets, usually none, without an error, so a script on the owner's session or a browser tab still running the old web UI during an update sees an empty queue until it sends `owner=all` or reloads.

**Rejected:** a separate agent path such as `/tickets/mine`, which overlaps `GET /tickets/:id`. **Rejected:** putting the caller's tickets into the answer of `GET /leases`, because a lease list would then change shape and carry a second kind of object, and `list_my_leases` returns that answer as it is. **Rejected:** keeping `GET /tickets` without `owner` as every owner's queue for the owner, because `owner=me` and no `owner` mean the caller's own on both lists, for every principal.

## Lease settings have maxima in the shared schema

Status: decided (#26)

`LeaseSettingsUpdateSchema` bounds each setting with `LEASE_SETTING_MAX`: `maxDuration` at 604 800 s (7 days, the spec's default maximum of a long lease: a normal lease should not outlast one), `ticketTtl` at 3 600 s, `leaseLimitPerToken` at 100 and `starvationTimeout` at 86 400 s (a day). The long-lease settings of plan U27 have their own: `longLeaseMaxDuration` at 2 592 000 s (30 days, above the spec's default of 7 days, which the owner may raise) and `longLeaseLimitPerChip` at 100 boards, or null for no cap. The spec gives no maxima for the first four, so the bounds are ours, chosen far above any useful value so that only a typo (a value in milliseconds, an extra zero) is refused. The web UI's Settings view checks the same constant before it sends, and the server refuses more with `invalid_request` whoever sends it.

**Rejected:** bounds in the web UI only, because `boardyard admin` and a hand-written request would still store a value that makes no lease end for years. **Rejected:** minima above 1, because a test farm may want a ticket to expire within seconds.

## Preview frames are JSON text with the board's bytes decoded on the server

Status: decided (#26)

`WS /boards/:id/preview` sends JSON text frames: `source` when the preview's source changes, and `data` with the bytes decoded as UTF-8 by a streaming decoder per source and the server's time of the read. The plan's log view shows one row per line with its Raspberry Pi timestamp, so the time is taken where the bytes are read, and a decoder that streams on the server keeps a character split across two reads whole. The `source` frame tells the browser why there is nothing to show (unplugged, being cleaned, blinking) instead of leaving it to guess.

**Rejected:** binary frames of raw bytes, because the browser would have to stamp them with its own clock and the reason for silence would need a second channel. **Rejected:** replaying the session log first, because a board no lease holds has no session log, and the view is a live preview, not the log, which the Sessions view downloads.

## The owner's power action waits for a power backend that cuts VBUS

Status: postponed

The spec's Boards view lists a power action for the owner, but every v1 slot has the `none` backend (plan Key Decisions, KTD14): a power cycle is an RTS reset, and `off` and `on` are `capability_missing`. An owner route would only reset a board, which the manual cleanup and identify already cover, so neither the route nor the button is built; the Settings view shows each slot's power read-only. The uhubctl backend and the power verification run since plan U29 ([the decision](boards.md#power-verification-runs-in-v1-reads-the-heartbeats-uptime-and-tests-one-slot-per-hub)), but the owner's power action waits for a hub on which a slot gets verdict `per-port`; the Settings view's only power action is "Check again", which runs the verification.

**Rejected:** an owner route that resets a free board as its "power cycle", because the owner would read a reset as a power cycle that never happened.

## A repeat within an hour counts on the unread notification

Status: decided (#29)

The same event for the same board or host within an hour is one notification with a count (plan U28). Two notifications are the same when their type, board and discriminator match, and the discriminator holds everything the notification's text is built from: the status and unavailable reason of `board.status`, the `kind` and message of `board.flash_health`, the lease, end reason and detail of `lease.ended`, the version of `server.new_version`, the message of any other event; only `server.host_health` keys on its `kind` and threshold, so its text keeps the first reading. The text and the data come from the first event, so a key any narrower would let a repeat with another cause (a board in `error` that is later `flash_worn`, another lease of the same board) hide behind the first one's text. A repeat counts on the newest unread notification with that key whose last occurrence is within the hour, and moves that occurrence to now, so a board that keeps failing stays one item while nobody looks. A repeat after the owner read the item starts a new one: reading it said "seen", and a new failure after that needs the counter again. Every repeat is still an event of its own in `GET /events`; only the `notification` column of its row stays 0.

The count lives on the event row (`notification_key`, `notification_count`, `notification_last_at`), not in a table of its own, because the plan makes notifications a filtered view over the event store.

**Rejected:** a key of the status alone (or the end reason alone), because of the hidden causes above. **Rejected:** grouping at read time (counting the events of the same key within an hour of each other), because marking a group read would have to mark every row of it, and a group's boundaries would move as events are pruned. **Rejected:** counting a repeat on an item the owner already read and marking it unread again, because the item would jump back to the top with an old first time and the owner's "read" would be lost. **Rejected:** an hour from the first occurrence instead of the last, because a board failing every 20 minutes would then add a new item every hour while unread.

## The notification list is ordered by the last repeat and grows by its limit

Status: decided (#29)

`GET /notifications` lists the newest first by when each notification last happened, then by ID, and "show more" asks again with a higher `limit` rather than with a cursor. Ordering by the last repeat puts a board that is failing right now at the top, even when its item was started an hour ago. A cursor over an order that changes with every repeat would skip or repeat items between pages; the list is small (unread ones and those read in the last 30 days), so reading 100 instead of 50 costs nothing worth a cursor.

**Rejected:** ordering by the ID of the first event, because a repeated failure would stay below newer, quieter notifications. **Rejected:** a `before` cursor, because of the moving order above.

## A failed or tainted board is an event of level error

Status: decided (#29)

`board.status` to `error` or `tainted` has level `error`, to `unreachable` level `warning`, and every other status `info`; before, all three had `warning`. The notification list shows the level of its event, and the plan's list has three levels for a reason: a board that failed a check or whose eFuses changed is out of the pool until the owner acts on it, while an `unreachable` board waits for a button press and is often fine afterwards.

**Rejected:** a level of the notification separate from its event's, because the same failure would then be `warning` in `GET /events` and `error` in the list.

## A lease end is a notification when its board caused it or a long lease expired

Status: decided (#29)

`lease.ended` is a notification for `board_removed`, `board_replaced` and `board_error` (a failed power cycle included, with detail `power_cycle_failed`), whatever the lease's mode, and for a long lease that ended any other way than `released` or `revoked_by_user`. A board pulled mid-lease is thus on the counter (the plan's verification of U28). A release is what the agent asked for, and a force release what the owner did; neither needs telling. A `server_restart` end of a normal lease is not a notification: the restart itself is what the owner did or saw.

**Rejected:** a notification for every `lease.ended` of level `warning` or above, because `server_restart` would then add one item per lease after every update.

## The version check reads the release list, not the latest release

Status: decided (#29)

The version check asks `GET /repos/mateuszsikora/boardyard/releases?per_page=20` and takes the highest version among the releases that are no draft and have no semantic prerelease part. `/releases/latest` would be one request with one answer, but it skips GitHub prereleases, and the release workflow publishes every `0.x` version as one (docs/guides/development.md, "Releases"), so until 1.0 it would never find a release. A semantic prerelease (`1.0.0-rc.1`) is skipped unless the server runs one itself, so a stable farm is not told about release candidates.

The check runs at most once a day, a minute after the start at the earliest, and each version is announced once (`versionCheck.notified`). A failure logs one warning until a check answers again and stores no notification: a farm without internet would otherwise show a new item, or a new log line, every day.

**Rejected:** `/releases/latest`, because of the prereleases above. **Rejected:** a notification when the check fails, because the owner can do nothing about a farm that is offline on purpose.

## One incident is one notification

Status: decided (#29)

Some incidents store two events that would each be a notification: the deep flash test that fails emits `board.flash_health` `flash_worn` and the board's `board.status` `error` with detail `flash_worn`; a failed power cycle sets the board `error` and ends its lease `board_error`. The owner would see two items and the counter go up by two for one thing to do. The `board.status` of such an `error` is therefore no notification (`boardStatusNotifies`): its detail says another notification of the same incident names the cause, `flash_worn` for the flash test and `power_cycle_failed` for the power cycle, which the power service now also sets as the board's status detail. Both events are still stored and sent.

**Rejected:** dropping the more specific notification (the flash test's, the lease end's) instead, because their texts say what happened ("the deep flash test read back data that differs", "did not come back after a power cycle"), while the status says only `error`. **Rejected:** keeping both, because the counter would count incidents twice.

## Marking notifications read is an event

Status: decided (#29)

`POST /notifications/:id/read` and `POST /notifications/read-all` emit `notification.read` (`notificationId`, null for all, and `unread`) when they change something, so another tab or browser of the owner reads its counter again through `WS /events` at once instead of at the next notification or reconnect. It names no lease, ticket or board, so every token's stream gets it, as it gets `board.status`; it says no more than how many notifications are unread.

**Rejected:** leaving the other tabs stale until their next event, because the counter is the part of the UI that should be right without a reload. **Rejected:** an owner-only event, because the visibility rule of `/events` has no audience for "the owner alone" without a lease or ticket, and a new rule for one event is not worth it.

## A backup of a newer schema version is refused with invalid_request and a reason

Status: decided (#31)

A backup file carries `schemaVersion` (`BACKUP_SCHEMA_VERSION`, 1 today), and a server refuses a file with a higher one (docs/spec.md, "Backup"). The refusal is `invalid_request` with reason `newer_schema_version` and a message that names both versions, checked before the file's other fields, so a newer file is not answered with a list of every field the older server does not know. A JSON document without `"format": "boardyard-backup"` is `invalid_request` with reason `not_a_backup`. The web UI shows both messages as they are, and a test or client tells them apart by `reason`, as `lease_ended` reasons are told apart.

The backup schema is strict, as requests are ([the decision](#requests-are-strict-responses-are-tolerant)): a file within the server's version has only fields the server knows, so a field it does not know is a file edited by hand. A field added to the file raises the version.

**Rejected:** new error codes for the two cases, because the error table maps every code to an exit code and a hint for `by`, which never reads a backup, and `invalid_request` with a reason says the same. **Rejected:** importing what a newer file has in common with this version, because a field whose meaning changed would be written wrong without anyone noticing.

## The newest log lines and events are asked for by name

Status: decided (#205)

`GET /leases/:id/log` takes `tail`, the last that many lines the board printed, and `GET /events` takes `newest=true`, the newest `limit` events. Without them both still start at the oldest entry, so a client that pages from the start keeps working. Neither goes with `since`, which names the other end to start from. Both answer oldest first with a cursor that continues after the newest entry, so one call shows the present and is the start for following it; `newest=true&limit=1` gives the current cursor. `tail` counts lines, as `tail`, `docker logs` and `kubectl logs` do, and only the board's, because those are what `by log` prints; `limit` still bounds the bytes. When it leaves out lines that were asked for, the answer has `omitted: true` and not `truncated: true`, because `truncated` tells a client to read on from `cursor`, where nothing follows.

**Rejected:** `tail` in bytes, because `--tail 20` would then print 20 bytes to everyone who knows the flag from other tools. **Rejected:** starting at the newest entry by default, because it changes what every existing call returns. **Rejected:** a route for the current event cursor alone, because one event more costs nothing. **Rejected:** a negative `limit` or an `order` parameter for events, because a descending answer would need a second meaning for `cursor`.
