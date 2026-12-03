# API contract: technical

How `packages/shared` (`@boardyard/shared`) defines the wire contract of boardyard: the zod schemas of boards, slots, selectors, leases, tickets, events, errors, and log cursors, the error and exit-code tables, the operation registry, and the API version range (plan U2, plan KTD1, plan KTD17). The server validates requests and builds its OpenAPI document from these schemas, the `by` CLI parses responses with them, and the MCP server derives its tool schemas from them.

The server's routes that serve it so far, the event store and bus behind `/events`, the error handler and the OpenAPI document are in [Server routes](#server-routes) below (`packages/server/src/api/` and `packages/server/src/events/`, plan U4, plan U11); what an API user sees is in [the API user document](api-user.md).

## Data flow

`packages/shared/src/index.ts` re-exports every module below. The package has no build step: `package.json` exports `./src/index.ts`, Node 24 strips the types when the server or CLI imports it, and Vite and `bun build` compile it themselves. `@boardyard/server` and `@kolektiv/boardyard` depend on it as `workspace:*`. Its only dependency is `zod` 4.6.7.

| Module | What it holds |
|---|---|
| `src/schemas/common.ts` | IDs and primitives shared by several schemas: `TimestampSchema`, `SecondsSchema`, `BoardIdSchema`, `SlotIdSchema`, `LeaseIdSchema`, `TicketIdSchema`, `OperationIdSchema`, `TagSchema`, `FamilySchema`, `ChipSchema`, `InterfaceTypeSchema`, `LeaseModeSchema`, `OwnerSchema`, `LeaseEndReasonSchema`, `UsbIdSchema`, `BoardParamSchema`, the comparison `compareCodeUnits` (UTF-16 code units, so no order depends on the locale), the helpers `opaqueId`, `fromDecimalString`, `fieldFailed` and `refineDespiteOtherFields` (the `when` that keeps a refinement running after an aborting issue in another field, used by `LeaseRequestSchema` and `CAPTURE_RULES`), and the constants `FAMILIES` and `ESP_CHIPS`. They live here so the schema modules never import each other in a cycle. |
| `src/schemas/board.ts` | `BoardSchema`, `BoardDetailSchema`, `BoardListSchema`, `SlotSchema`, and their parts: statuses, unavailable reasons, capabilities, interfaces, fingerprint, holder, health and odometer. |
| `src/schemas/selector.ts` | `SelectorSchema` (the union of `BoardIdSelectorSchema` and `AttributeSelectorSchema`), `SelectorInResponseSchema`, the `MatchableBoard` type, `SelectorMismatchSchema`, `NoMatchingBoardDetailsSchema`, and the pure matching functions `selectorMismatches`, `matchesSelector`, and `noMatchingBoardDetails`. |
| `src/schemas/lease.ts` | `LeaseRequestSchema` with `leaseRequestItems`, `IDLE_TIMEOUT`, `MAX_LEASE_ITEMS`, `IDEMPOTENCY_KEY_HEADER` and `IdempotencyKeySchema`; `LeaseRequestResultSchema`, `LeaseSchema` and its parts (`LeaseStateSchema`, `LeaseBoardSchema`, `LeaseItemSchema`, `OperationSchema`, `OperationKindSchema`, `LeaseEndSchema`), `LeaseListQuerySchema`, `LeaseListSchema`, `RenewRequestSchema`; and the per-board operations: `ResetRequestSchema`, `ResetModeSchema`, `ResetResultSchema`, `FlashOptionsSchema` with `FlashOffsetSchema`, `parseFlashOffset`, `MAX_FLASH_OFFSET`, `MAX_FLASH_IMAGE_BYTES` (16 MiB, the most a flash image may hold, which the server enforces and a client checks an image it builds against), `FLASH_IMAGE_FIELD`, `FLASH_FILES_FIELD`, `FLASH_FILE_FIELDS` and `multipartTextFields`, `FlashResultSchema`, `TunnelQuerySchema`. |
| `src/schemas/ticket.ts` | `TicketSchema` and `TicketStateSchema`. |
| `src/schemas/token.ts` | Agent tokens as the owner manages them (plan U23): `TokenIdSchema`, `TOKEN_NAME_MAX_LENGTH` (32), `TokenNameSchema` (a letter or digit, then letters, digits, `.`, `_` and `-`, 32 characters at most), `TokenSchema` (`id`, `name`, `start`, `createdAt`, `lastUsedAt`, `lastIp`, `expiresAt`, `activeLeases`), `TokenListSchema` (`{ tokens }`), `TokenCreateRequestSchema` (strict: `name`, optional `expiresAt`), `TokenCreatedSchema` (`{ token, key, servers, configCommand }`), `TokenRevokedSchema` (`{ token, endedLeases, cancelledTickets }`). |
| `src/schemas/event.ts` | `EventSchema` (one variant per event type), `EventIdSchema`, `EventLevelSchema`, `EVENT_TYPES`, `EventListQuerySchema`, `EventListSchema`, and the client parsers `safeParseEvent`, `parseEvent` and `parseEventList`. |
| `src/schemas/log.ts` | `LogCursorSchema`, `LogFormatSchema`, `LogDirectionSchema`, `LogMarkerKindSchema`, `LogQuerySchema` with `parseSince`, `LogReadSchema`, `LogEntrySchema`, `CaptureSchema`, and the capture field table `captureShape` with `refineCaptureOptions`, `CAPTURE_RULES`, `CAPTURE_DEFAULTS`, `captureSettings`, `MIN_BAUD` and `MAX_BAUD`. |
| `src/schemas/power.ts` | Slot power (`SlotPowerSchema`), `PowerRequestSchema`, `PowerResultSchema`. |
| `src/schemas/farm.ts` | The farm as a whole: `HealthResponseSchema`, `LeaseSummarySchema`, `FarmStatusSchema`, `LeaseSettingsSchema` and `LeaseSettingsUpdateSchema`. |
| `src/schemas/auth.ts` | Accounts (plan U22): `AUTH_BASE_PATH` (`/api/v1/auth`, where Better Auth's routes are), `PASSWORD_MIN_LENGTH` (8), `PASSWORD_MAX_LENGTH` (128), `PasswordSchema`, `FirstRunStatusSchema` (`{ needed }`), `FirstRunRequestSchema` (strict: `email`, `password`, optional `name`), `AccountSchema` (`{ id, email, name }`), `FirstRunResponseSchema` (`{ user }`), `ResetPasswordRequestSchema` (strict: `password`), `ResetPasswordResultSchema` (`{ email, sessionsEnded }`). |
| `src/schemas/version.ts` | `API_VERSION`, `API_BASE_PATH`, `MIN_CLIENT_VERSION`, `SemverSchema`, `ClientRangeSchema`, `VersionResponseSchema`, and the version functions. |
| `src/errors.ts` | `ERRORS` (the error table), `ErrorCodeSchema`, `ErrorDetailSchema`, `ErrorBodySchema`, `isErrorCode`, `errorBody`, `exitCodeFor`, and the `BoardyardError` class. |
| `src/exit-codes.ts` | `EXIT_CODES`, the `by` exit codes. |
| `src/operations.ts` | `OPERATIONS`, the operation registry (each route with its scope and whether a client may resend it), with the `RouteId` and `ResendRule` types, `getOperation`, `isDoneAnswer`, `operationResolver`, and `findOperation`. |

The schemas of request and response bodies and their main parts have a TypeScript type of the same name without `Schema` (`Board`, `Lease`, `Ticket`, …), inferred with `z.infer`. The one exception is `EventSchema`, whose type is `FarmEvent`, because `Event` would shadow the DOM's `Event` in the web UI. Those schemas also carry an `id` in zod's metadata (`.meta({ id: "Board" })`), which `z.toJSONSchema` and OpenAPI generators use as the component name. Requests and responses are parsed differently ([the decision](../decisions/api.md#requests-are-strict-responses-are-tolerant)):

- Request schemas are strict (`z.strictObject`): an unknown field is a validation error, so a misspelt selector field such as `tag` fails instead of matching every board. They are the two selector forms, `LeaseRequestSchema`, `LeaseListQuerySchema`, `RenewRequestSchema`, `ResetRequestSchema`, `PowerRequestSchema`, `FlashOptionsSchema`, `LogQuerySchema`, `TunnelQuerySchema`, `EventListQuerySchema`, `LeaseSettingsUpdateSchema`, and the capture options.
- Response schemas (boards, leases, tickets, events, results, errors, the version) are `z.object`, which drops fields it does not know, so a client keeps reading the answers of a newer server. The exception is a selector inside a response (a lease item's `selector`, a ticket's `items`): `SelectorInResponseSchema` keeps unknown fields (the two selector forms with `.loose()`), because dropping one would widen the selector, `{slot: "1-1:1"}` into `{}`, which matches any board. A client shows such a selector or sends it back unchanged; it does not match boards against it. A `boardId` that fails the boardId form is kept by the attribute form as an unknown field rather than dropped, so the selector never widens (a supported server never sends one: the board ID format is closed, see below); the attribute form also reads repeated tags, which requests refuse.
- An error body accepts any non-empty `code`, and `parseEvent` and `parseEventList` skip event types the client does not know; `parseEventList` also sets aside events it cannot parse, so the client always gets the `cursor`. Any other enum in a response (a board status, an end reason, …) has no such fallback: a new value there needs `MIN_CLIENT_VERSION` raised, so older clients fail with `client_outdated` rather than with a schema error.

## Schema

### Conventions

- Times are absolute UTC strings in ISO 8601 with a `Z` suffix (`2026-11-27T10:00:00Z`), never offsets or epoch numbers. Durations (`idleTimeout`, `capture`, odometer times) are whole seconds, except `baudSwitchAfter`, which takes fractions.
- Board IDs match `^[a-z0-9]+-[0-9a-f]{6}$` (`c6-a1b2c3`, plan KTD4). The format is closed like an enum: every response checks board IDs with `BoardIdSchema`, and changing the format raises `MIN_CLIENT_VERSION` ([the decision](../decisions/api.md#requests-are-strict-responses-are-tolerant)). Slot IDs match `^(usb\d+|\d+-\d+(\.\d+)*):[1-9]\d*$` (ports start at 1): `<hub USB path>:<port>`, e.g. `1-2.1:3`, and `usb<bus>:<port>` for a port of a root hub, e.g. `usb1:1` for a device at USB path `1-1`. The schema accepts root hub slots, but the device layer offers none ([the decision](../decisions/boards.md#the-hosts-own-sockets-are-not-slots)). Lease, ticket, operation and event IDs are opaque (`^[A-Za-z0-9_-]{1,64}$`, built by `opaqueId`). USB vendor and product IDs are four lowercase hex digits.
- Tags match `^[a-z0-9][a-z0-9@._:/+-]{0,63}$` (`psram`, `bme280@i2c`), lowercase so matching is exact.
- `family` and `chip` are strings matching `^[a-z0-9][a-z0-9-]{0,31}$`, not enums, so a selector may name a chip the farm does not have and get `no_matching_board` instead of `invalid_request` ([the decision](../decisions/api.md#families-and-chips-are-strings-not-enums)). `FAMILIES` is `["esp", "generic-serial"]` and `ESP_CHIPS` is `["esp32", "esp32s3", "esp32c3", "esp32c6"]`.
- Interface types (`InterfaceTypeSchema`): `uart` (a USB-UART bridge), `usb-serial-jtag` (Espressif native USB-Serial/JTAG), `usb-cdc` (any other USB serial device, plan KTD9).
- Numbers in JSON bodies are JSON numbers; `"10"` or `true` is refused. Numbers in query strings and multipart fields are decimal strings, parsed with `fromDecimalString(number, fraction?)`: `0x10`, `1e3` and empty strings are refused, and `fraction: true` allows a decimal part such as `1.5`.
- Lists are wrapped in an object (`{ "boards": [...] }`, `{ "leases": [...] }`) so a field can be added beside them later.

### Board

`BoardSchema`, the element of `GET /boards` (`BoardListSchema`, `{ boards }`). `BoardDetailSchema` (`GET /boards/:id`) adds `recentLeases`, newest first: `leaseId`, `owner`, `mode`, `createdAt`, `endedAt` (nullable), `endReason` (a lease end reason, or null while the lease runs).

| Field | Type | Meaning |
|---|---|---|
| `id` | board ID | |
| `family` | string | Driver family. |
| `chip` | string or null | Null for generic-serial boards. |
| `status` | enum | `free`, `leased`, `power_cycling`, `cleaning`, `probing`, `unidentified`, `error`, `disabled`, `powered_off`, `tainted`, `unreachable`, `offline`. |
| `unavailableReason` | object or null | Why the board cannot be granted now: `code` (`leased`, `held`, `reserved`, `cleaning`, `probing`, `power_cycling`, `disabled`, `error`, `flash_worn`, `tainted`, `unreachable`, `offline`) and a `message` for people. Null when it can be granted. |
| `fingerprint` | object | `kind` (`mac`, `usb-serial`, or `slot` for weak fingerprints bound to their slot) and `value`. |
| `slot` | slot ID or null | Slot of the preferred present serial interface, or the last slot while offline. During a power action this can differ from the slot described by `power` and the power capabilities. |
| `interfaces` | array | Per interface: `type`, `slot`, `vid`, `pid`, `serial` (nullable), `tty` (device node, null while absent), `present`. |
| `recoverable` | boolean | True when the board has a UART bridge, so firmware cannot lock it out. |
| `capabilities` | object | Booleans `serial`, `reset`, `bootloader`, `flash`, `power` (real VBUS control), `jtag`, `efuse_writable`, and `power_cycle`: `real`, `emulated` (an RTS reset on a slot that cannot cut VBUS, plan KTD14) or `none`. `CAPABILITY_NAMES` lists the keys and `CapabilityNameSchema` validates one. |
| `power` | object or null | The slot's power (`SlotPowerSchema`): `backend` (`none`, `fake`, `uhubctl`), `verdict` (`unverified`, `none`, `per-port`, `ganged`), `state` (`on`, `off`, `unknown`). Available for a held board whose slot is switched off, even while its interfaces are absent. Null for other absent boards. |
| `tags` | array of tags | |
| `note` | string or null | |
| `flashSize` | integer or null | Flash size in bytes, when the probe reports it. |
| `holder` | object or null | The lease on the board: `owner`, `leaseId`, `mode`, `since`, `idleExpiresAt`, `hardExpiresAt`, `until` (the last three nullable). |
| `queueLength` | integer | Waiting tickets whose selector matches this board. |
| `health` | object | Flash health and odometer (plan KTD24): `flashWear` (`estimatedPercent`, `ratedCycles`, `lowerBound: true`, or null for boards without flash tracking), `lastVerify` and `lastDeepTest` (`at`, `ok`, or null), `lastSelfTest` (`at`, `flash` `ok` or `fail`, `psram` size or null, or null), and `odometer`. |

The odometer (`OdometerSchema`): `scope` (`fingerprint`, or `slot` when a weak fingerprint keeps the history with the slot), `since`, `leases`, `leasedSeconds`, `poweredSeconds`, `flashWrites`, `eraseCycles` (highest erase count of any sector), `cleanups`, `resets`, `powerCycles`, and `failures` (counts by kind).

`OwnerSchema`, used by holders, leases and tickets: `kind` (`token` or `owner`) and `name` (the token name, or `owner`).

The owner's board actions (plan U15) use `CleanModeSchema` (`full`, `reset`, `idle`), `CleanRequestSchema` (`{ mode? }`, strict), `IdentifyRequestSchema` (strict: `on`, default `true`, and `seconds`, an integer from 1 to `IDENTIFY_MAX_SECONDS` (600)), `IdentifyResultSchema` (`boardId`, `identify` `on` or `off` as the next heartbeat reported it, `led`, `slot` nullable) and `FlashTestResultSchema` (`boardId`, `ok`, `bytes` tested, `board`).

`SlotSchema` describes a hub socket: `id`, `hub` (`vid`, `pid`, `path`), `port`, `usb3Twin` (USB path of the USB3 twin port, nullable), `power`, `boardId` (nullable). No route returns it yet.

### Selector

`SelectorSchema` is one of two strict objects (the request form; responses use `SelectorInResponseSchema`, above):

- `{ boardId, allowEfuseWritable? }` selects exactly one board, regardless of its tags.
- `{ family?, chip?, tags?, interface?, allowEfuseWritable? }` selects any board whose family and chip equal the given ones, that carries every tag in `tags` (a tag listed twice is refused with `tags must not repeat.`), and that has an interface of type `interface`. Matching reads the interfaces a board has, whether `present` or not at that moment ([the decision](../decisions/api.md#selectors-match-the-interfaces-a-board-has-not-the-ones-present-now)). An omitted field matches anything, so `{}` matches every board that is not `efuse_writable`.

A board with the `efuse_writable` capability matches only a selector with `allowEfuseWritable: true`, in either form ([the specification](../spec.md#protection-against-permanent-damage)). `allowEfuseWritable` does not restrict a selector to such boards. A selector with both `boardId` and an attribute is invalid. Both forms are strict and refuse a key of the other, so `SelectorSchema` reports the problem of the form the input aims at, never zod's bare `Invalid input`. Each issue names its field: in its `path` when zod reports one form's issues (`[chip] Not a chip: lowercase letters, digits and dashes, e.g. esp32c6.`), or at the start of the message when it reports the union as one issue (`boardId: Not a board ID: expected <short chip>-<6 lowercase hex digits>, e.g. c6-a1b2c3.`, `interface: Invalid option: …`). That one message lists every issue of the form aimed at, joined with `; `, e.g. `boardId: Not a board ID: expected <short chip>-<6 lowercase hex digits>, e.g. c6-a1b2c3; boardId cannot be combined with family, chip, tags or interface; also unknown: color.`. A `boardId` that is not a string, or a `boardId` key left `undefined`, gives `boardId must be a board ID such as c6-a1b2c3, or left out.` ([the decision](../decisions/api.md#the-attribute-form-has-no-boardid-field-not-even-an-undefined-one)), and a mix of the two forms gives `boardId cannot be combined with family, chip, tags or interface.` Both messages add the keys that belong to neither form, e.g. `boardId cannot be combined with family, chip, tags or interface; also unknown: allowEfuseWriteable.`, so one answer names every mistake. The JSON Schema of the attribute form has no `boardId` field. The other field messages are `Not a family: lowercase letters, digits and dashes, e.g. esp.`, `Not a tag: lowercase letters, digits and @._:/+-, e.g. psram or bme280@i2c.` and `tags must not repeat.`

`selectorMismatches(selector, board)` returns every reason a board does not match, as objects with a `field` (`boardId`, `family`, `chip`, `tags` with the `missing` tags, `interface`, `efuse_writable`) and the wanted and actual values. `matchesSelector` is true when that list is empty. Both take a `MatchableBoard` (`id`, `family`, `chip`, `tags`, `interfaces[].type`, `capabilities.efuse_writable`), which a full `Board` and the server's own records satisfy. They read identity only; which boards are matchable at all (status, presence, holds, plan KTD12) is the lease engine's concern.

`noMatchingBoardDetails(selector, boards, limit = 3)` builds the `details` of a `no_matching_board` error from the boards the caller considers matchable (`NoMatchingBoardDetailsSchema`): `available` with the sorted, distinct `families`, `chips`, `tags` and `interfaces` among them, leaving out `efuse_writable` boards unless the selector has `allowEfuseWritable: true` (their chip or tags would still not match), and `nearMisses`, up to `limit` boards with the fewest mismatches (ties by board ID, compared by UTF-16 code units so the answer does not depend on the server's locale), each with its `boardId` and `mismatches` (plan AE3). An `efuse_writable` board can be a near miss, with an `efuse_writable` mismatch in its list. For a `boardId` selector, every board with a `boardId` mismatch is left out, whatever else it lacks: such boards are unrelated to the request, and listing them would suggest random boards (perhaps `efuse_writable` ones) and could push the named board (for example one that needs `allowEfuseWritable`) out of the limit.

### Lease request and lease

`LeaseRequestSchema`, the body of `POST /leases`:

| Field | Default | Meaning |
|---|---|---|
| `selector` | | One selector. Exactly one of `selector` and `items` is required: `Give exactly one of selector or items.` This rule, the repeated `boardId` rule and the `until` rule run even when another field fails with an aborting issue (a wrong type, an unknown `mode`); each is skipped only when one of its own fields failed. |
| `items` | | 1 to `MAX_LEASE_ITEMS` (8) selectors, allocated all or nothing. The same `boardId` in two items is refused with `A board can be one item only; repeated: <board IDs>.`, because such a request could never be granted. |
| `idleTimeout` | 300 | Seconds, from 10 to 1800 (`IDLE_TIMEOUT`). |
| `mode` | `normal` | `normal` or `long`. A hold (`mode: hold`) is created by the owner, not through this body. |
| `until` | | Required with `mode: long`, refused otherwise: `until is required with mode long and only allowed with it.` |
| `label` | | 1 to 100 characters, to find the lease again. |

`leaseRequestItems(request)` returns the selectors of either form. `IDEMPOTENCY_KEY_HEADER` is `Idempotency-Key` (plan KTD11); `IdempotencyKeySchema` is its value, 1 to 255 visible ASCII characters (`!` to `~`), refused otherwise with `Not an idempotency key: 1 to 255 visible ASCII characters, e.g. a UUID.` The response (`LeaseRequestResultSchema`) is `{ kind: "lease", lease }` or `{ kind: "ticket", ticket }`.

`LeaseSchema`:

| Field | Meaning |
|---|---|
| `id`, `mode`, `owner`, `label` (nullable), `createdAt` | |
| `state` | `active`, `busy`, `power_cycling`, `reenumerating`, `recovering`, `ended` (the lease lifecycle in [the plan](../plan.md)). |
| `claimedAt` | First call that named the lease; null while unclaimed (plan KTD11). |
| `idleTimeout` | Seconds without activity before the lease ends. Null for a hold, and for a long lease once claimed; until then it is the window to claim it in (plan KTD11). |
| `idleExpiresAt`, `hardExpiresAt`, `until` | Absolute deadlines: idle expiry (null when `idleTimeout` is), the `maxDuration` limit (null for long and hold), the end of a long lease. |
| `items` | At least one item: `board` (a `LeaseBoardSchema`: `id`, `family`, `chip`, `slot`, `interfaces`, `recoverable`, `capabilities`, `tags`), the `selector` it was granted for, `interface` (the one the tunnel uses, nullable), `tunnelConnected`, and `logCursor` (the current end of that board's log). |
| `operation` | The operation running now (`id`, `kind` `flash`, `reset` or `power`, `boardId`, `startedAt`), or null. |
| `ended` | Null, or `reason`, `detail` (nullable, e.g. `token_expired`), `boardId` (the board that caused the end, nullable), `at`. |

End reasons (`LeaseEndReasonSchema`): `released`, `expired_idle`, `expired_max`, `expired_until`, `revoked_by_user`, `board_removed`, `board_replaced`, `board_error`, `server_restart`.

`LeaseListQuerySchema` (`GET /leases`): `owner` (`me`), `active` (exactly `true` or `false`; `yes`, `1` or any other value is refused), and `limit` (1 to `MAX_LEASE_LIST`, 1000, as a decimal string; `DEFAULT_LEASE_LIST`, 100, by default): the newest `limit` leases that match, answered oldest first. `LeaseListSchema` is `{ leases }`. `RenewRequestSchema` (`POST /leases/:id/renew`) is empty, or carries a new `until` for a long lease.

### Per-board operations

Every per-board lease operation takes `board` (`BoardParamSchema`, an optional board ID): optional when the lease holds one board, required otherwise (plan KTD22). The operations with `perBoard: true` in the registry, and their request schemas, are `resetBoard` (`ResetRequestSchema`), `powerBoard` (`PowerRequestSchema`), `flashBoard` (`FlashOptionsSchema`), `readLog` (`LogQuerySchema`) and `openTunnel` (`TunnelQuerySchema`).

- Reset: `board`, `mode` (`normal` by default, or `bootloader`), and the capture options below. `ResetResultSchema`: `boardId`, `mode`, `operationId`, `logCursor` (the log position at the reset), `capture` (nullable).
- Power: `action` (`off`, `on`, `cycle`) and `board`. `PowerResultSchema`: `boardId`, `action`, `emulated` (true when `cycle` was an RTS reset because the slot cannot cut VBUS), `state`, `operationId`, `logCursor`.
- Flash: the text fields of the multipart upload (`FlashOptionsSchema`, numbers as decimal strings): `board`, `offset` (for a single `.bin`, parsed by `FlashOffsetSchema`: decimal or `0x` hexadecimal, the prefix in either case as esptool takes it (`0X10000`), into a number from 0 to `MAX_FLASH_OFFSET`, `0xffffffff`), and the capture fields. An upload carries either a single `.bin` in the file part named `FLASH_IMAGE_FIELD` (`image`), or an ESP-IDF build directory in parts named `FLASH_FILES_FIELD` (`files`): one part per file, `flasher_args.json` among them, each with the file's path relative to the build directory as its filename (e.g. `bootloader/bootloader.bin`). `FLASH_FILE_FIELDS` lists both names. `multipartTextFields(form)` removes the parts with those names from a parsed form, so a server passes the rest to the strict `FlashOptionsSchema`. It removes by name, not by the shape of the value, so every other part reaches the schema whatever it holds: a text field sent as a file part or repeated (an array) fails there instead of vanishing, which for `offset` would flash the image at the wrong address ([the decision](../decisions/api.md#flash-upload-parts-are-told-apart-by-name)). `FlashResultSchema`: `boardId`, `operationId`, `written` (`offset`, `size` per region), `verified`, `logCursor` (the log position at the reset after flashing), `capture` (nullable).
- Tunnel: the upgrade's query, `board` only.

Capture options come from one field table, `captureShape(numbers)`, spread into `ResetRequestSchema` and `FlashOptionsSchema`: `json` takes numbers, for the JSON body of reset, and `text` takes decimal strings, for the multipart fields of flash. Its overloads type the inputs to match, so `z.input<typeof ResetRequestSchema>` refuses `capture: "10"` at compile time. `CaptureOptions` is the type of the parsed fields. The fields are `capture` (seconds to record after the reset, 1 to 600; no capture without it), `format` (`lines` or `raw`), `bootBaud` and `appBaud` (from `MIN_BAUD`, 300, to `MAX_BAUD`, 6000000, the fastest USB-UART bridge on ESP boards), `baudSwitchAfter` (seconds, fractions allowed) and `baudSwitchPattern` (text). The capture starts at `bootBaud` and, with a switch, changes to `appBaud` after `baudSwitchAfter` or when `baudSwitchPattern` appears; without a switch the whole capture runs at `bootBaud`. Both rates default to 115200, as [the specification](../spec.md#capture-for-simulator-comparisons) says, so `{capture: 10, bootBaud: 74880, baudSwitchAfter: 1}` records the ROM at 74880 and the application at 115200, and `{capture: 10, bootBaud: 74880}` records everything at 74880.

The schemas fill in no defaults, so that a field the caller gave can be told from one it left out. `CAPTURE_DEFAULTS` holds them (`format` `lines`, `bootBaud` and `appBaud` 115200), and `captureSettings(options)` returns the capture a parsed request asks for with the defaults filled in, or null without `capture`: `seconds`, `format`, `bootBaud`, and `baudSwitch`, which is `{ after, appBaud }`, `{ pattern, appBaud }`, or null when the whole capture runs at `bootBaud`.

`refineCaptureOptions` adds the rules across fields, in every schema that has them. They run only when every capture field is valid on its own, so `{capture: 0, …}` reports only `capture`; an invalid field elsewhere, of any kind (a wrong format, a wrong type, an unknown `mode`, an unknown key), does not stop them, so both errors come back in one answer. zod skips a refinement after an aborting issue (a wrong type, a value outside an enum) anywhere in the object, so the schemas pass `CAPTURE_RULES`, built with `refineDespiteOtherFields`, as the refinement's options: its `when` runs the rules unless a capture field failed itself or the body is no object (or an array). Without `capture`, any other capture option is the only error, listing the ones given (for example `format, bootBaud need capture: without it nothing is recorded.`, or `baudSwitchPattern needs capture: without it nothing is recorded.` for one). With `capture`: at most one of `baudSwitchAfter` and `baudSwitchPattern` (`Give at most one of baudSwitchAfter and baudSwitchPattern.`), `baudSwitchAfter` shorter than `capture` (`baudSwitchAfter must be shorter than capture, or the switch never happens.`), an `appBaud` the caller gave only with a switch (`appBaud applies only after a switch, so give baudSwitchAfter or baudSwitchPattern to say when.`), and a switch only with an `appBaud`, given or the default, other than `bootBaud` (`A baud switch needs an appBaud other than bootBaud, or it changes nothing.`), so `{capture: 10, baudSwitchAfter: 1}`, which would switch 115200 to 115200, fails. `CaptureSchema`: `from` (cursor at the start of the window), `log` (a log read), `duration` (seconds).

### Log reads and cursors

A log cursor (`LogCursorSchema`) is an opaque position in one board's session log that always starts with `c_` (`^c_[A-Za-z0-9_-]{1,126}$`); clients store it and send it back. `LogQuerySchema` (`GET /leases/:id/log`): `board`, `format` (`lines` by default, or `raw`), `since` (a cursor or a full timestamp; anything else fails with `Not a since: give a log cursor (c_…) or a full UTC timestamp, e.g. 2026-11-27T10:00:00Z.`), `limit` (bytes, up to 1048576, a decimal string). `parseSince` tells the two apart by the `c_` prefix. A `since` that is neither, such as a date without a time (`2026-11-27`) or an epoch number, fails `LogQuerySchema` with `invalid_request` instead of being read as a cursor.

`LogReadSchema` is the response, and the `log` of a capture:

- `format: "lines"`: `boardId`, `entries`, `cursor` (pass as `since` to continue), `truncated` (true when `limit` cut the read short). An entry is a line (`kind: "line"`, `us` monotonic µs since the start of this board's log, `at` wall time of its first byte, `dir` `rx` from the board or `tx` toward it, `text` without the line ending) or a marker (`kind: "marker"`, `us`, `at`, `marker` `gap`, `reset`, `baud`, `interface_changed` or `restart`, optional `detail`).
- `format: "raw"`: `boardId`, `data` (the board's bytes, base64), `cursor`, `truncated`.

### Ticket

`TicketSchema`: `id`, `state` (`waiting`, `starving`, `allocating`, `granted`, `expired`, `cancelled`, `unsatisfiable`), `owner`, `items` (selectors, as `SelectorInResponseSchema`), `mode` (`normal` or `long`), `idleTimeout`, `until`, `label`, `createdAt`, `position` (1 is next; null once the ticket left the queue), `heartbeatExpiresAt` (null for owner tickets and tickets that left the queue), `leaseId` (the granted lease, nullable), and `ended` (null, or `at` and `error`: the error object of the error body, e.g. `no_matching_board` for an unsatisfiable ticket, or null).

### Events

`EventSchema` is a union discriminated by `type`. Every event has `id` (opaque and increasing; also the cursor of `GET /events?since=`), `type`, `at`, `level` (`info`, `warning`, `error`) and `data`:

| Type | `data` |
|---|---|
| `ticket.granted` | `ticketId`, `leaseId` |
| `ticket.expired` | `ticketId` |
| `ticket.cancelled` | `ticketId`, `by` (`client`, `owner`, `token_revoked`, `token_expired`) |
| `ticket.ended` | `ticketId`, `error` (usually `no_matching_board`) |
| `lease.renewed` | `leaseId`, `idleExpiresAt`, `until` |
| `lease.power` | `leaseId`, `boardId`, `action`, `emulated`, `state` |
| `lease.power_restored` | `leaseId`, `boardId` |
| `lease.ended` | `leaseId`, `end` (the lease's `ended` object) |
| `lease.operation.started` | `leaseId`, `operation` |
| `lease.operation.finished` | `leaseId`, `operationId`, `kind`, `boardId`, `ok`, `error` (nullable), `logCursor` |
| `board.added` | `board` (a full board) |
| `board.removed` | `boardId` |
| `board.status` | `boardId`, `status`, `previous`, `unavailableReason` |
| `board.interface_changed` | `boardId`, `leaseId` (nullable), `interfaces`, `interface` (the one the tunnel uses now, nullable) |
| `board.flash_health` | `boardId`, `kind` (`verify_failed`, `self_test_warning`, `wear_warning`, `flash_worn`), `message`, `sector` (the self-test sector for `self_test_warning`, else null) |
| `server.clock_unsynchronized` | `waitedSeconds` (how long the server waited for the clock, 900), `message` (`CLOCK_UNSYNCHRONIZED_MESSAGE` when restored lease deadlines waited for the clock, else `CLOCK_UNSYNCHRONIZED_NO_WAIT_MESSAGE`) |

Restart recovery emits `server.clock_unsynchronized` with level `warning`, as a notification and with no lease, ticket or board, so every token sees it, when the system clock has not synchronized 15 minutes after the start ([the leases technical document](leases-technical.md#restart-recovery)).

The cleanup pipeline emits `board.flash_health` ([the cleanup technical document](cleanup-technical.md#flash-health-and-the-deep-test)): `verify_failed` with level `warning`, `self_test_warning` and `wear_warning` with level `warning` as notifications, `flash_worn` with level `error` as a notification. The board registry emits `board.added`, `board.removed` and `board.interface_changed`, and changes board statuses through the lease engine, which emits `board.status` ([the boards technical document](boards-technical.md#events-of-boards)).

`EVENT_TYPES` lists the types, `EventOf<T>` narrows to one. A client parses one event with `parseEvent(raw)`, which returns `undefined` for a type it does not know and for a frame without a string `type`, and throws a `ZodError` only for a known type with invalid data. A WebSocket subscriber, which must not lose its subscription to one bad frame, uses `safeParseEvent(raw)` instead, which never throws and returns `{ kind: "event", event }`, `{ kind: "unknown", type }`, or `{ kind: "invalid", raw, error }` (`error` is undefined for a frame without a string `type`). It parses a `GET /events` answer with `parseEventList(raw)`, which returns `{ events, cursor, invalid }`: unknown types are dropped, and events it cannot parse (a value missing from one of this version's enums, or no string `type`) go to `invalid`, so one bad event never keeps the client from moving on. It throws only when the list or its cursor is malformed. `EventListQuerySchema` (`GET /events`): `since` (an event ID) and `limit` (1 to 1000 as a decimal string, default 100). `EventListSchema`: `events`, oldest first, and `cursor`, to pass as `since` next, or null while no event exists yet (the next request then omits `since`).

### Farm

The schemas of `src/schemas/farm.ts`, answers of the public health check and of the owner routes:

- `HealthResponseSchema` (`GET /healthz`): `{ "status": "ok" }`.
- `LeaseSummarySchema`: a lease as the owner's views list it: `id`, `state`, `mode`, `owner`, `label`, `ticketId` (null when granted at once), `boards` (board IDs in item order, at least one), `createdAt`, `idleExpiresAt`, `hardExpiresAt`, `until`, and `ended` (`LeaseEndSchema`, null while active).
- `FarmStatusSchema` (`GET /status`): `server` (the server version), `leases` (active leases of every mode, oldest first) and `queuedTickets` (tickets waiting in the queue).
- `LeaseSettingsSchema` (`GET` and `PATCH /settings`): `maxDuration`, `ticketTtl` and `starvationTimeout` in seconds, and `leaseLimitPerToken`.
- `LeaseSettingsUpdateSchema` (`PATCH /settings`): the same four fields, each optional and a positive whole number; strict, so an unknown setting is refused. An empty body changes nothing.

### Version

`GET /api/version` answers with `VersionResponseSchema`: `server` (a semantic version), `apis` (the API versions the server serves, at least one, e.g. `["v1"]`, so a server that adds `/api/v2` while keeping `/api/v1` still answers its v1 clients) and `clients` (`ClientRangeSchema`: `min`, inclusive, and `below`, exclusive: the lowest prerelease of the minor after the server's, or the server's own release for a prerelease server). `API_VERSION` is `v1` and `API_BASE_PATH` is `/api/v1`. `isServerCompatible(response, clientVersion)` is what a client checks at startup: its `API_VERSION` is in `apis` and its version in `clients`; otherwise it fails with `client_outdated`.

## Interfaces

| Function | What it does |
|---|---|
| `matchesSelector(selector, board)`, `selectorMismatches(selector, board)`, `noMatchingBoardDetails(selector, boards, limit?)` | Selector matching, above. |
| `isBoardIdSelector(selector)` | True for the boardId form. It tests that `boardId` is a string, not that the key exists, so a selector built in code with `boardId: undefined` (which `SelectorSchema` would refuse) is read as an attribute selector. |
| `leaseRequestItems(request)` | The selectors of a lease request. |
| `parseSince(since)` | `{ kind: "cursor", cursor }` or `{ kind: "time", at }`. |
| `parseFlashOffset(offset)` | `0x10000` or `65536` to a number with `FlashOffsetSchema`, the same parser `FlashOptionsSchema` uses, for a client that reads an offset from its command line. Anything else, `0x10000junk`, `1e3`, an empty `0x`, or an offset above `0xffffffff`, throws a `BoardyardError` `invalid_request` (exit 2) with the message `Not a flash offset: <offset>. Give a decimal or 0x hexadecimal number up to 0xffffffff.` and `details.offset`. |
| `compareVersions(a, b)` | Semantic Versioning 2.0.0 precedence, -1, 0 or 1; build metadata is ignored, and numbers are compared as digit strings, so values above 2^53 compare exactly. Throws `TypeError` (`Not a semantic version: <value>`) on anything else. |
| `isSemver(version)` | True for a version that follows the Semantic Versioning 2.0.0 grammar: no leading zeros (`1.0.0-01` is refused), no empty identifiers (`1.0.0+.` is refused). |
| `supportedClientRange(serverVersion, min = MIN_CLIENT_VERSION)` | `{ min, below }`, where `below` is the lowest prerelease of the minor after the server's (`0.3.2` gives `0.4.0-0`), so a client of a later minor, its release candidates included, is outside the range ([the decision](../decisions/api.md#the-client-range-ends-at-the-servers-minor)). A prerelease server stops at its own release (`0.4.0-rc.1` gives `below: "0.4.0"`), because the final client may carry fields added after the candidate; later candidates of that release still pass. Throws `TypeError` when `serverVersion` or `min` is not a semantic version, and when `min` is above `serverVersion` (`Client range refuses this release: min 0.3.5 is above the server version 0.3.2; check MIN_CLIENT_VERSION.`), since that range would refuse the client built from the server's own commit. |
| `isClientSupported(clientVersion, range)` | True when `min <= clientVersion < below`; outside it, the client fails with `client_outdated`. A `clientVersion`, `min` or `below` that is not a semantic version (e.g. `dev`, or `0.3` in a range from the network) gives false; it never throws. |
| `errorBody(code, { message?, reason?, details? })` | The error body for a code, with `retryable` and `hint` from the table and the table's message by default. |
| `exitCodeFor(code)` | The exit code of a code. |
| `isErrorCode(code)` | True when `code` is in this version's table. |
| `new BoardyardError(code, { message?, reason?, details?, cause? })` (the options are the type `BoardyardErrorOptions`, not the ES2022 global `ErrorOptions`), or `new BoardyardError(anyCode, { …, retryable, hint })` | An `Error` with `code`, `reason`, `details`, `retryable` and `hint` (from the table, or given with a code the table may not have), and the fields `known`, `status` and `exitCode`, computed once in the constructor. `toBody()` gives the error body. `BoardyardError.fromBody(body, status?)` rebuilds it on the client with the body's `retryable` and `hint` and the response's HTTP `status` (the table's when not given, so a proxy's 502 is kept); for a code this version does not know, `known` is false, `status` is the response's or null, and `exitCode` is 1. |
| `getOperation(id)`, `findOperation(method, path, transport = "http")` | The registry entry of a `RouteId` (a registry ID such as `getLease`, not the `OperationIdSchema` of a running flash, reset or power operation), or of a concrete request path (`/api/v1/leases/l_1/power`). `findOperation` takes a pathname: a query string or fragment is cut off, and a trailing slash matches no route, as in Hono's default strict routing. It resolves `HEAD` like `GET`, prefers the matching route with the fewest `:param` segments (so a literal `/boards/slots` would win over `/boards/:id`), and returns `undefined` for a route the registry does not list. |
| `operationResolver(operations)` | Builds the same lookup over any table of routes; `findOperation` is `operationResolver(OPERATIONS)`. The registry itself has no two routes that one request could match (`test/operations.test.ts` refuses them), because Hono runs overlapping routes in registration order while the resolver prefers literals; without overlaps, the scope the server checks and the handler it runs always belong to the same route. An HTTP route and a WebSocket route on the same path (`listEvents` and `subscribeEvents`) do share a router entry, and which one applies depends on the client's `Upgrade` header, so a test requires them to have the same scope. |

### The operation registry

`OPERATIONS` lists every route with `id` (the OpenAPI operationId), `transport` (`http`, or `ws` for a WebSocket upgrade of a GET), `method`, `path` (full, Hono syntax), `scope`, `perBoard`, `resend`, `doneAnswer` (for four routes), and `summary`. `resend` says whether a client may send the same request again on its own, after a retryable error or an answer that never arrived, always a bounded number of times: `safe` (a repeat has the same effect as the first request), `with-idempotency-key` for `createLease` (safe only when the request carries `IDEMPOTENCY_KEY_HEADER` and the repeat the same key, plan KTD11; without the header a repeat may create a second lease or ticket), and `never` for `resetBoard`, `powerBoard` and `flashBoard`, which a repeat would run again. `doneAnswer` is the error that answers a repeat of a request that had already succeeded: `lease_ended` with reason `released` for `releaseLease`, `lease_ended` with reason `revoked_by_user` for `forceReleaseLease`, `ticket_cancelled` with reason `client` for `cancelTicket`, because the server refuses every request for an ended lease or ticket, and `not_found` with reason `token_revoked` for `revokeToken`, whose token no longer exists. `isDoneAnswer(operation, error)` is true for exactly that answer, so the client reports success; `lease_ended` with any other reason stays a failure. Scopes: `public` (no credentials), `agent` (an agent token or an owner session), `owner` (an owner session or the admin socket, plan KTD13).

| ID | Route | Scope |
|---|---|---|
| `getVersion` | `GET /api/version` | public |
| `getHealth` | `GET /healthz` | public |
| `getFirstRun` | `GET /api/v1/first-run` | public |
| `completeFirstRun` | `POST /api/v1/first-run` | public |
| `signIn` | `POST /api/v1/auth/sign-in/email` | public (Better Auth) |
| `signOut` | `POST /api/v1/auth/sign-out` | owner (Better Auth) |
| `getSession` | `GET /api/v1/auth/get-session` | owner (Better Auth) |
| `getOpenApi` | `GET /api/v1/openapi.json` | agent |
| `listBoards` | `GET /api/v1/boards` | agent |
| `getBoard` | `GET /api/v1/boards/:id` | agent |
| `createLease` | `POST /api/v1/leases` | agent |
| `listLeases` | `GET /api/v1/leases` | agent |
| `getLease` | `GET /api/v1/leases/:id` | agent |
| `renewLease` | `POST /api/v1/leases/:id/renew` | agent |
| `releaseLease` | `DELETE /api/v1/leases/:id` | agent |
| `resetBoard` | `POST /api/v1/leases/:id/reset` | agent, per board |
| `powerBoard` | `POST /api/v1/leases/:id/power` | agent, per board |
| `flashBoard` | `POST /api/v1/leases/:id/flash` | agent, per board |
| `readLog` | `GET /api/v1/leases/:id/log` | agent, per board |
| `openTunnel` | `WS /api/v1/leases/:id/tunnel` | agent, per board |
| `getTicket` | `GET /api/v1/tickets/:id` | agent |
| `heartbeatTicket` | `POST /api/v1/tickets/:id/heartbeat` | agent |
| `cancelTicket` | `DELETE /api/v1/tickets/:id` | agent |
| `listEvents` | `GET /api/v1/events` | agent |
| `subscribeEvents` | `WS /api/v1/events` | agent |
| `getStatus` | `GET /api/v1/status` | owner |
| `forceReleaseLease` | `POST /api/v1/leases/:id/force-release` | owner |
| `getSettings` | `GET /api/v1/settings` | owner |
| `updateSettings` | `PATCH /api/v1/settings` | owner |
| `defineSimBoard` | `POST /api/v1/sim-boards` | owner |
| `listSimBoards` | `GET /api/v1/sim-boards` | owner |
| `removeSimBoard` | `DELETE /api/v1/sim-boards/:id` | owner |
| `getLogUsage` | `GET /api/v1/settings/logs` | owner |
| `updateLogLimits` | `PATCH /api/v1/settings/logs` | owner |
| `listTokens` | `GET /api/v1/tokens` | owner |
| `createToken` | `POST /api/v1/tokens` | owner |
| `revokeToken` | `DELETE /api/v1/tokens/:id` | owner |
| `resetPassword` | `POST /api/v1/admin/reset-password` | owner (the admin socket only) |

Each unit registers its owner operations before adding their handlers. See [the registry decision](../decisions/api.md#the-operation-registry-lists-only-routes-that-are-specified).

### Server routes

The server serves every registry entry; `createApp` in `packages/server/src/app.ts` registers them ([the server technical document](server-technical.md#the-http-app)).

| Module | Routes and helpers |
|---|---|
| `api/route.ts` | `defineRoute(id, parts)`: a `createRoute` of `@hono/zod-openapi` whose method, path (`:id` written `{id}`, `openApiPath`), `operationId` and `summary` come from the registry entry, with the shared error body as the `default` response and the scope as `x-boardyard-scope`; a route with a `required` JSON body gets `requireJsonBody` as route middleware, in front of any middleware the route gives itself. `json(schema, description)` builds a JSON response. `callerOf(c)` is the request's principal (`unauthorized` if there is none, which the scope check has already refused). `boardOf(lease, requested)` is the board a per-board operation acts on (plan KTD22): `requested` when given (`board_not_in_lease` when the lease does not hold it), else the lease's only board (`board_required` when it holds several). |
| `auth/first-run.ts`, `auth/routes.ts` | `getFirstRun`, `completeFirstRun`, the three Better Auth routes and `resetPassword` ([the auth technical document](auth-technical.md#the-better-auth-routes-the-server-serves)). The resend rule of `completeFirstRun`, `signIn` and `resetPassword` is `never`. |
| `api/tokens.ts` | `listTokens`, `createToken` (201, `cache-control: no-store`; resend rule `never`) and `revokeToken` (resend rule `safe`; a repeat answers its done answer, `not_found` with reason `token_revoked`), all owner scope, on `AuthServices.tokens` ([the auth technical document](auth-technical.md#agent-token-management)). `createToken` passes `serverAddresses` the server's port and, over TCP, the request's `Host` and TLS flag. |
| `api/version.ts` | `getVersion` (`{ server: SERVER_VERSION, apis: ["v1"], clients: supportedClientRange(SERVER_VERSION) }`) and `getHealth`. `SERVER_VERSION` is the `version` of `packages/server/package.json`. |
| `api/boards.ts` | `listBoards` and `getBoard`, built by `boardViews(q, engine, ids?, presence?)` and `recentLeases(q, boardId)`; `leaseBoards(q, ids, presence?)`, the board part of lease items; `capabilitiesOf(family, efuseProtection, driver?)`, `TUNNEL_ORDER`, `RATED_ERASE_CYCLES`, `RECENT_LEASES` (20). |
| `api/leases.ts` | `createLease`, `listLeases`, `getLease`, `renewLease`, `releaseLease`; `leaseResponses(q, views, logCursor, presence?)` and `leaseResponse(q, view, logCursor, presence?)`, the `Lease` answers; the log cursor seam `LogCursorSource` with `emptyLogCursors` and `EMPTY_LOG_CURSOR`. |
| `api/tickets.ts` | `getTicket`, `heartbeatTicket`, `cancelTicket`. |
| `api/flash.ts` | `flashBoard`; `receiveUpload(request, dir, limit)`, `uploadedImage(upload, options, policy)`, `boardCapabilities(services, boardId)`, `clearUploads(dataDir)`, `MAX_UPLOAD_BYTES`, `UPLOAD_OVERHEAD_BYTES`, `MAX_UPLOAD_PARTS`, `UPLOADS_DIR`. |
| `api/reset.ts` | `resetBoard`. |
| `api/log.ts` | `readLog`. |
| `api/events.ts` | `listEvents` and `subscribeEvents`; `viewerOf(principal)`, `deliverEvent(socket, event, maxBuffered?)` with its `EventSocket` type, `MAX_BUFFERED_BYTES`, `EVENTS_CLOSE`. |
| `events/store.ts` | The event store: `readEvents`, `eventFromRow`, `cursorExpired`, and the visibility rule `EventViewer`, `EventAudience`, `eventAudience`, `canSee`. |
| `events/bus.ts` | `EventBus`, the live side of the store for `WS /events`. |
| `api/admin.ts` | The owner routes below, and `leaseSummary(leaseView)`. |
| `api/openapi.ts` | `getOpenApi`, `openApiDocument(app)`, `openApiText(app)`, `OPENAPI_FILE`. |
| `api/errors.ts` | `errorHandler`, `notFoundHandler`, `validationHook`, `invalidRequest`, `sendError`, `ERROR_RESPONSE`. |

`boardViews` builds every `Board` from SQLite, the lease engine and `presence`, ordered by ID. `presence` is the `BoardPresence` of the board registry ([the boards technical document](boards-technical.md#the-board-registry)), which `startServer` puts in `Services.presence`; the route handlers pass it on, and without one (`Services` built by the route tests) it is null and a board that is not `offline` counts as present with every interface present on no known tty ([the decision](../decisions/boards.md#the-api-shows-presence-and-ttys-from-the-board-registry)).

- `interfaces`: the `board_interface` rows (one per interface type the board ever had), in `TUNNEL_ORDER` (`uart`, `usb-serial-jtag`, `usb-cdc`: the tunnel prefers a UART bridge, which firmware cannot take over); each is `present` with its `tty` (`/dev/ttyUSB0`) while the registry has a device for that type, else `present: false` and `tty` null. `slot` is the slot of the first present interface, else `last_slot_id`.
- `capabilities` (`capabilitiesOf(family, efuseProtection, driver)`): `serial` true; `reset`, `bootloader`, `flash` and `power_cycle` as the family's driver declares them (`DriverCapabilities`, from `presence.capabilities(family)`), and without a driver for the family, `reset`, `bootloader` and `flash` for `esp`, `power_cycle` `emulated` for `esp` and `none` otherwise; a verified per-port fake slot reports `power: true` and `power_cycle: real` (plan KTD14); `jtag` false; `efuse_writable` when eFuse protection is off in `board_settings`.
- `power`: the slot of the preferred present interface, or the slot pinned by an ongoing power action or an explicit `off` (`backend`, `verdict`, `state`); also shown for an absent board on a held, switched-off slot, otherwise null while absent.
- `holder`: the active lease on the board, from `engine.listLeases`, with its in-memory deadlines.
- `queueLength`: queued tickets with at least one selector for which `isMatchable` holds on the board.
- `unavailableReason`: `unavailableReason(status, { detail: status_detail, leaseMode: holder mode, recoverable, reserved })`, `reserved` being whether the board is reserved for a starving ticket (`reservedBoards`, [the leases technical document](leases-technical.md#starvation)), which makes a `free`, `powered_off` or `unidentified` board `reserved`; and `disabled` for a board excluded from the pool without a holder.
- `health`: from `board_health` when the row exists. `flashWear` (for `esp` boards; null otherwise) is the highest `erase_regions` cycle count over `RATED_ERASE_CYCLES` (100 000), as a percentage, with `lowerBound: true`; the odometer's `eraseCycles` is that count, its `since` the row's or the board's `first_seen_at`, its `scope` the row's or `slot` for a slot fingerprint; counters are 0 without a row.

`getBoard` (`GET /api/v1/boards/:id`, `id` checked with `BoardIdSchema`) is `boardViews` of that one board plus `recentLeases`: its last `RECENT_LEASES` leases by `created_at`, newest first, as `BoardLeaseHistoryEntry` (`leaseId`, `owner`, `mode`, `createdAt`, `endedAt`, `endReason`). A board ID no row has is `not_found` with `No board <id>.` and the hint `GET /api/v1/boards lists the boards of this farm.`

### Lease and ticket routes

The routes validate with the shared schemas, pass `callerOf(c).owner` to the lease engine, and answer what it returns; the engine throws the shared errors (`not_found`, `lease_not_owned`, `ticket_not_owned`, `lease_ended` with the end reason, `ticket_expired`, `ticket_cancelled`, `no_matching_board`, `lease_limit`, `invalid_request`), whose messages are in [the leases technical document](leases-technical.md#failure-modes). Which calls count as activity and claim a lease is the engine's too ([Lease lifetime](leases-technical.md#lease-lifetime)).

| Route | Engine call | Answer |
|---|---|---|
| `POST /api/v1/leases` | `requestLease(owner, body, { idempotencyKey })`, with the `Idempotency-Key` header checked by `IdempotencyKeySchema` (a bad one is `invalid_request` with `details.target` `header`) | `201` `{ kind: "lease", lease }` or `202` `{ kind: "ticket", ticket }`, a replayed key included (the lease or ticket as it is now) |
| `GET /api/v1/leases` | `listLeases(owner, { active, limit })` | `{ leases }`: the newest `limit` (100 by default), oldest first ([the decision](../decisions/api.md#a-lease-list-holds-the-newest-100-leases-by-default)). Always the caller's own leases: `owner=me` says so explicitly and changes nothing ([the decision](../decisions/api.md#an-agent-lists-only-its-own-leases)). |
| `GET /api/v1/leases/:id` | `useLease(owner, id)` | `Lease` |
| `POST /api/v1/leases/:id/renew` | `renewLease(owner, id, { until })` | `Lease`. The body is optional: none, `{}`, or `RenewRequestSchema`; without a JSON content type it is read as `{}`. |
| `DELETE /api/v1/leases/:id` | `releaseLease(owner, id)` | `Lease`, ended |
| `GET /api/v1/tickets/:id` | `getTicket(owner, id)` | `Ticket` |
| `POST /api/v1/tickets/:id/heartbeat` | `heartbeatTicket(owner, id)` | `Ticket` |
| `DELETE /api/v1/tickets/:id` | `cancelTicket(owner, id)` | `Ticket` |

`leaseResponses(q, views, logCursor)` turns the engine's `LeaseView`s into the shared `Lease`s, with one query for the boards of all of them and one for their running operations (`leaseResponse` does it for one): the engine's fields without `ticketId`, and per item the `LeaseBoard` from `leaseBoards` (the same fields and `presence` as `boardViews`), `interface` (the first present interface in `TUNNEL_ORDER`, or null while none is present), `tunnelConnected`, and `logCursor` from the `LogCursorSource` in `Services`. `operation` is the newest `operation` row of the lease in state `running` with kind `flash`, `reset` or `power` (a `capture` row belongs to the flash or reset it is part of), as `{ id, kind, boardId, startedAt }`, or null; power actions, flashes and resets record these rows. `startServer` returns the active writer’s cursor, the final indexed position for a closed log, or `c_0` before the first segment exists.

### Board operation routes

`POST /api/v1/leases/:id/flash`, `POST /api/v1/leases/:id/reset` and `GET /api/v1/leases/:id/log` first call `useLease(owner, id)`, so ownership, an ended lease (`lease_ended` with its reason) and activity work as for the lease routes, then pick the board with `boardOf` from the request's `board`. Flash and reset run as lease operations of `BoardOperations` (`Services.operations`, [the leases technical document](leases-technical.md#flash-and-reset-operations)): one at a time per lease, shared with power actions and tunnel resets (`board_busy_operation`, 409, to the second, also on another board of the lease), the lease `busy` meanwhile. Without `Services.operations` they answer `board_unavailable`, and the log route without `Services.readLog`.

- Reset (`resetBoard`) takes `ResetRequestSchema` as JSON. The board needs the `reset` capability, or `bootloader` for `mode: "bootloader"`, as `GET /boards` reports it (`boardCapabilities`); otherwise `capability_missing` with `details.capability`. It answers `ResetResultSchema` with `logCursor` the log position just before the reset's `reset` marker, so a read from it starts with the marker, and `capture` when `capture` was given.
- Flash (`flashBoard`) takes `multipart/form-data`. Before a byte of the body is read, `useLease` runs, a lease that is not `active` is refused with `board_busy_operation`, and so is a lease that already has an upload arriving or being flashed: one upload per lease at a time, held until the flash ends (a set per lease engine, shared by the TCP app and the admin socket's), so parallel uploads cannot fill the data directory the session logs share. `receiveUpload` refuses a body that is not `multipart/form-data` (`invalid_request`, `The flash upload needs a multipart/form-data body.`) and a `Content-Length` over `MAX_UPLOAD_BYTES` (`MAX_IMAGE_BYTES` plus `UPLOAD_OVERHEAD_BYTES`, 64 KiB for the framing and text fields, so a merged 16 MB image fits) with `payload_too_large` (413, `The upload is larger than the <limit> bytes the server reads.`, `details.limit`) before reading anything, and a body without a length (chunked) as soon as more than that has arrived; nothing is buffered whole. The body streams through `@fastify/busboy` (`preservePath`, so a build file keeps its relative path; parts named `image` or `files` are files, every other part a text field; at most `MAX_UPLOAD_PARTS`, 256, parts and 4096 bytes per field). Each file is written to `part-<n>` in a new directory under `<dataDir>/uploads/` (`UPLOADS_DIR`), removed when the request ends; `clearUploads` removes what a crash left at startup. The client's file name is only a key: a `files` part whose name is empty, absolute (`/…`, `C:…`) or climbs out with `..` is refused (`The file "<name>" of the build directory is an absolute path; name each file by its path inside the directory.`), and so is a name sent twice. The text fields go through `multipartTextFields` to `FlashOptionsSchema` (`invalid_request` with `details.target` `form`). The board needs the `flash` capability (`capability_missing`). `uploadedImage` then wants exactly one `image` part with `offset` (`A single .bin needs offset, e.g. 0x10000.`) or the `files` parts without it (`offset applies to a single .bin; flasher_args.json gives the offsets.`), neither both nor none, and checks it with `imageFromBin` or `imageFromBuild` against the board's flash size, its chip and `efuse_writable` ([the boards technical document](boards-technical.md#images)), whose `flasher_args.json` paths are keys into the uploaded files too. It answers `FlashResultSchema`: `written` per part, `verified` true (esptool's MD5 check failed the write otherwise), `logCursor` at the reset after flashing, and `capture`. A failed write is `flash_failed` (502) with esptool's error in the message (`Flashing failed: esptool write-flash failed: …`), and the lease stays active; a reset that fails after a successful write is `operation_failed` with `reason` `reset_failed`, `details.written: true` and `retryable: false`, overriding the code's row, since resending the flash would write it again for nothing.
- A capture's `log` is one read of the log with the default limit, `DEFAULT_READ_LIMIT` (1 MiB); a longer window answers `truncated: true`, and the rest is read with `GET /log` from `log.cursor`.
- Log (`readLog`) takes `LogQuerySchema` as the query and answers `Services.readLog`, the lease recordings' `read` ([the serial logs technical document](serial-logs-technical.md#reading-a-session-log)), as `LogReadSchema`.

### Event routes

Both routes on `/api/v1/events` read the `event` table, which the scheduler fills in each command's transaction ([the decision](../decisions/leases.md#events-are-stored-in-the-transaction-of-the-command-that-produced-them)), with one visibility rule (`events/store.ts`, [the decision](../decisions/api.md#an-agent-sees-the-events-of-its-own-leases-and-tickets-and-of-boards)). `viewerOf(principal)` is `{ owner, everything }`, `everything` true for a principal with owner scope. Such a viewer sees every event; any other sees an event whose `lease_id` names a lease it owns, else whose `ticket_id` names a ticket it owns, and every event that names neither (`board.status` today). An event naming a lease or ticket with no row is seen only by `everything` viewers. `readEvents` applies the rule in SQL (`event` left-joined with `lease` and `ticket`), and the bus with `eventAudience` and `canSee` on the `EventColumns` the scheduler hands its subscribers, so both answer the same.

`GET /api/v1/events` (`listEvents`) is `readEvents(repo, viewer, { since, limit })`, which takes the `Repository` to read the pruned mark:

- Without `since`, after the highest pruned ID (from the oldest stored event while nothing was pruned), so the kept notifications below it, whose IDs the next read would refuse, are not returned; with it, after the event whose ID it is. `since` is checked against `Repository.eventsPrunedThrough()`, the highest ID `pruneEvents` ever deleted (the `setting` row `events.prunedThrough`, `EVENTS_PRUNED_THROUGH_KEY`, [the server technical document](server-technical.md#repository-layer)): equal to it, it holds; above it, it must be the decimal ID of a stored event; below it, or not a decimal ID at all, it is `cursor_expired` with `Event <since> is no longer kept (events are kept 30 days), or it is not from this server.` and `details.since` ([the decision](../decisions/api.md#a-cursor-below-the-highest-pruned-event-has-expired)).
- `events`: the visible events by ascending ID, at most `limit`, each `eventFromRow` (`id` the row ID as a decimal string, `type`, `at`, `level`, `data`).
- `cursor`: the last event's ID; with none returned, `since`, or without `since` the higher of the newest stored event's ID and the pruned mark, so a caller that sees nothing yet starts from now next time, and no cursor `readEvents` answers is below the mark; null only while no event was ever stored.

A `WS /api/v1/events` socket is tracked by the session or token that opened it and closes with `4401` and `The session or token that opened this socket has ended.` when that credential ends ([the auth technical document](auth-technical.md#open-websockets)).

`WS /api/v1/events` (`subscribeEvents`) is a handler registered with `app.get` on the same path before `listEvents`: it passes the request on unless the scope check resolved it to `subscribeEvents` (an `Upgrade: websocket` request), and otherwise upgrades it with `upgradeWebSocket` of `@hono/node-server`. A refused upgrade (no principal, no scope) gets the error's HTTP status with an empty body, since the node adapter writes no body on a refused upgrade. On open it subscribes to the `EventBus` with the principal's viewer, then sends each visible event as one JSON text frame, from then on only: it replays nothing and ignores incoming frames ([the decision](../decisions/api.md#ws-events-is-live-only)). Each send is `deliverEvent`: a socket that is not open is skipped, and one whose `bufferedAmount` is over `MAX_BUFFERED_BYTES` (1 MiB) is closed with `1013` and `Too many unread events; reconnect and read the gap with GET /api/v1/events?since=.`, after which the handler ends the subscription. On close the subscription ends; when the bus closes (server shutdown), or has closed already because the upgrade finished during the shutdown, the socket is closed with `1001` and `The server is shutting down.` (`EVENTS_CLOSE`).

`new EventBus(scheduler, q, onError)` subscribes to the scheduler once. For each event it calls each subscriber allowed to see it, in commit order; it looks up the event's audience (one query by lease or ticket ID) once, and only when a subscriber whose viewer is not `everything` is attached. A subscriber that throws goes to `onError` and the others still get the event. `subscribe(viewer, send, close?)` returns the function that ends the subscription; `size` counts them; `close()` stops listening to the scheduler, calls every subscription's `close`, and makes later `subscribe` calls call their `close` at once; a second `close()` does nothing.

### Owner routes

| Route | What it does |
|---|---|
| `GET /api/v1/status` | `FarmStatus`: `engine.listLeases(undefined, { active: true })` as lease summaries, and the number of queued tickets. Not activity on any lease. |
| `POST /api/v1/leases/:id/force-release` | `engine.endLease(id, "revoked_by_user", { detail: "force_release" })`, answered with the ended lease's summary. An unknown ID is `not_found` (`No lease <id>.`); a lease that has already ended is `lease_ended` with its end reason, `Lease <id> has already ended (<reason>).` |
| `GET /api/v1/settings` | `readLeaseSettings`, the lease settings in force. |
| `PATCH /api/v1/settings` | Writes each given setting with `Repository.setSetting` in one scheduler command (`updateSettings`), then answers the settings in force. |
| `GET /api/v1/settings/logs` | Measures indexed log files and available disk space and returns both effective retention limits. |
| `PATCH /api/v1/settings/logs` | Updates the supplied limits in one scheduler transaction and returns both limits. |
| `POST /api/v1/boards/:id/retry` (`retryBoard`) | `BoardActions.retry`: probing and a full cleanup. Answers the `Board` as it is now, `cleaning`. |
| `POST /api/v1/boards/:id/rebaseline` (`rebaselineBoard`) | `BoardActions.rebaseline`: a new eFuse baseline and a full cleanup; the way out of `tainted`. Answers the `Board`, `cleaning`. |
| `POST /api/v1/boards/:id/enable` (`enableBoard`) | `BoardActions.enable`. Answers the `Board`. |
| `POST /api/v1/boards/:id/disable` (`disableBoard`) | `BoardActions.disable`. Answers the `Board`. |
| `POST /api/v1/boards/:id/clean` (`cleanBoard`) | `BoardActions.clean` with the optional body `CleanRequest` `{ mode?: "full" \| "reset" \| "idle" }`. Answers the `Board`, `cleaning`. A body that is not JSON is `invalid_request` (`The body is not JSON.`), and one that is not `{}` or `{ mode }` with a known mode (unknown keys included) is `invalid_request` (`The body must be {} or {"mode": "full" \| "reset" \| "idle"}.`). |
| `POST /api/v1/boards/:id/flash-test` (`flashTestBoard`) | `BoardActions.flashTest`, awaited: `FlashTestResult` `{ boardId, ok, bytes, board }`. Only for `esp` and `sim` boards. |
| `POST /api/v1/boards/:id/identify` (`identifyBoard`) | `BoardActions.identify` with `IdentifyRequest` `{ on (default true), seconds? (1 to 600) }`: `IdentifyResult` `{ boardId, identify, led, slot }`. |

The board routes are `src/api/board-actions.ts`, on `Services.boardActions` (`internal_error` `Board actions are not available on this server.` without it). Their refusals and what they do are in [the cleanup technical document](cleanup-technical.md#owner-actions). `retryBoard`, `rebaselineBoard`, `cleanBoard` and `flashTestBoard` have `resend: "never"`: a repeat starts another cleanup or wears the flash again; `enableBoard`, `disableBoard` and `identifyBoard` are `safe`. Their paths do not overlap `GET /boards/:id`, which has another method.

They need owner scope: the owner's session or the admin socket; agent tokens are refused ([the auth technical document](auth-technical.md#principals)).

### The OpenAPI document

`openApiDocument(app)` is `app.getOpenAPI31Document` of `@hono/zod-openapi`: OpenAPI 3.1.0, `info.title` `boardyard`, `info.version` the API version `v1` (not the server version, so the document changes only with the API), and one component per schema with a zod `id` (`Board`, `Error`, …). `GET /api/v1/openapi.json` (`getOpenApi`, agent scope) serves it, built on the first request. It holds every HTTP route of the registry but the three Better Auth routes, which Better Auth's handler serves and its documentation describes. `openApiText(app)` is the document as two-space JSON with a final newline; `boardyard openapi --out openapi.json` (the server's `openapi` script, `pnpm --filter @boardyard/server openapi`) writes it to `packages/server/openapi.json`, which is committed, so a change to the API shows in the pull request, and which `test/api/version.test.ts` compares with the generated text ([the decision](../decisions/api.md#the-openapi-document-is-committed-and-checked-by-a-test)). Biome skips the file, so its formatting stays `JSON.stringify`'s.

## Configuration

None. `MIN_CLIENT_VERSION` (`0.0.0`) is a constant, raised by hand when a server change breaks older clients.

## Failure modes

The error body (`ErrorBodySchema`, its inner object `ErrorDetailSchema`) is `{"error": {"code", "message", "reason"?, "retryable", "hint", "details"?}}`. `code` is one of the codes below or, from a newer server, any other non-empty string. The server always sends `retryable` and `hint`, but the schema has them optional, so a body in the specification's format, `{code, message, reason}`, still parses; `BoardyardError.fromBody` then takes them from the code's row, or `false` and `""` for a code this version does not know. `reason` refines the code (the end reason for `lease_ended`; who cancelled the ticket for `ticket_cancelled`: `client`, `owner`, `token_revoked` or `token_expired`, as `by` in the `ticket.cancelled` event); `details` carries structured context such as `NoMatchingBoardDetails` or `capability`. `ERRORS` is the table, one row per code; `satisfies Record<string, ErrorSpec>` makes a row without all five fields a type error, and `test/errors.test.ts` checks the same at run time. "Client only" codes are produced by the CLI or MCP server, never by the server. `retryable` means that the same request sent again later, unchanged, may succeed. It is a hint, not a promise: a client resends on its own only what the registry's `resend` allows, and only a bounded number of times ([the decision](../decisions/api.md#errors-carry-retryable-and-hint-and-map-to-the-specs-exit-codes)).

| Code | HTTP | Exit | Retryable | Default message | Hint |
|---|---|---|---|---|---|
| `invalid_request` | 400 | 2 | no | `The request is not valid.` | `Fix the fields named in details and send the request again.` |
| `unauthorized` | 401 | 1 | no | `Authentication is required.` | `Pass a token with --token, BOARDYARD_TOKEN, or ~/.config/boardyard/config.toml.` |
| `forbidden` | 403 | 1 | no | `This operation needs owner access.` | `Agent tokens cannot call owner operations; the farm owner can, from the web UI or with boardyard admin.` |
| `not_found` | 404 | 1 | no | `No such resource.` | `Check the ID; 'by boards' lists boards, and GET /api/v1/leases?owner=me lists your leases.` |
| `lease_not_owned` | 403 | 1 | no | `The lease belongs to another token.` | `Use the token that created the lease, or request a lease of your own.` |
| `ticket_not_owned` | 403 | 1 | no | `The ticket belongs to another token.` | `Use the token that created the ticket, or request a lease of your own.` |
| `lease_ended` | 410 | 5 | no | `The lease has ended.` | `A lease never comes back; request a new one. reason says why it ended.` |
| `ticket_expired` | 410 | 4 | no | `The ticket expired because it got no heartbeat in time.` | `Request the lease again and heartbeat the new ticket before its heartbeatExpiresAt.` |
| `ticket_cancelled` | 410 | 4 | no | `The ticket was cancelled.` | `It was deleted by its client, removed by the owner, or its token was revoked or expired; request again with a valid token if still needed.` |
| `no_matching_board` | 409 | 3 | no | `No board matches the selector.` | `details lists the families, chips, tags, and interfaces that exist and the closest boards; relax the selector.` |
| `long_lease_limit` | 409 | 1 | yes | `The limit on long leases for this chip is reached.` | `Request a normal lease, or try again when a long lease ends.` |
| `lease_limit` | 429 | 1 | yes | `This token holds as many leases as it may.` | `Release a lease you no longer need, then request again.` |
| `board_required` | 400 | 2 | no | `The lease holds several boards; name one with the board parameter.` | `Pass board=BOARD_ID (--board in the CLI); the lease's items list its boards.` |
| `board_not_in_lease` | 400 | 2 | no | `The board is not part of this lease.` | `Pass the ID of one of the boards in the lease's items.` |
| `capability_missing` | 409 | 6 | no | `The board cannot do this.` | `Check the board's capabilities first; details.capability names the missing one.` |
| `board_busy_operation` | 409 | 6 | yes | `Another operation is running on the board.` | `Wait for lease.operation.finished, then try again.` |
| `tunnel_in_use` | 409 | 6 | yes | `A tunnel to this board of the lease is already connected.` | `Only one local connection per board is allowed; close the other tunnel first.` |
| `board_unavailable` | 409 | 6 | yes | `The board is not in a state that allows this.` | `details.status gives the board's status; try again when it changes.` |
| `payload_too_large` | 413 | 2 | no | `The upload is larger than the server accepts.` | `details.limit gives the limit in bytes; flash a smaller image.` |
| `image_rejected` | 422 | 2 | no | `The image was rejected by the server's protection policy.` | `Images that burn eFuses or enable secure boot or flash encryption need a board with efuse_writable.` |
| `flash_failed` | 502 | 6 | yes | `Flashing failed.` | `The lease is still active; message carries the flasher's error. Try again or reset the board.` |
| `operation_failed` | 502 | 6 | yes | `The operation on the board failed.` | `The lease is still active; reason says how it failed (for example timeout). Try again.` |
| `interrupted` | 503 | 6 | yes | `The operation was interrupted by a server restart.` | `The lease is still active; run the operation again.` |
| `cursor_expired` | 410 | 1 | no | `The cursor points at data that is no longer kept.` | `Read again without the cursor and continue from the cursor in the answer; a log read may give a timestamp instead.` |
| `client_outdated` | none (client only) | 7 | no | `The client version is outside the range this server supports.` | `Install a client version inside clients of GET /api/version: from min, inclusive, to below, exclusive.` |
| `rate_limited` | 429 | 1 | yes | `Too many failed sign-in attempts from this address.` | `Wait a minute before signing in again; the Retry-After header says how many seconds.` |
| `internal_error` | 500 | 1 | yes | `The server failed unexpectedly.` | `Try again; if it persists, the server log has the details.` |
| `queue_timeout` | none (client only) | 4 | yes | `No board was granted before the wait ended.` | `Wait longer (--wait), or relax the selector.` |
| `server_unreachable` | none (client only) | 1 | yes | `The server could not be reached.` | `Check the server address in ~/.config/boardyard/config.toml (default boardyard.local) and the network.` |
| `config_invalid` | none (client only) | 1 | no | `The configuration file cannot be used.` | `~/.config/boardyard/config.toml must be readable by its owner only (chmod 600) and hold server and token as TOML strings.` |

The `by` exit codes (`EXIT_CODES`, from [the specification](../spec.md#client-cli-and-mcp)):

| Exit | Name | Meaning |
|---|---|---|
| 0 | `ok` | The command did what it was asked. |
| 1 | `error` | Any failure no other code covers: authentication, network, server errors, ownership. |
| 2 | `usage` | The command line or the request was malformed. |
| 3 | `no_matching_board` | No present board can ever satisfy the selector. |
| 4 | `queue_timeout` | Waiting in the queue ended without a lease. |
| 5 | `lease_ended` | The lease has ended; it can never be used again. |
| 6 | `board_error` | The board, or an operation on it, failed or cannot be done. |
| 7 | `client_outdated` | The client version is outside the range the server supports. |

Why codes map to these exit codes: [the decision](../decisions/api.md#errors-carry-retryable-and-hint-and-map-to-the-specs-exit-codes).

### How the server answers errors

`errorHandler` (`packages/server/src/api/errors.ts`) turns whatever a middleware or handler throws into the error body, with the HTTP status of its code:

- A `BoardyardError` keeps its code, message, reason and details.
- A request that fails its route's schema (`validationHook`): `invalid_request`, its message the issues joined as `<path>: <zod message>`, and `details` `{ target, issues }`, where `target` is the part that failed (`json`, `query`, `param`) and each issue is `{ path, message }`, `path` an array of strings.
- A route whose body is `required` and JSON (its `content` has `application/json` or a `+json` type) refuses a request whose `content-type` is not one of those, with or without a body, before its own middleware and its validators run (`requireJsonBody` in `api/route.ts`): `invalid_request` with `The request needs a JSON body, sent with content-type: application/json.`, the hint `Send the body as JSON, with content-type: application/json.` (`JSON_BODY_HINT`), and `details` `{ target: "json", issues: [] }`. A required upload (`application/octet-stream`, `multipart/form-data`) gets no such check. Hono's validator would otherwise skip the body of a request without a content type, and answer 415 for another type.
- A Hono `HTTPException` with status 400, 401, 403, 404, 413 or 415 maps to `invalid_request`, `unauthorized`, `forbidden`, `not_found`, `payload_too_large` and `invalid_request`, with Hono's message (for 415, the message above). A body Hono's validator cannot parse names no field, so `details` names the part with no issues and the hint says how to send it: `Malformed JSON in request body` gets `{ target: "json", issues: [] }` and the JSON hint above; `Malformed FormData request.` (with the parser's reason after it) gets `{ target: "form", issues: [] }` and `Send the body as multipart/form-data or application/x-www-form-urlencoded.` (`FORM_BODY_HINT`). Any other 400 of Hono keeps the table's hint and has no `details`.
- Anything else is logged at `error` as `<METHOD> <path> failed` with the error, and answered `internal_error` with the table's message, so internals never reach the client.

A path no route serves is `not_found` with `No route <METHOD> <path>.` and the hint `GET /api/v1/openapi.json lists every route of this server.`, from the scope check inside the API and from `notFoundHandler` outside it.

## Tests

Run with `pnpm test`; the files are in `packages/shared/test/`, and the server's route tests in `packages/server/test/api/`.

| File | What it covers |
|---|---|
| `selector.test.ts` | Selector matching: a `{chip: "esp32c6", tags: ["psram"]}` selector matches a C6 tagged `psram` and `bme280@i2c` and not an untagged C6; `efuse_writable` boards match only with `allowEfuseWritable`, also by `boardId`; a `boardId` selector matches its board regardless of tags; family, interface and empty selectors; the mismatch list; strictness of `SelectorSchema`; `noMatchingBoardDetails`, including that `available` leaves out `efuse_writable` boards, that a `boardId` selector keeps the named board among the near misses and lists no unrelated boards, the order of near misses, an interface that matches while not present, repeated tags (refused in requests, read in responses), the error messages and paths of invalid selectors, including unknown keys beside a mix of forms, every issue of the form aimed at in one message, and a `boardId` left `undefined`; a JSON Schema without `not`; a `boardId` kept in a response selector; an attribute selector with `boardId: undefined`; `available.interfaces` with an interface that is not present; `SelectorInResponseSchema` keeping unknown fields and refusing a `boardId` it cannot parse; board IDs in responses checked with the closed format; the attribute fields a boardId selector cannot carry, named from the attribute form. |
| `errors.test.ts` | Every error code has the five fields, a known exit code and an HTTP status of at least 400 or none; `client_outdated` exits 7 and `no_matching_board` 3; the codes of the spec and of plan KTD17 exist; error bodies and the `BoardyardError` round trip; a code from a newer server parses, exits 1, and keeps the body's `retryable` and `hint`; `ticket_expired` and `cursor_expired` are not retryable; the `cursor_expired` hint sends a timestamp only to log reads; the `ticket_expired` hint names `heartbeatExpiresAt`; `client_outdated` has no HTTP status; `fromBody` keeps the response's status; a body in the specification's format, without `retryable` and `hint`, parses and gets them from the table (or `false` and `""` for an unknown code); a `cause` stays out of the body. |
| `operations.test.ts` | Unique operation IDs and routes; every non-public route under `/api/v1`; the public routes are the version, the health check, first run and sign-in; the owner routes listed; the spec's API table is covered; every per-board operation's request schema has an optional `board`; no two routes that one request could match; `findOperation`, including `HEAD`, query strings and trailing slashes; a literal segment winning over a parameter in `operationResolver`; which operations a client may resend (`never` for reset, power, flash, defining a simulated board, and the board actions retry, rebaseline, clean and flash-test, `with-idempotency-key` for `createLease`); the `doneAnswer` of `releaseLease`, `cancelTicket` and `forceReleaseLease` and `isDoneAnswer`; the list of owner routes; the same scope for an HTTP and a WebSocket route on one path. |
| `schemas.test.ts` | Every exported schema converts to JSON Schema (input and output); responses drop unknown fields (a board) while requests refuse them, and a selector in a lease item keeps them; the capability names; the cross-field rules of lease requests and captures after an aborting error in another field, and not on an array body; baud rate bounds; the lower bound of `idleTimeout`, the number of `items` and the length of `label`; `limit` of `GET /leases` (default, bounds, decimal strings only); root hub slot IDs and port 0; `active` as `true` or `false` only; a hold with a null `idleTimeout`; a capture at `bootBaud` alone, capture options without `capture`, and `captureSettings`; a `since` that is neither a cursor nor a full timestamp; file arrays dropped by `multipartTextFields`; end reasons in a board's lease history; a repeated text field kept by `multipartTextFields`; `safeParseEvent`; lease requests (defaults, `selector` or `items`, a repeated `boardId`, `until` with `mode: long`, the `idleTimeout` cap); JSON numbers in a reset body and decimal strings in flash, log and event queries; the baud switch rules, including a timed switch at or after the end of the capture and an `appBaud` with no switch; the image part name and `multipartTextFields` removing file parts by name, so a text field sent as a file fails; a switch to the default `appBaud`, a switch that changes nothing, a value invalid on its own reported once; capture rules applied beside an invalid `board`; the input types of JSON and multipart capture fields (a compile-time check with `expectTypeOf`); flash offsets (the `0x` prefix in either case) as numbers up to `0xffffffff`, and `parseFlashOffset` refusing anything else; `parseEvent` and `parseEventList` skipping unknown event types and frames without a type, and setting aside events they cannot parse; `ticket.cancelled` by `token_expired`; an empty event list with a null cursor; the event type list; `LeaseSettingsUpdateSchema` taking only positive whole numbers for the three known settings. |
| `packages/server/test/serial/retention.test.ts` | Owner GET and PATCH on `/api/v1/settings/logs`, usage including open segments, rejection of agent reads (403) and invalid limits (400), partial and empty updates. |
| `packages/server/test/api/version.test.ts` | `GET /api/version` returns `SERVER_VERSION`, `["v1"]` and the client range, which follows the server version; it and `/healthz` (also `HEAD`) need no principal; the security headers on answers and errors, without HSTS; unknown routes, a method the registry lacks, and a trailing slash answered `not_found` in the error format; `invalid_request` with `details.target` and the failing field, and for a body that is not JSON; a required body missing, sent without a content type, or as `text/plain` refused with `invalid_request` and nothing logged; `internal_error` with the failure logged; the OpenAPI document served with every HTTP route of the registry, without the WebSocket routes (`WEBSOCKET_ROUTES`: `openTunnel`, `subscribeEvents`, an explicit list the registry's `ws` entries must equal) and the Better Auth routes (`BETTER_AUTH_ROUTES`: `signIn`, `signOut`, `getSession`), each with its registry method, path and `x-boardyard-scope`; `packages/server/openapi.json` equal to the generated document. |
| `packages/server/test/api/leases.test.ts` | Through the app on a lease engine with `FakeClock` and a hand-finished cleanup, with principals by bearer token (`test/api/helpers.ts`): `POST /leases` answering `201` with a lease (claimed, with absolute deadlines, the board, `interface`, `logCursor` `c_0`) and `202` with a ticket at position 1, both parsed with `LeaseRequestResultSchema`; `no_matching_board` with the chips that exist; an invalid body; the same `Idempotency-Key` twice giving the same lease and the same ticket, a granted ticket replayed with its `leaseId`, keys kept per token, a key forgotten after 10 minutes (its row replaced), a key reused with another body, and keys that are too long or not visible ASCII; `GET /leases?owner=me&active=true` listing only the caller's active leases, `active=false`, `active=yes` refused, the newest `limit` leases oldest first and limits out of range refused, and a list that is not activity; get and renew moving the idle deadline, renew with no body, `{}`, and `until` refused; release; `lease_ended` with the reason on every route of an ended lease and the done answer of a repeated release; `lease_not_owned`, `not_found` and an ID that fails its schema; `GET /tickets/:id` of a granted ticket returning the `leaseId`, the heartbeat too, and the lease claimed by its first call; heartbeat, `ticket_not_owned`, cancel and the done answer of a repeated cancel; `GET /boards/:id` with its recent leases, `not_found` and a malformed ID; and acquire, renew and release over HTTP against a running server. |
| `packages/server/test/api/events.test.ts` | Against a running server with principals by bearer token: a `WS /events` client receiving `ticket.granted` then `lease.ended` for its lease and `board.status` events, but not another token's `lease.ended`, in ID order; an upgrade without credentials refused with `401`; subscribers closed with `1001` when the server stops; `GET /events` on the same path. Through the app: `GET /events` listing the caller's events and board events, another token's, and every event for the owner; paging with `limit` and `since`; the cursor of an empty store, of no new event, and of a caller that sees nothing new; `limit=0` refused; a cursor equal to the highest pruned ID still holding, `cursor_expired` for an unknown ID and a non-numeric one, and the read without `since` after it; `cursor_expired` for a cursor below the highest pruned ID although its row is a kept notification; a read without `since` after pruning starting after the mark, with a cursor the next read accepts, also on an idle farm whose only kept row is a notification below the mark. The bus: a throwing subscriber not keeping the event from the others, unsubscribing, `close`, and a subscription made after `close` closed at once. `deliverEvent` with a stub socket: one JSON frame, a socket that is not open skipped, and the `1013` close above `MAX_BUFFERED_BYTES`. Shutdown: a client that stops reading is terminated after `WEBSOCKET_CLOSE_GRACE_MS`. |
| `packages/server/test/api/tokens.test.ts` | Against a running server with real accounts: a new token shown once with its `start`, expiry, `servers` and `configCommand`, and the list showing its last use, client address and active lease without ever holding the token; a taken name, malformed names, a past expiry and one more than 3653 days ahead refused; an agent token `forbidden` on all three token routes; revocation ending the token's lease `revoked_by_user` (detail `token_revoked`) and cancelling its queued ticket (`token_revoked`), the token refused afterwards, a second revocation answered the done answer and an unknown ID not, and the name free again; a lease request of a token revoked after its authentication refused `unauthorized`, while the owner still leases; a revocation whose engine command fails keeping the key and the lease, closing the socket, and succeeding when sent again; three concurrent creations of one name giving one token and two `invalid_request`; a token created over the admin socket without the request's origin among its servers; an `/events` socket of a token without a lease closed with 4401 at revocation; the tunnel of a revoked token's lease sent `lease.ended` and closed with `1000` `revoked_by_user`; on `FakeClock`, an expired token's lease ended with detail `token_expired`, its heartbeated ticket cancelled, its `/events` socket closed and its key deleted, while another token keeps working; an expired token whose key the plugin deleted and whose name a new token took leaving its lease to the new token; a failed expiry tried again a minute later; a token that expired while the server was down ending its restored lease at the next start. `serverAddresses` with the request's origin, the host name and LAN addresses, ports, TLS, loopback names left out and the loopback fallback; `configCommand` run by `sh` over an existing `0644` file, writing both values with mode `0600`. |
| `packages/server/test/api/route.test.ts` | `defineRoute`: a required `application/octet-stream` body is accepted without a JSON content type; on a JSON route, `requireJsonBody` refuses first, with its hint, and the route's own middleware still runs on an accepted request; a malformed `multipart/form-data` body answered with `target: "form"` and the form hint; any other 400 of Hono with the table's hint and no details. |
| `packages/server/test/api/flash.test.ts` | Against a running server with a fake board behind a fake transport: a `.bin` at `0x10000` with `capture=10` flashed with `reset: false`, then reset with the lines on the open port, the capture starting with the `reset` marker and holding the ROM banner, with operation events and row; a build directory by its `flasher_args.json`; a pattern-based switch from 115200 to 921600 with bootloader and application text both readable; a second upload to the lease while the first is still arriving refused before it is read; a failed write marked in the session log; `operation_failed` with `reason` `reset_failed`, `retryable: false` and `details.written` when only the reset after the write fails; `flashTimeoutMs` against its documented figures; a raw capture; `capability_missing`; `board_busy_operation` to a flash, a reset and a power action during a flash, with tunnel input dropped; `flash_failed` with esptool's message and the lease still active; `flasher_args.json` naming `../../data/boardyard.db` or `/data/auth-secret`, and a part named `../escape.bin`, refused before esptool runs; an upload without an image or without `offset`; 413 for a `Content-Length` over the limit and for a chunked body before it is all sent; a bootloader reset with esptool's classic sequence and the cursor at the reset; a reset through the driver when it has no line sequence; `GET /log` with `since` returning only later lines, and `raw`. |
| `packages/server/test/api/boards.test.ts` | `boardViews` against the lease engine: every view parses as `BoardSchema`; a leased board's holder, queue length, unavailable reason, tags, capabilities, power, interfaces and flash wear; a generic-serial board's capabilities and empty health; an excluded board shown `disabled`; an `unreachable` board's message for native USB and for a UART bridge; a free board reserved for a starving ticket shown `reserved`. |
| `version.test.ts` | Version precedence including prereleases and numbers above 2^53; the Semantic Versioning 2.0.0 grammar; the client range, including a client of a later minor, its prereleases, and a client version that is not semantic; the version response with several `apis`; `isServerCompatible`; a range that is not semantic; a release candidate server; a `min` above the server version. |

Not covered: responses are typed against their schemas at compile time and parsed with them in the route tests, but not validated by the server at run time; the `1013` close is tested on `deliverEvent` with a stub socket, not with a real client that stops reading 1 MiB of events.

## See also

- [The decisions behind the contract](../decisions/api.md)
- The specification: [API](../spec.md#api) and [Client: CLI and MCP](../spec.md#client-cli-and-mcp)
- [The plan](../plan.md): plan R21, plan R22, plan KTD13, plan KTD17, plan KTD22

The tunnel handler lives in `packages/server/src/tunnel/ws-tunnel.ts`. On refused WebSocket upgrades the Node adapter sends an empty body. The HTTP status and `X-Boardyard-Error` header carry the failure, with `X-Boardyard-Reason` for an ended lease. See [tunnel internals](tunnel-technical.md).

## Simulated boards

The registry entries `defineSimBoard`, `listSimBoards` and `removeSimBoard` require owner scope. The POST body contains `chip`, `mac` and `image`. GET returns definitions in board ID order. DELETE takes the board ID in the path. See [simulated boards](sim-boards-technical.md).

A simulator definition requires an existing image file in `sim-images/`. Duplicate definitions and attempts to reuse a simulated MAC for a different chip return HTTP 409 (`board_unavailable`). Removing or restoring a definition publishes the board status transition. A tainted board keeps its status across removal and restoration.
