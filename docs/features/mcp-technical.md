# The MCP server (`by mcp`): how it works

How `packages/cli/src/mcp/` and `packages/cli/src/commands/mcp.ts` implement the MCP server of plan U33 (plan R24, R22, KTD19, KTD22): the tools, their schemas, the lifetime rules for tickets, leases and tunnels, and how errors reach the agent. It runs in the `by` process and is built on the CLI's client, lease helpers, image loader and tunnel module ([the CLI technical document](cli-technical.md)). What agents see is in [the user document](mcp-user.md).

## Data flow

1. `by mcp` is a `Command` like the others (`mcpCommand` in `src/commands/mcp.ts`), so `main()` parses its global flags, resolves the server and token with `resolveSettings`, and calls `Client.checkVersion` before anything is served; a failure there exits as for every command (1 for `server_unreachable`, 7 for `client_outdated`) with nothing on stdout.
2. Its `run`, `serveStdio(ctx)`, builds the server with `createMcpServer(ctx, { version })` (`src/mcp/server.ts`), connects it to `StdioServerTransport` of `@modelcontextprotocol/server/stdio` (the v2 SDK, plan KTD18) on `process.stdin` and `process.stdout`, and notes `by mcp: serving the boardyard farm at <origin> on stdio.` on stderr. `Output` writes only notes, to stderr, so stdout carries nothing but MCP messages.
3. It waits for the end of stdin (`end` or `close`), the transport's close, or the context's signal (SIGINT, SIGTERM). Then `BoardyardMcp.close()` runs and `process.stdin` is destroyed; the command returns 0, or rethrows the signal's `Interrupted`, which `main()` turns into 130 or 143.
4. `createMcpServer` uses the low-level `Server` of `@modelcontextprotocol/server` (not `McpServer`), with the `tools` capability and `INSTRUCTIONS` as the server's instructions, and handles `tools/list` and `tools/call` itself (`setRequestHandler("tools/list", …)`, `setRequestHandler("tools/call", …)`):
   - `tools/list` gives every tool of `TOOLS` with its description, annotations, and `jsonSchemaOf(input, "input")` and `jsonSchemaOf(output, "output")`: `z.toJSONSchema` (draft 2020-12, `unrepresentable: "any"`), with a root that zod writes as `$ref` to its own definition (a schema with a `meta` id such as `LeaseSchema`) inlined, so every root is `type: "object"` with `properties`, and `format: "base64"` rewritten as `contentEncoding: "base64"`.
   - `tools/call` calls `session.begin()` first, so every call counts as the agent's activity, also one with bad arguments; then it parses the arguments with the tool's zod input schema (defaults applied) and runs the tool inside `answerSeen.run(seen, …)` (`src/client.ts`, an `AsyncLocalStorage` that `Client.request` marks when an HTTP answer arrives) with an `AbortSignal.any` of the request's `ctx.mcpReq.signal`, the context's signal and the server's own closing signal, and answers `{content: [{type: "text", text: JSON.stringify(value)}], structuredContent: value}`. Any throw becomes `errorResult(error)`. When the arguments carried a string `leaseId` and the tool's `claims` is true (all but `close_tunnel`), `session.claimed(leaseId)` follows a success, and a failure only when the server answered some request of the call: the server claims a granted lease on the first call that names it, also one it then refuses, while a call stopped before sending anything (a missing image, a bad pattern) claimed nothing. `session.end()` closes every call.

The tools call the routes of the operation registry through `ctx.client`, as the CLI's commands do, and reuse their helpers: `releasedLease` and `giveUp` and `endedTicket` (`src/lease.ts`), `leaseBoard` (`src/commands/attach.ts`), `flashImage` (`src/commands/flash.ts`), `resetBoard` (`src/commands/reset.ts`), `loadImage` (`src/image.ts`), `openTunnel` (`src/tunnel/local-listener.ts`) and `escapeIac` (`src/tunnel/rfc2217.ts`).

### The session and KTD19

`McpSession` (`src/mcp/session.ts`) is the state of one process:

- Activity: `begin()` and `end()` count the calls running and record the time of the last start or end with `now` (`Date.now`, or the server's fake clock in tests). `activeWithin(seconds)` is true while a call runs or when the last one ended less than `seconds` ago.
- Own tickets: `acquire` calls `track(ticket)` for a ticket it got. A heartbeat round runs over them: for each ticket whose request's `idleTimeout` has not passed since the agent's last call (`activeWithin(ticket.idleTimeout)`), `heartbeatTicket`; a ticket of another process is never heartbeated. A `granted` answer records its `leaseId` and the heartbeats go on, since until the lease is claimed they count as activity on it (plan KTD11). A ticket that left the queue (another state, or `ticket_expired`, `ticket_cancelled`, `not_found`, `no_matching_board`) is dropped; other failures are tried again in the next round. A ticket skipped because the agent went quiet stays in the session, and the first heartbeat after the agent comes back drops it when the server has expired it meanwhile (`ticket_expired`); no deadline is compared with this machine's clock. The next round comes after a third of the shortest time a heartbeated ticket has left until `heartbeatExpiresAt`, between 1 s and `ctx.heartbeatCapMs` (`HEARTBEAT_CAP_MS`, 10 s); skipped tickets do not shorten it. Heartbeat rounds and `tunnelFor`'s `open` run outside `answerSeen` (`answerSeen.exit`), so their requests never count as an answer to the tool call that started them.
- Claims: `claimed(leaseId)` drops the tickets granted that lease. `tools/call` calls it after a call that named the lease to the server (above), and `waitForLease` drops its ticket once it has fetched the lease with `getLease`. From then on only the agent's calls keep the lease; nothing in the session renews it.
- Tunnels: one `OpenTunnel` per `leaseId/boardId` (`tunnelFor`, `addTunnel`, `tunnel`, `tunnelsOf`, `closeTunnel`). `tunnelFor` returns the open tunnel, or the promise of one another call is opening, so two `open_tunnel` calls at once for one board open one listener; a tunnel that finishes opening after `close()` is closed at once. When a tunnel's `ended` settles (the lease ended), it is dropped and closed with the note `Tunnel <url> to <board> closed: <message>`.
- `close()`: stops the heartbeat rounds, cancels every own ticket not yet granted (`cancelTicket` with `AbortSignal.timeout(ctx.cleanupTimeoutMs)`; failures other than a ticket already gone are noted as `Could not cancel ticket <id>: …`), and closes every tunnel. A granted lease and every claimed lease are left to their `idleTimeout`. `kill()` stops the timers and tunnels without telling the server, for tests that stand for a killed process.

`BoardyardMcp.close()` first aborts the closing signal, so a call still running stops (an `acquire` that is waiting gives its ticket back with `giveUp`, which also releases a lease granted meanwhile), then `session.close()`, then the SDK server's `close()`.

### The tools

`Tool` (`src/mcp/tools/tool.ts`) is `name`, `description`, `input` and `output` (zod object schemas), `annotations` (`READ_ONLY` or `CHANGES`, with `destructiveHint` on `flash`, `release` and `power`; `get_lease` is not read-only, since it claims a granted lease and moves its idle deadline), `claims` (above) and `run(args, {session, signal})`; `defineTool` types `run` by the schemas. The schemas are built from those of `@boardyard/shared`, so a field means the same in the API, the CLI and the tools.

| Tool (file) | Route(s) | Input from | Output |
|---|---|---|---|
| `list_boards` (`farm.ts`) | `listBoards` | none | `BoardListSchema` |
| `get_board` (`farm.ts`) | `getBoard` | `BoardIdSchema` | `BoardDetailSchema` |
| `get_events` (`farm.ts`) | `listEvents`, parsed with `parseEventList` (unknown types left out) | `EventIdSchema`; `limit` 1 to 1000, 100 | `EventListSchema` |
| `acquire` (`leases.ts`) | `createLease` with a fresh `Idempotency-Key`, then `getTicket` and `getLease` | `selector`, `items`, `idleTimeout`, `label` of `LeaseRequestSchema.shape`; `wait` 0 to `MAX_WAIT_SECONDS` (300), `DEFAULT_WAIT_SECONDS` (30) | `AcquireResultSchema`: `lease` (`LeaseSchema`) or `ticket` (`TicketSchema`), the other null |
| `wait_ticket` (`leases.ts`) | `getTicket`, `getLease` | `TicketIdSchema`, `wait` | `AcquireResultSchema` |
| `get_lease` (`leases.ts`) | `getLease` | `LeaseIdSchema` | `LeaseSchema` |
| `list_my_leases` (`leases.ts`) | `listLeases` with `owner=me` | `active` (true), `limit` 1 to `MAX_LEASE_LIST`, `DEFAULT_LEASE_LIST` | `LeaseListSchema` |
| `renew` (`leases.ts`) | `renewLease` with `{}` | `LeaseIdSchema` | `LeaseSchema` |
| `release` (`leases.ts`) | `releaseLease`, then `listLeases` after a done answer (`releasedLease`) | `LeaseIdSchema` | `LeaseSchema` |
| `flash` (`boards.ts`) | `flashBoard` (multipart, `flashImage`) | `image` (a path, resolved against `ctx.cwd`, optional), `offset` (a string, parsed by `loadImage`), `parts` (`[{offset, file}]`, offsets through `parseFlashOffset`, `file` as given, without the `~/` expansion of `parsePartSpec`; with `image`, read by `loadImageWithParts`, which refuses a call with neither), `BoardParamSchema`, `captureShape("json")` with `refineCaptureOptions` | `FlashResultSchema` |
| `reset` (`boards.ts`) | `resetBoard` | `ResetRequestSchema.shape` with `refineCaptureOptions` | `ResetResultSchema` |
| `power` (`boards.ts`) | `powerBoard` | `PowerRequestSchema.shape` | `PowerResultSchema` |
| `read_serial` (`serial.ts`) | `readLog`, repeated | `BoardParamSchema`, `LogQuerySchema.shape.since`, `LogFormatSchema` (`lines`), `maxBytes` 1 to `MAX_READ_BYTES` (1048576), `DEFAULT_READ_BYTES` (8192), `untilPattern`, `timeout` up to `MAX_PATTERN_TIMEOUT` (300), `DEFAULT_PATTERN_TIMEOUT` (10) | `ReadSerialResultSchema`: `log` (`LogReadSchema`) and `matched` |
| `write_serial` (`serial.ts`) | `getLease` (`leaseBoard`), then `WS openTunnel` | `BoardParamSchema`, `data`, `encoding` (`utf8`) | `WriteSerialResultSchema`: `boardId`, `bytes`, `logCursor` |
| `open_tunnel` (`tunnels.ts`) | `getLease` (`leaseBoard`), then `openTunnel` | `BoardParamSchema`, `port` 1 to 65535 | `TunnelResultSchema`: `url`, `port`, `leaseId`, `boardId` |
| `close_tunnel` (`tunnels.ts`) | none | `BoardParamSchema` | `CloseTunnelResultSchema`: `closed`, the tunnels closed |

Every input object is strict, so an unknown argument is refused. `acquire`'s description carries the build-first advice KTD19 asks for: build before acquiring, choose an `idleTimeout` up to 30 minutes that fits the build loop, and call `renew` before a long build, because the server never renews in the background; it names what counts as activity, a call that names the lease or bytes through its tunnel while a tool is connected. `INSTRUCTIONS` says the same and adds that a lease also ends after `maxDuration`. `acquire`'s description also tells the agent to record each item's `board.hardware` with the board ID in its results, and `flash`'s description says that `written` carries each region's SHA-256.

`acquire` and `wait_ticket` share `waitForLease(session, ticket, waitSeconds, signal)`: while `waitSeconds` is above 0 it subscribes to `WS /events` and wakes on any event naming the ticket; it looks at the ticket with `getTicket` (not a heartbeat) at least every second (`POLL_MS`, or `ctx.heartbeatCapMs` when shorter); a `granted` ticket's lease is fetched with `getLease`, which claims it, and returned; a ticket in a state other than `waiting`, `starving` or `allocating` throws `endedTicket`'s error; on the deadline the ticket is returned as it is. `acquire` does not pass the call's signal to `createLease`, so a lease request always gets its answer: a lease is then released and a ticket given up (`giveUp`) when the call was cancelled meanwhile. When `createLease` fails without a refusal (`isRefusal`: a non-retryable answer below 500), for example its answer was lost after the client's resends, `abandonRequest` (`src/lease.ts`) sends it once more with the same `Idempotency-Key` and releases the lease or gives up the ticket it answers with (`Released lease <id>, granted to the interrupted request.` on stderr), then the call fails with the first error.

`read_serial` reads from `since` with `limit` set to the bytes still allowed. A `lines` read counts each line as its UTF-8 bytes plus one for the line ending (markers count nothing), while the server counts the bytes it read, so the total can pass `maxBytes` by one byte per line with `\r\n` endings, and by two per byte that was not UTF-8 (it becomes U+FFFD, three bytes); a `raw` read counts its bytes. `untilPattern` needs `since`, or the read would start at the beginning of the log, where older output could match. Without `untilPattern` one read is returned. With it, the pattern is compiled with `new RegExp` and tested against each `rx` line of a `lines` read (the server holds back a line until its line ending arrives, so a prompt without one, such as `esp32> `, matches only in `raw`), or against the UTF-8 text of all raw bytes read so far; the call reads again every 250 ms from the last cursor, accumulating entries or bytes, until a match, a `truncated` read, the byte budget, or the timeout, and returns everything read with the last read's `cursor` and `truncated`.

`write_serial` opens the tunnel WebSocket with `Client.webSocket("openTunnel", …)` (with `?board=`), sends the bytes once open as one RFC2217 data message (`escapeIac` doubles `0xFF`), closes with 1000, and waits for the server's close, all within 10 s (`WRITE_TIMEOUT_MS`). It sends no Telnet negotiation or COM-PORT-OPTION command, so the server changes no baud rate or line. `logCursor` is the board's `logCursor` from the `getLease` before the write. While a flash, reset or power action of the lease runs, the server drops tunnel input (`acceptsTunnelInput`), and `write_serial` still answers with the bytes it sent; only parallel calls of one agent can meet this.

`open_tunnel` checks the lease and board with `leaseBoard` (its messages name the argument `board`), returns the session's tunnel for that board when there is one (refusing a `port` other than its own), and otherwise calls `openTunnel` with `ctx.out.note` for notices and `ctx.tunnel` for test timings; its local listener and pipe behave as for `by attach` ([tunnels](cli-technical.md#tunnels)). `release` closes the lease's tunnels after the release succeeded, so a failed release leaves them open.

## Schema

The answer of every tool is its output schema's object as `structuredContent`, and the same object as JSON in one text content item. An error answer is `{isError: true, content: [{type: "text", text}]}` where `text` is `JSON.stringify(error.toBody())`: `{"error": {"code", "message", "reason"?, "retryable", "hint", "details"?}}`, the API's error body (`ErrorBodySchema`). A server error keeps the code, reason, details, `retryable` and `hint` the server sent (`BoardyardError.fromBody`); an error that is not a `BoardyardError` becomes `internal_error` with `by mcp failed: <message>`.

## Interfaces

| Module | Exports |
|---|---|
| `src/mcp/server.ts` | `createMcpServer(ctx, { version, now? })`, returning a `BoardyardMcp` (`server`, `session`, `connect(transport)`, `close()`); `TOOLS`; `INSTRUCTIONS`; `jsonSchemaOf`; `errorResult`. |
| `src/mcp/session.ts` | `McpSession` (`begin`, `end`, `activeWithin`, `track`, `owns`, `forget`, `claimed`, `ticketIds`, `tunnel`, `tunnelFor`, `tunnelsOf`, `addTunnel`, `closeTunnel`, `close`, `kill`), `OpenTunnel`, `SessionOptions`. |
| `src/mcp/tools/tool.ts` | `Tool` (with `claims`), `ToolCall`, `defineTool` (`claims` true unless given), `READ_ONLY`, `CHANGES`. |
| `src/mcp/tools/farm.ts` | `farmTools`. |
| `src/mcp/tools/leases.ts` | `leaseTools`, `waitForLease`, `AcquireResultSchema`, `MAX_WAIT_SECONDS`, `DEFAULT_WAIT_SECONDS`. |
| `src/mcp/tools/boards.ts` | `boardTools`. |
| `src/mcp/tools/serial.ts` | `serialTools`, `ReadSerialResultSchema`, `WriteSerialResultSchema`, `MAX_READ_BYTES`, `DEFAULT_READ_BYTES`, `DEFAULT_PATTERN_TIMEOUT`, `MAX_PATTERN_TIMEOUT`, `MAX_WRITE_BYTES`. |
| `src/mcp/tools/tunnels.ts` | `tunnelTools`, `TunnelResultSchema`, `CloseTunnelResultSchema`. |
| `src/commands/mcp.ts` | `mcpCommand`; it refuses `--json`, and `main()` never gives `by mcp` a JSON `Output`, so not even a usage error goes to stdout. |

## Configuration

`by mcp` reads exactly what every `by` command reads ([configuration](cli-technical.md#configuration)): `--server`, `BOARDYARD_SERVER` or `server`, and `--token`, `BOARDYARD_TOKEN` or `token`. It has no options of its own; the limits above are constants. A relative `image` of `flash` is resolved against the process's working directory, which is the MCP host's choice.

## Failure modes

| Message | Code | Cause |
|---|---|---|
| `Invalid arguments for <tool>: <field>: <issue>; ….` | `invalid_request` | the arguments do not match the tool's input schema; `details.issues` lists `path` and `message` of each issue |
| `Unknown tool <name>; the tools are <list>.` | `invalid_request` | a `tools/call` of a name not in `TOOLS` |
| `untilPattern needs since: without it the read starts at the beginning of the log, where older output could match.` (hint `Pass the logCursor of the operation you wait after (flash, reset, write_serial, get_lease) as since.`) | `invalid_request` | `details.field` is `since` |
| `untilPattern is not a regular expression: <cause>.` | `invalid_request` | |
| `timeout needs untilPattern: without a pattern, read_serial returns what the log holds now.` | `invalid_request` | |
| `data holds <n> bytes; write_serial sends 1 to 65536.` | `invalid_request` | |
| `The tunnel to lease <id> did not open within 10 s.`, `… did not close within 10 s.`, `The tunnel could not open: <cause>.` | `server_unreachable` | `write_serial`'s WebSocket |
| `The server refused the tunnel with HTTP <status> and no boardyard error.` | `internal_error` | `write_serial`'s upgrade refused without `X-Boardyard-Error` |
| `Tunnels to several boards of lease <id> are open (<boards>); name one with board.` | `board_required` | `close_tunnel` without `board` |
| `A tunnel to <board> is open at <url> already, not on port <port>; close_tunnel it first to move it.` | `invalid_request` | `open_tunnel` with another `port` for a board whose tunnel is open |
| `Lease <id> holds several boards (<boards>); name one with board.`, `Board <id> is not part of lease <lease>, which holds <boards>.` | `board_required`, `board_not_in_lease` | `leaseBoard` in `write_serial` and `open_tunnel` |
| `Lease <id> was released long ago; it is not among your newest 1000 leases.` | `lease_ended` | `release` of a lease released earlier that the lease list no longer has |
| `by has no token for the farm at <origin>, and the farm answers only with one.` (hint `NO_TOKEN_HINT` of `src/client.ts`) | `unauthorized` | any tool that needs the farm when `by mcp` has no token; nothing is sent |
| `by mcp is shutting down.` | `internal_error` | a call still running when the server closed |
| `by mcp failed: <message>` | `internal_error` | anything thrown that is not a `BoardyardError` |
| `Could not cancel ticket <id>: …` | none | a note on stderr when closing |
| `by: <message>` and exit 1 or 7 | | the startup checks of `main()` |
| `by: by mcp takes no --json: stdout carries the MCP protocol only.` and exit 2 | `invalid_request` | `by mcp --json`, before anything is sent |

Every other error is the server's, passed on unchanged; `tunnel_in_use` from `write_serial` while a tool is connected to the board's tunnel, and `lease_ended` with the end reason (for example `revoked_by_user`, `retryable: false`) after the lease ended. The codes are in [the API technical document](api-technical.md#failure-modes).

## Tests

`packages/cli/test/mcp/tools.test.ts` runs `createMcpServer` against the CLI tests' farm (`startFarm` in `test/helpers.ts`: the real server with the fake driver, on a fake clock a ticker advances 200 ms every 10 ms) and talks to it with `Client` of `@modelcontextprotocol/client` over `InMemoryTransport`; the session measures activity with the farm's clock, and the client checks every `structuredContent` against the listed output schema.

| File | Covers |
|---|---|
| `test/mcp/tools.test.ts` | without a token, `list_boards` failing with `unauthorized` and the no-token message; the 16 tools in order with object input and output schemas and the KTD19 advice in `acquire`'s description; `invalid_request` for bad arguments, an unknown tool and a bad pattern; acquire, flash with a capture, flash with `parts` alone and refused with neither `image` nor `parts`, `read_serial` from the flash's cursor until the boot line, reset, `read_serial` from the reset's cursor (one banner only), release twice; a `maxBytes` read that is truncated and its continuation from the cursor, and a raw read of exactly `maxBytes`; `write_serial` reaching the fake port, its `tx` line in the log after the returned cursor, and no baud change or line set to a reset level; one tunnel per board, the same URL again, closed by release; `lease_ended` with `revoked_by_user` and `retryable: false` after `engine.endLease`; a second server finding the lease with `list_my_leases` and reading its log from the lease's `createdAt` time; a granted, unclaimed lease ending `expired_idle` when the agent makes no call for its `idleTimeout` while the server runs; with the clock stepped by hand, a ticket kept for 120 s (twice `ticketTtl`) while the agent is busy within a 600 s `idleTimeout`, granted, kept another 120 s unclaimed, claimed by `wait_ticket`, then ending `expired_idle` once the agent stops; after `session.kill()`, a lease of 10 s `idleTimeout` ending `expired_idle` while its board prints, and a ticket expiring within the 60 s `ticketTtl` although its `idleTimeout` is 30 min; `close()` cancelling a waiting ticket and closing the tunnels while the lease stays; `close()` stopping an `acquire` that waits and cancelling its ticket; `acquire` waiting for a grant and returning the claimed lease; a granted ticket still heartbeated after a `flash` with a missing image (nothing sent) and a `close_tunnel`, and no longer after a `power` the server refused; `untilPattern` without `since` refused, and a prompt without a line ending not matched in `lines` but matched in `raw`; two `open_tunnel` calls at once getting one tunnel, and another `port` refused; a `createLease` whose answer is lost on every try leaving no lease behind (`abandonRequest`); `by mcp --json` exiting 2 with nothing on stdout; an `acquire` the MCP client cancels (`notifications/cancelled`) cancelling its ticket |
| `test/mcp/stdio.test.ts` | `node src/main.ts mcp` as a child process through `test/mcp/stdio-agent.ts` (`StdioClientTransport` of `@modelcontextprotocol/client/stdio`): 16 tools, the instructions, a lease, a ticket and a tunnel, then closing stdin exits within 2 s (before the SDK would send SIGTERM) with the ticket cancelled, the lease active and the tunnel port closed; an unreachable server exits 1 with nothing on stdout |
| `test/e2e/parity.test.ts` | without esp32sim: every agent operation of the registry exposed by a tool or excluded with a reason (`SURFACES`), and every error code of `ERRORS` answered by `power`, through `createMcpServer` and `connectInProcessAgent` of `test/mcp/stdio-agent.ts` (`InMemoryTransport`), as `isError` with the API's error body; see [the end-to-end suite](sim-boards-technical.md#end-to-end-test) |
| `test/e2e/mcp.test.ts` | against esp32sim (`pnpm test:e2e`, [the end-to-end suite](sim-boards-technical.md#end-to-end-test)): `by mcp` as a child process lists the boards, acquires the simulated board, flashes the idle firmware with a capture, waits with `read_serial` for its heartbeat, resets and reads the heartbeat again from the reset's cursor, runs `esptool --port <url>?timeout=30 chip-id` through `open_tunnel`'s URL and checks chip and MAC, closes the tunnel, releases, and gets `lease_ended` (`released`) from `get_lease` |

Not covered: errors `by mcp` makes itself other than `invalid_request` (`client_outdated` stops it at start, exit 7, before it serves; `test/e2e/parity.test.ts` passes every code only as a server's answer through `power`), a real SIGINT or SIGTERM to `by mcp` (the signal path is `main()`'s, tested for other commands), `read_serial` on a multi-board lease, and MCP hosts other than the SDK's client. The Bun bundle (`bun build src/main.ts --target=node`, 1.59 MB) passed `test/mcp/stdio.test.ts` when it was pointed at the bundle by hand; CI does not run the MCP tests against it.

## See also

- [The MCP user document](mcp-user.md)
- [The CLI technical document](cli-technical.md): the client, lease helpers and tunnel module the tools use
- [CLI decisions](../decisions/cli.md), which include those of `by mcp`
- [The API technical document](api-technical.md): the schemas, the error table and the operation registry
