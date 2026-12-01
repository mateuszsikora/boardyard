# The `by` CLI: how it works

How `packages/cli` (`@kolektiv/boardyard`, the `by` bin) is built (plan U17, plan KTD11, plan KTD17, plan KTD18): what a command does from its arguments to its exit code, how it talks to the server, and how `by run` keeps its promise to release. What users see is in [the user document](cli-user.md). The MCP server (`by mcp`) and the tunnel commands (`attach`, `monitor`, `exec`) are not built yet.

## Data flow

`src/main.ts` exports `main(args, io)`, which resolves to the exit code; the bin part at the bottom of the file runs it when the file is the program Node runs (`import.meta.main`, or a comparison of real paths on Node 24.0 and 24.1). For one run:

1. `--help`, `-h`, `help`, no arguments, `--version` and an unknown command are answered without the network. A command's `--help` (before any `--`) prints its `help` and `GLOBAL_HELP`.
2. The command's `parse(args)` (`Command` in `src/context.ts`) checks the command line with `parseCommand` (`src/args.ts`, `node:util` `parseArgs`, strict, with `GLOBAL_OPTIONS`) and the shared schemas, and returns a `Prepared`: the global flags and a `run(ctx)` closure. A usage error is a `BoardyardError` `invalid_request`, so exit 2, before anything is sent.
3. `resolveSettings` (`src/config.ts`) finds the server and token.
4. `Client.checkVersion` (`src/client.ts`) calls `getVersion` and throws `client_outdated` (exit 7) unless `isServerCompatible(answer, CLIENT_VERSION)`. `CLIENT_VERSION` is the `version` of `packages/cli/package.json`.
5. `run(ctx)` does the work and returns 0; anything it throws becomes the exit code in `main`: an `Interrupted` its signal's code (130 for SIGINT, 143 for SIGTERM), a `BoardyardError` its `exitCode` (after `Output.error`), anything else 1 with its stack on stderr.

The bin part creates one `AbortController`; SIGINT and SIGTERM abort it with an `Interrupted` (`src/context.ts`). A second signal calls `process.exit` with the signal's code at once. Every request the client sends uses that signal unless it passes its own, so a signal aborts the request in flight and unwinds the command.

### Requests

`Client.request(id, schema, options)` takes a route ID of the operation registry (`OPERATIONS` in `@boardyard/shared`): the method and path come from there, `:name` parameters from `options.params`, and the path is resolved under the server's base URL, so a server behind a path prefix works. It sends `user-agent: by/<version>`, `authorization: Bearer <token>` when there is a token, and JSON or a `FormData` body. A 2xx answer is parsed with `schema`; one that is not JSON or does not match throws `internal_error` (`The answer of <path> does not match the expected schema: …`). A non-2xx answer with an error body throws `BoardyardError.fromBody(body, status)`, without one `internal_error` (`The server answered <path> with HTTP <status> and no boardyard error.`). A failed `fetch` throws `server_unreachable` (`The server at <origin> could not be reached: <cause>.`). An abort throws the client signal's reason as it is (an `Interrupted`), but a timeout of a signal the call passed itself (a release or cancel at the end of a command) becomes `server_unreachable` (`The server at <origin> did not answer <path> in time.`), so it is reported like any server failure.

A request is sent again only when the registry allows it: `resend: "safe"`, or `"with-idempotency-key"` with the `Idempotency-Key` header set; then after a network failure or a retryable answer of status 500 or above, at most twice, 250 ms and 1000 ms later (`RESEND_DELAYS_MS`). `resend: "never"` routes (flash, reset, power) are sent once.

### Events

`Client.subscribe` opens `WS /api/v1/events` with the `ws` package, which sends the bearer header on Node and Bun alike (plan KTD18). Frames go through `safeParseEvent`; unknown types and bad frames are skipped. A closed connection is reopened after 250 ms, 1 s, 2 s, then every 5 s (`EVENT_RECONNECT_DELAYS_MS`) until `close()`. `ready` settles when the first attempt opened or failed; it never rejects, because the caller polls anyway.

### Acquiring a lease

`acquire(ctx, wish)` in `src/lease.ts`:

1. `createLease` with the selector, `idleTimeout` and `label` the flags gave, and a fresh `randomUUID()` as `Idempotency-Key` (plan KTD11), so a resent request gets the same lease or ticket. When a signal aborts this request, `abandonRequest` sends it again with the same key on its own `AbortSignal.timeout(cleanupTimeoutMs)` and releases the lease or gives up the ticket it answers with (`Released lease <id>, granted to the interrupted request.`): the server may have created them before the answer was lost. When the first request never arrived, this creates a lease only to release it.
2. A `lease` answer is returned. A `ticket` answer with `--wait 0` is given up at once and throws `queue_timeout` (`Every matching board is busy (the request would be number <position> in the queue).`).
3. Otherwise `waitForGrant` waits up to `wish.waitSeconds`: `DEFAULT_WAIT_SECONDS` (600, the specification's 10 min) without `--wait` or for `--wait` alone, else the given duration. It subscribes to events, gives the stream up to 2 s to open, then loops: `heartbeatTicket`; a `granted` ticket's lease is fetched with `getLease`, which claims it, and returned; a ticket that left the queue throws its error (`ticket_expired`, the `ended.error` it carries, such as `no_matching_board`, or `ticket_cancelled`); a new `position` is noted on stderr. The pause before the next heartbeat is a third of the time to `heartbeatExpiresAt`, between 1 s and `HEARTBEAT_CAP_MS` (10 s), cut short by the deadline and by any event naming the ticket or a reconnect of the stream. The cap keeps heartbeats in time when the client's clock differs from the server's.
4. On the deadline it throws `queue_timeout` (`No board was granted within <duration>; the ticket was cancelled.`); on any throw while the ticket may still be queued (the deadline, a signal, a failed request) it calls `giveUp` first.

`giveUp` cancels the ticket and, when the answer is a `granted` ticket with a `leaseId`, releases that lease: the server answers a cancel of a granted ticket with the ticket unchanged, so a grant that raced the cancel is never left behind. Both calls use their own `AbortSignal.timeout(ctx.cleanupTimeoutMs)` (`CLEANUP_TIMEOUT_MS`, 10 s), so they run after Ctrl+C too, and never throw; failures are noted on stderr. `releaseLease` treats the registry's done answer (`lease_ended` with reason `released`, `isDoneAnswer`) as success.

### `by run`

`run` in `src/commands/run.ts` calls `prepareImages` before it leases anything: it loads the image and, with `--cold`, builds `coldFirstImage` and `coldImage`, refusing an image without a partition table (exit 2) and an upload above `MAX_FLASH_IMAGE_BYTES` of `@boardyard/shared` (16 MiB) with `payload_too_large` (exit 2). It also creates the `--out` directory. Then it `acquire`s, then `runRounds`, and then always calls `releaseLease`, whatever `runRounds` threw, an `Interrupted` included, before it prints the result and rethrows. With `--cold`, `runRounds` first reads the leased board with `getBoard` and refuses a partition table whose data partitions end past its `flashSize` (`checkFlashSize`; the lease itself does not carry the flash size). `asReported` turns any failure that is neither an `Interrupted` nor a `BoardyardError` into `internal_error` (`by run failed unexpectedly: …`), so the result with its `error` always reaches stdout; a capture that cannot be written to `--out` is `internal_error` too (`The capture of round <n> cannot be written to <file>: …`). `--repeat` takes 1 to `MAX_REPEAT` (100). Round 1 is `flashImage` with the capture; rounds 2 to N are `resetBoard` with the capture, or with `--cold` `flashImage` of `coldImage`. Each round is printed (or written to `--out`) as soon as it completes, through `Output.stream`.

### Images and `--cold`

`src/image.ts` reads an image into a `LocalImage`: a `bin` with its offset (`--offset` through `parseFlashOffset`, else `defaultOffset`: `0x10000` when byte 0 is `0xE9` and the `esp_app_desc_t` magic `0xABCD5432` is at byte 32, `0x0` when byte `0x0` or byte `0x1000` is `0xE9` and a partition table entry (`0x50AA`) is at `0x8000`, so a bootloader alone needs `--offset`), or a `build` with the files `flash_files` names (paths with `\` and leading `./` normalised), the build's chip, and its partition table entry (`partition-table` in `flasher_args.json`, else a `flash_files` entry named `partition-table.bin`). `imageForm` builds the multipart body: the `.bin` in the `image` part with an `offset` field, or each file in a `files` part named by its path in the build directory.

`partitionTableOf` reads the table from the build's file, or from a `.bin` that covers `0x8000` (`DEFAULT_PARTITION_TABLE_OFFSET`). `parsePartitionTable` reads 32-byte entries with magic `0x50AA` up to the MD5 entry (`0xEBEB`), an erased entry, or `0xC00` bytes. `coldPartitions` keeps data partitions (type `0x01`) of the subtypes in `COLD_SUBTYPES`: `phy` `0x01`, `nvs` `0x02`, `fat` `0x81`, `spiffs` `0x82`, `littlefs` `0x83`.

`coldImage` is a synthetic build directory: one file per such partition, `by-cold/<label>-<offset>.bin`, filled with `0xFF` except for the bytes the agent's image writes inside the partition, and a `flasher_args.json` listing them that keeps every other key of the build's own (`write_flash_args`, the `encrypted` flags, the chip), so the server's flash encryption check sees the build as it is. It is one upload, so the board is reset once, into the next round's capture; several uploads would boot the firmware in between, and it could write NVS again. `coldFirstImage`, for round 1, is the same partition files plus the image's parts cut around them (`by-cold/<name>-<offset>.bin` for a cut piece; partitions are sector-aligned, so no two pieces share an erase sector), so round 1 starts from the same state as every later round, also on a board whose last cleanup was reset-only. Every round uploads and writes each cold partition in full. Why this is done through the flash route: [the decision](../decisions/cli.md#--cold-erases-data-partitions-by-flashing-erased-images).

## Interfaces

| Module | Exports |
|---|---|
| `src/main.ts` | `main(args, io: MainIo)`, `CLIENT_VERSION`, `HEARTBEAT_CAP_MS`, `COMMANDS`. `MainIo` is `stdout`, `stderr`, `env`, `cwd`, `home`, `platform`, `signal`, and for tests `fetch`, `heartbeatCapMs` and `cleanupTimeoutMs`. |
| `src/config.ts` | `resolveSettings`, `readConfigFile`, `serverUrl`, `DEFAULT_SERVER` (`boardyard.local`), `CONFIG_PATH` (`.config/boardyard/config.toml`). |
| `src/client.ts` | `Client` (`url`, `checkVersion`, `call`, `request`, `subscribe`), `RESEND_DELAYS_MS`, `EVENT_RECONNECT_DELAYS_MS`. |
| `src/output.ts` | `Output` (`result`, `stream`, `note`, `error`), `describeError`, `describeNoMatch`, `captureText`, `table`. |
| `src/args.ts` | `parseCommand`, `parseDuration`, `leaseWish`, `captureRequest`, `captureFields`, the option sets and help texts. |
| `src/lease.ts` | `acquire`, `giveUp`, `releaseLease`, `describeLease`. |
| `src/image.ts` | `loadImage`, `imageForm`, `defaultOffset`, `parsePartitionTable`, `partitionTableOf`, `coldPartitions`, `coldImage`, `coldFirstImage`, `imageBytes`. |
| `src/context.ts` | `Context` (with `heartbeatCapMs` and `cleanupTimeoutMs`), `Command`, `Prepared`, `Interrupted`, `CLEANUP_TIMEOUT_MS`. |
| `src/commands/*.ts` | one `Command` each: `boards`, `acquire`, `flash` (with `flashImage`), `reset` (with `resetBoard`), `power`, `release`, `run` (with `RunResultSchema`, the zod schema of `by run --json`). |

`Output` writes the result to stdout (with `--json` as one indented JSON object) and everything else to stderr. With `--json`, an error is also written to stdout as its error body, unless a result was already printed there: `by run` prints its result, error included, before it rethrows.

`parseCommand` lets `--wait` take the next argument only when it is a duration (`parseDuration`: a number with `ms`, `s`, `m` or `h`, seconds without), and otherwise rewrites it to `--wait=`, which `leaseWish` reads as no limit. Selectors are checked with `SelectorSchema` and capture options with `captureShape("json")` and `refineCaptureOptions`, the rules the server applies; their messages name the flags (`--app-baud: …`). `--board` together with an attribute flag is refused with `--board selects one board by its ID and cannot be combined with --chip, --family, --tag or --interface.`

## Configuration

| Name | Default | Read by |
|---|---|---|
| `--server`, `BOARDYARD_SERVER`, `server` in the file | `boardyard.local` | `resolveSettings`; `serverUrl` adds `http://` when no scheme is given and accepts only `http` and `https` |
| `--token`, `BOARDYARD_TOKEN`, `token` in the file | none | `resolveSettings`; an empty value counts as unset |
| `~/.config/boardyard/config.toml` | absent | `readConfigFile`, with `smol-toml` 1.9.1; read only when a flag or variable left the server or the token missing; keys other than `server` and `token` are ignored |

`readConfigFile` refuses the file on any platform but `win32` when its mode has a bit outside `0600` (`0644` and `0700` are refused, `0400` is read).

## Failure modes

| Message | Exit | Cause |
|---|---|---|
| `<path> has mode <mode>, so other users may read the token in it; by reads it only with mode 0600 or narrower.` (hint `Run: chmod 600 <path>`) | 1 | `config_invalid`: the config file is readable or writable by others |
| `<path> is not valid TOML: …`, `<key> in <path> must be a string, e.g. <key> = "…".` | 1 | `config_invalid` |
| `Not a server address in <source>: <address>. Give a host, host:port, or an http:// URL.` | 2 | a malformed `--server`, `BOARDYARD_SERVER` or `server` |
| `This by is <client>; the server <server> supports clients from <min> up to, not including, <below>, and the APIs <apis> (by uses /api/v1).` | 7 | `client_outdated` |
| `The server at <origin> could not be reached: <cause>.` | 1 | `server_unreachable` |
| `Unknown command: <name>.` | 2 | |
| `<name> is neither an application image nor a merged image with a partition table, so by cannot tell its offset; pass --offset, e.g. --offset 0x10000 (0x1000 for an ESP32 bootloader).` | 2 | a `.bin` without `--offset` that `defaultOffset` cannot place |
| `--offset applies to a single .bin; flasher_args.json gives the offsets.` | 2 | |
| `<dir> is a directory without flasher_args.json; give an ESP-IDF build directory or a .bin file.`, `<path> names <file> at <offset>, which is not in <dir>.` | 2 | |
| `--cold needs the image's partition table: pass the ESP-IDF build directory, or a merged image that contains the table at 0x8000.` | 2 | `run --cold` with an image without a partition table |
| `--repeat needs --capture: each round is a capture.`, `--repeat takes 1 to 100, not <n>.` | 2 | |
| `--cold would upload <n> bytes in one flash, the data partitions (<list>) each in full, more than the 16777216 bytes the server accepts.` | 2 | `payload_too_large` before leasing |
| `<path> cannot be read: …` | 2 (a `.bin`), 1 (the config file, `config_invalid`) | the file exists but cannot be read |
| `The server at <origin> did not answer <path> in time.` | 1 | `server_unreachable`: a release or cancel after the command's end took longer than 10 s |
| `Lease <id> was released long ago; it is not among your newest 1000 leases.` | 5 | `by release` of a lease released earlier that `GET /leases` no longer lists; `lease_ended` with `details.endReason` `released` and no `reason`, so it is not the registry's done answer, which a client reads as success |
| `--out <dir> cannot be used as a directory: …` | 2 | `run --out` names a file, or a directory that cannot be created; before leasing |
| `The partition table's data partitions end at <end>, past the end of <board>'s <n> MB flash, so --cold cannot erase them.` | 2 | `run --cold` on a board whose flash (`flashSize` of `GET /boards/:id`) is smaller than the table; after leasing, before the first flash, and the lease is released |
| `Every matching board is busy (the request would be number <n> in the queue).` | 4 | `acquire` or `run` with `--wait 0` got a ticket |
| `No board was granted within <duration>; the ticket was cancelled.` | 4 | the wait (10 min, or `--wait DURATION`) ran out |
| `Could not cancel ticket <id>: …`, `Could not release lease <id>: …` | none of their own | notes when giving up or releasing fails; the command's own error decides the exit |
| `interrupted by SIGINT` | 130 (143 for SIGTERM) | a signal; `acquire` gave its ticket back and `run` released its lease first |
| `unexpected failure: <stack>` | 1 | a bug |

Every server error exits with its row of `ERRORS` ([the table](api-technical.md#failure-modes)).

## Tests

The tests run `main()` in-process against a real server (`startTestServer` of `packages/server/test/helpers.ts`, imported through the `@boardyard/server` development dependency) with the fake driver, a fake USB tree with two ESP32s and an ESP32-C6, and fake serial ports whose boards print a ROM banner on every reset and `first boot` or `warm boot` depending on whether a flash blanked their NVS (`test/helpers.ts`). The server runs on a `FakeClock` that a ticker advances 200 ms every 10 ms; `vitest.config.ts` runs the project after the other packages' (`sequence.groupOrder: 1`), so this load does not disturb the server's timing tests; `by`'s requests go through an injected `fetch` that records them and can answer in the server's place.

| File | Covers |
|---|---|
| `test/config.test.ts` | lookup order of server and token, the default server, mode 0644 refused with the chmod hint (also through `by`, which then sends nothing), 0400 read and 0700 refused, no check on Windows, the file not read when flags and environment give both, bad TOML and non-string values, `serverUrl` forms |
| `test/commands/acquire.test.ts` | `acquire --chip esp32c6 --json` prints a lease; the lease ID alone without `--json`; AE3: `--chip esp32h2` exits 3 with the chips that exist and the closest boards; a malformed selector exits 2 without a request; busy with `--wait 0` exits 4; `--wait --json` notes the position on stderr and prints one object; `--wait 1s` exits 4 and leaves the ticket cancelled and no lease; a lease granted during the cancel is released; an unsatisfiable ticket exits 3; an unreachable server exits 1; every command exits 7 after only the version request against a server outside its range or without API v1; SIGTERM while waiting exits 143 and leaves the ticket cancelled; Ctrl+C before the lease request's answer resends it with the same key and releases the lease it created |
| `test/commands/run.test.ts` | `run` prints the capture and releases once; `--repeat 3` flashes once and returns three rounds that each start with a reset marker, only the first a first boot; round separators and `--out` files; a failure in round 2 still releases and reports round 1; `--repeat 2 --cold` with a build directory erases nvs, phy_init and storage so round 2 is a first boot again, and without `--cold` it is a warm boot; `--cold` without a partition table exits 2 before leasing; `--repeat` without `--capture`; an abort during the flash releases before `main` returns; a real SIGINT to a spawned `node src/main.ts run …` releases the lease and exits 130; `--cold` with a merged `.bin` cuts the image around the partitions and boots first every round; `--cold` above the upload limit exits 2 before leasing; `--format raw --out` writes `round-1.bin`; a release that does not answer within `cleanupTimeoutMs` still prints the result with `server_unreachable`; `--repeat 101` exits 2; `--cold` with partitions past the board's 4 MB flash exits 2 without flashing and releases; an `--out` that is a file exits 2 before leasing |
| `test/commands/lease-commands.test.ts` | the `boards` table and list; unknown flag and command; `flash`, `reset` (capture text, bootloader), `power cycle` (emulated), `release` and a second release, and exit 5 when that lease is no longer listed; exit 5 on an ended lease, 1 on another token's, 2 on a bad capture; `--help` sends nothing |
| `test/image.test.ts` | `defaultOffset` (a bootloader alone gets none), `loadImage` of a `.bin` and of a build directory, partition table parsing, the table in a merged image, and the contents of `coldImage` |

Not covered: the `ws` reconnect path (the tests never drop the event stream), resends after a network failure, a real SIGTERM to a spawned process (SIGTERM is covered in-process), and Bun.

## See also

- [The CLI user document](cli-user.md)
- [The API technical document](api-technical.md): the shared schemas, error table and operation registry `by` is built on
- [CLI decisions](../decisions/cli.md)
