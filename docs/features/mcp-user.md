# The MCP server (`by mcp`)

`by mcp` is a local MCP server that lets an agent use the farm through tools instead of a shell: list the boards, lease one, flash it, read its serial output a bounded piece at a time, write to it, reset or power it, open a local serial port for esptool or idf.py, and release it. It runs on the agent's machine, speaks MCP on stdin and stdout, and reaches the farm with the same server address and token as every other `by` command. The server holds no hidden lease lifetime: a lease stays alive only while the agent's own calls name it.

## Register it with your agent

`by mcp` takes no arguments besides the global `--server` and `--token` (`--json` is refused, exit 2, since stdout carries only the protocol); it finds the server and token as every `by` command does ([point `by` at the farm](cli-user.md#point-by-at-the-farm)): flags, then `BOARDYARD_SERVER` and `BOARDYARD_TOKEN`, then `~/.config/boardyard/config.toml`. For Claude Code:

```sh
claude mcp add boardyard -- by mcp
```

or, with the values in the MCP configuration instead of the config file:

```sh
claude mcp add boardyard -e BOARDYARD_SERVER=boardyard.local -e BOARDYARD_TOKEN=<token> -- by mcp
```

Other MCP hosts start it the same way: command `by`, argument `mcp`. Without a token it still starts, and every tool call that needs the farm fails with `unauthorized` and the message `by has no token for the farm at <origin>, and the farm answers only with one.` ([point `by` at the farm](cli-user.md#point-by-at-the-farm)). When it starts, it checks the server's version first and exits before serving anything when the server cannot be reached (exit 1, `by: The server at <origin> could not be reached: …`) or does not support this `by` (exit 7); the host then reports that the server failed to start. Once it serves, it writes `by mcp: serving the boardyard farm at <origin> on stdio.` to stderr, and later notes (tunnel drops and reconnects, a request that is [tried again](cli-user.md#point-by-at-the-farm)) go there too.

It runs until the host closes its stdin, until SIGINT or SIGTERM, or until a write to its stdout or stderr finds the host gone or fails for another reason. Then it cancels the tickets it is still waiting with, closes its local tunnels, and exits (0 after stdin closes, 130 or 143 after a signal, 141 when the host was gone, 1 after another failed write). Leases it does not release itself end after their `idleTimeout`, so restarting the MCP server in the middle of a task does not lose the board: the new process finds it with `list_my_leases`.

Each `by mcp` is one agent session: it sends `BOARDYARD_SESSION` when that is set, else Claude Code's `CLAUDE_CODE_SESSION_ID`, else a UUID it makes at its start ([agent sessions](cli-user.md#agent-sessions)). Every agent session on a machine signed in with `by login` uses the same token, so `list_my_leases` lists their leases too, and marks each with `thisSession`: true only for the leases this session requested. Claude Code gives `by mcp` the same `CLAUDE_CODE_SESSION_ID` as the shell commands of its session, so a lease taken with `by acquire` there counts as this session's too; its subagents share that ID and this `by mcp`, so their leases all have `thisSession` true. A `by mcp` without either variable is a new session after a restart, so its earlier leases are listed with `thisSession` false. `thisSession` is therefore a hint: use or release only a lease whose ID you kept or whose `label` you set, since any other may be another agent's board in the middle of its work.

## Tools

| Tool | What it does | Arguments (defaults) |
|---|---|---|
| `list_boards` | The farm's boards with chip, slot, interfaces, tags, status, queue length, holder (with the lease's `label`) and expiry, `unavailableReason`, `cleanup` (`full`: the cleanup after a lease erases the flash and restores the idle firmware; `reset`: the next user gets your firmware and flash; null for a generic-serial board), `capabilities` (`power_cycle`: `real` is a power-on, `emulated` at most a reset, `none` neither; [boards](boards-user.md#what-a-reset-and-a-power-cycle-are-on-each-board)), and `hardware` (chip model, package, silicon revision, features, crystal, MAC, flash IDs and size). | none |
| `get_board` | One board with its health, `recoverable` and recent leases. | `boardId` |
| `get_events` | Farm events after a cursor, or the newest, oldest first. | `since`, `limit` (100, at most 1000), `newest` (false) |
| `acquire` | Leases a board, or one board per item; waits a bounded time, then returns a ticket. With `until`, a [long lease](#a-long-lease). | `selector` or `items`, `idleTimeout` (300 s, 10 to 1800), `label`, `until`, `wait` (30 s, 0 to 300) |
| `wait_ticket` | Waits for the lease of a ticket. | `ticketId`, `wait` (30 s, 0 to 300) |
| `get_lease` | The lease with its absolute expiry times and each board's log cursor. | `leaseId` |
| `list_my_leases` | Your token's leases, to find one again: `session`, this server's agent session, and `leases`, each with `thisSession` (true for the leases this session requested; the others belong to other agent sessions on your token, or to this one before a restart). | `active` (true), `limit` (100, at most 1000) |
| `renew` | Moves the idle deadline to now plus `idleTimeout`; on a long lease, which has none, it moves nothing, `until` included. | `leaseId` |
| `release` | Ends the lease and closes its local tunnels; releasing again returns the ended lease. | `leaseId` |
| `flash` | Uploads an image from this machine (a build directory, its `flasher_args.json`, or a `.bin`; a relative path is resolved in the MCP server's working directory); the server flashes, verifies and resets the board. `parts` adds `.bin` files, each at its own `offset`, in the same flash, and can stand in for `image` (`[{"offset": "0x0", "file": "bootloader.bin"}, {"offset": "0x8000", "file": "partition-table.bin"}, {"offset": "0x10000", "file": "app.bin"}]`); only the files are uploaded, and two that share a 4 KB flash sector are refused. An image built for another chip than the board's is refused before anything is written ([what is checked](boards-user.md#esp-flash-images)). An image over 16 MiB, all its files together, is refused before it is uploaded (`payload_too_large`, `details.limit` and, unless it came from a pipe, `details.size`); the same code without `details` means that a proxy in front of the farm refused the upload for its size, and the hint says which body limit it needs ([the CLI](cli-user.md#point-by-at-the-farm)). Paths are taken as given: unlike `--part` of `by`, a `~` is not expanded, so give an absolute path or one relative to the working directory. The answer's `written` gives the SHA-256 of each region written, and its `warning`, null otherwise, says when the board's USB device left after the reset and had not come back within 5 s ([the API](api-user.md#flash-reset-and-the-serial-log)). | `leaseId`, `image` or `parts` or both, `offset`, `board`, capture options, `maxBytes` ([of the capture](#the-size-of-a-capture), 8192, at most 1048576) |
| `reset` | Resets the board, or into the bootloader. Its `warning` is the flash's. | `leaseId`, `mode` (`normal` or `bootloader`), `board`, capture options, `maxBytes` (as for `flash`) |
| `power` | Switches the slot's power off or on, or cycles it; with `capture` (`on` and `cycle` only), records the boot after it, counted from the start of the action; `on` while the power is on switches nothing, so for a fresh boot use `cycle`, or `on` after `off`. `baudSwitchAfter` is refused, `baudSwitchPattern` works. | `leaseId`, `action` (`off`, `on`, `cycle`), `board`, capture options, `maxBytes` (as for `flash`) |
| `read_serial` | Reads the board's session log from a cursor or a time, or its last lines, bounded, optionally until a pattern appears. | `leaseId`, `board`, `since`, `tail`, `format` (`lines`), `maxBytes` (8192, at most 1048576), `untilPattern`, `timeout` (10 s, at most 300) |
| `write_serial` | Sends bytes to the board's serial port. | `leaseId`, `board`, `data`, `encoding` (`utf8` or `base64`) |
| `open_tunnel` | Opens `rfc2217://localhost:<port>` for the board, for esptool, idf.py or pySerial. | `leaseId`, `board`, `port` (a free one) |
| `close_tunnel` | Closes that local port; the lease stays. | `leaseId`, `board` |

`board` names the board of a lease that holds several (`acquire` with `items`); it is needed then and may be left out otherwise. Such a lease runs one `flash`, `reset` or `power` at a time, so call them one after another: one sent meanwhile, also for another board, fails with `board_busy_operation`, whose message names the board and what runs on it. The selector, capture options, and every answer have the same fields as the HTTP API ([the API](api-user.md)), and each tool's description and input schema in `tools/list` say the same as this table; `maxBytes` of a capture is the tools' own. The list has no output schemas, which would be most of it: a tool's answer is JSON whose fields are named as in the API.

## Keep the lease alive

A lease ends after `idleTimeout` seconds without a call that names it: `get_lease`, `renew`, `flash`, `reset`, `power`, `read_serial`, `write_serial`, `open_tunnel` and `release` name it, and bytes through a connected tunnel count too. Listing boards, leases or events does not, nor does an open tunnel with no tool connected, nor the board printing while no tool is connected. The MCP server never renews a lease in the background. So:

- Build the firmware before `acquire`.
- Ask for an `idleTimeout` that covers your edit, build and flash loop, up to 1800 s (30 minutes).
- Call `renew` before a build that may take longer than that.
- Close a tunnel whose tool reads a chatty board when you are done: its traffic keeps the lease, up to `maxDuration` (2 hours by default), after which the lease ends `expired_max` however active.

### A long lease

For work that outlasts that, such as a soak test, an overnight run or hours of debugging with long pauses, pass `until` to `acquire`: `{"selector": {"chip": "esp32c6"}, "until": "4h", "label": "soak"}`. It takes a long lease ([leases, tickets and the queue](leases-user.md), "Long leases"), which has no idle end and no `maxDuration` and ends at `until` whatever its activity, or when you `release` it.

- `until` is an ISO 8601 time with its zone, `2026-12-21T08:00:00Z`, `2026-12-21T09:00+01:00` or `2026-12-21T09:00:00+0100`, or a duration from now with its unit, `4h`, `90m` or `2d`, counted from this machine's clock and rounded down to the second; the MCP server sends it in UTC. Anything else answers `invalid_request` with `details.field` `until` before anything is sent: `until takes an ISO 8601 time with its zone, such as 2026-12-21T08:00:00Z, or a duration from now, such as 4h or 2d, not "tomorrow".`
- The farm refuses a time in the past, one more than `longLeaseMaxDuration` (7 days by default) after the grant, or one after your token expires, with `invalid_request` and `details.field` `until`, and answers `long_lease_limit` when the owner's cap on long leases of the chip is reached.
- With `until`, `idleTimeout` only bounds how long a lease granted from the queue may wait to be claimed. The lease stays when the MCP server exits; find it again with `list_my_leases`.

## Wait in the queue

When every matching board is busy, `acquire` waits up to `wait` seconds and then answers `{"lease": null, "ticket": {…}}` with the ticket's `position` and, in `waitingFor`, what each board it may get is busy with (`cleaning` ends in seconds, `leased` when that lease ends), and in `unservedItems` the items no board is left for, which end the ticket with `no_matching_board` after 60 seconds. The MCP server keeps the ticket in the queue (it heartbeats it) as long as you have called some tool within the request's `idleTimeout`; call `wait_ticket` with the ticket's `id` to wait again and get the lease. A ticket granted while you were busy stays yours on the next turn, as long as that turn comes within `idleTimeout`; after that, the ticket or the granted lease is dropped even though the MCP server is still running. A ticket answers its own error once it leaves the queue without a lease: `ticket_expired`, `ticket_cancelled`, or `no_matching_board`.

When the token is at its limit of active leases and waiting tickets (16 together by default, [`leaseLimitPerToken`](admin-cli-user.md#changing-the-lease-settings)), `acquire` does not wait: it fails at once with `lease_limit`, also when a matching board is free. Every agent session that shares the token counts, so release only leases you took, or try again when one ends.

## Read the serial output

The server records the board's output for the whole lease, also while nobody reads. `read_serial` returns at most `maxBytes` of it, so a chatty board never floods the agent's context. In `lines`, each entry carries its time and direction around the text, so the entries are also held to 4 characters of JSON per byte of `maxBytes` (32,768 by default): a board that prints very short or empty lines gets fewer bytes returned, with `truncated: true`, or with `tail` and `untilPattern`, which return the newest output, `omitted: true`. Only a single line that is longer than that on its own exceeds it.

- `since` is a log cursor or a UTC time (`2026-11-27T10:00:00Z`); without it the read starts at the beginning of the lease's log. Every operation answers with `logCursor`, the position at its reset or start, and `get_lease` has each board's current one.
- `tail`, a number of lines, reads the end of the log instead: the last lines the board printed. It does not go with `since` (`invalid_request`).
- The answer is `{"log": {…}, "matched": …}`. `log` is the API's log read: `entries` (lines with `us`, `at`, `dir` and `text`, and markers such as `reset`) for `format: "lines"`, or base64 `data` for `format: "raw"`, plus `cursor`, `truncated` and, for `tail` and `untilPattern`, `omitted`. `truncated: true` means there is more: read again with `since` set to `log.cursor`. `omitted: true` means output was left out to fit `maxBytes` or the size of the entries: the oldest, or the rest of a matching line longer than `maxBytes`. `log.cursor` is past it, so to see it repeat the call with a larger `maxBytes`.
- With `untilPattern`, a regular expression, `since` is required (`invalid_request` without it), so output from before the cursor cannot match. The call reads on until a line from the board matches it (`raw`: the text read last, `maxBytes` of it and at least 8192 bytes) or until `timeout` seconds pass, however much the board prints, and `matched` says whether it appeared. It returns the newest `maxBytes` of what it read: after a match the output up to the matching line, and what the board printed after it only when both fit, with `log.cursor` right after that. The matching line comes first: of one longer than `maxBytes` the part with the match is returned, and what was sent to the board while it was printed is left out when it does not fit (`omitted: true`). `maxBytes` does not change what is searched; only a line longer than 8192 bytes (or `maxBytes`, when that is more) is cut before it is searched. Without a pattern `matched` is `null` and the call returns what the log holds now. `lines` returns a line only once its line ending arrives, so wait for a prompt without one, such as `esp32> `, with `format: "raw"`.

`get_events` without `since` starts at the oldest event kept, up to 30 days back. With `newest: true` it returns the newest `limit` events instead, and its `cursor` continues from there, so `newest: true, limit: 1` is the way to start following the farm from now. `newest` does not go with `since` (`invalid_request`).

### The size of a capture

`flash`, `reset` and `power` with `capture` record the board for the whole duration and return the first `maxBytes` of it (8192 by default, with the same limit on the size of the entries as in `read_serial`), so the start of the boot is what you get however much the firmware prints:

- `capture.log.truncated: true` means the board printed more. Read on with `read_serial` and `since` set to `capture.log.cursor`; nothing is lost, since the lease's log holds the whole output.
- A larger `maxBytes`, up to 1048576, returns more of it at once. `maxBytes` without `capture` is refused with `invalid_request`: `maxBytes needs capture: without it nothing is recorded.`
- When the lease ends, or the farm does not answer within 10 s, just as the capture is cut, the call still succeeds with the start of the output, and `capture.log.cursor` is then the start of the capture (`capture.from`), so a read from it begins with the lines you already have.

`flash`, `reset` and `power` answer once their capture ends, so the MCP server waits for their answer 5 minutes plus the capture's duration, and for `flash` also the time to write the image at 460800 baud (about 6 minutes for 16 MiB). Without an answer by then the call fails with `server_timeout`: the server may still have flashed, reset or power-cycled the board, so read the log with `read_serial` before calling again.

A typical loop: `flash` with `capture` (seconds; 10 or more for firmware with its own USB stack on a board without a UART bridge, [the API](api-user.md#flash-reset-and-the-serial-log)), then `read_serial` from the flash's `logCursor` with `untilPattern` set to what the firmware prints when it is ready, then `write_serial` a command and `read_serial` from the `logCursor` it returns.

`write_serial` opens the board's tunnel for a moment, sends the bytes (text in UTF-8 unless `encoding` is `base64`, at most 65536 bytes; add the line ending the firmware expects, such as `\r\n`), and closes it; it changes neither the baud rate nor the DTR and RTS lines. While a tool is connected to the board's local tunnel, it fails with `tunnel_in_use`. While a `flash`, `reset` or `power` of the lease is still running, the server drops what is written although `write_serial` answers with the byte count, so write after that call has answered.

## Use esptool, idf.py or a serial monitor

`open_tunnel` answers `{"url": "rfc2217://localhost:<port>", "port", "leaseId", "boardId", "tunnelInUse"}`. The port listens on 127.0.0.1 and takes one connection at a time, so pass the URL to one tool:

```sh
esptool --port 'rfc2217://localhost:<port>?timeout=30' chip-id
idf.py -p rfc2217://localhost:<port> monitor
```

`tunnelInUse` is true when another client held the board's tunnel at the call, such as a `by monitor` or a tool on a `by attach` of the same lease; a tool on this session's own URL does not count. The port is open all the same, but until that client disconnects a tool on the URL gets nothing from the board, and esptool fails with `No serial data received` although the board is fine. Stop the other client, then run the tool.

Calling `open_tunnel` again for the same board returns the same URL; naming another `port` then fails with `invalid_request` until `close_tunnel`. The port closes with `close_tunnel`, `release`, the end of the lease, or the end of the MCP server. Tunnel drops, reconnects and the end of the lease are noted on the MCP server's stderr; what the tunnel does meanwhile is in [the serial tunnel](tunnel-user.md).

## Signing in again while it runs

When `by mcp` read its token from `~/.config/boardyard/config.toml`, a `by login` on the same machine while it runs does not stop it. The sign-in replaces the token: the farm refuses the old one from then on and closes its event streams and tunnels with `4401`. On the first `unauthorized`, `by mcp` reads the file again and, when it holds another token, sends that one request again with it; an event stream an `acquire` or `wait_ticket` waits on, and a tunnel `open_tunnel` opened, reconnect with it, the tunnel on the same local port (`esptool` sees a short gap). Only the request that was refused is sent again, never a whole tool, so an `acquire` that already queued finishes with the same ticket and never leases twice. The leases stay, since they belong to the token's name, which the new token keeps.

The same holds when `by mcp` started without any token, or with the file's token withheld because the file names another farm: before a call that needs the farm it looks in the file, and takes a token saved for this farm since. A `by login` under another address of the same farm counts too, since `by mcp` asked the farm to prove its ID when it started.

With a token from `BOARDYARD_TOKEN` or `--token` (for example in the MCP configuration), there is no file to read: every call answers `unauthorized` until the host restarts `by mcp` with the new token. A token the farm refused for good (revoked or expired) answers `unauthorized` with the hint `The token in ~/.config/boardyard/config.toml was not accepted (revoked, expired or replaced). Run: by login`.

## Errors

A failed tool call is an MCP tool result with `isError: true` whose text is the API's error body:

```json
{"error": {"code": "lease_ended", "message": "The lease has ended: revoked_by_user.", "reason": "revoked_by_user", "retryable": false, "hint": "A lease never comes back; request a new one. reason says why it ended.", "details": {"end": {…}}}}
```

Do not repeat a call whose error has `retryable: false`: `lease_ended` with reason `revoked_by_user` (the owner took the board back) or `tainted` will fail again. `no_matching_board` carries in `details` the chips, families, tags and interfaces of the boards that can be leased and the closest boards with why each does not match, and in `unavailable` the boards that match but cannot be leased now (`offline` with `lastSeenAt`, `error`, `tainted` …; at most 3, with `unavailableMore` counting the rest), which no request waits for; the `acquire` description tells the agent to tell the user about such a board instead of retrying. Arguments that do not fit the tool's schema answer `invalid_request` with the fields named in `message` and `details.issues`, and so does an unknown tool. Without a token, every tool that needs the farm answers `unauthorized` with `by has no token for the farm at <origin>, and the farm answers only with one.`, before anything is sent, with the hint `Run: by login (an agent asks its user to). In CI, set BOARDYARD_TOKEN to a token from the farm's web UI (Tokens).`; the user has to sign in ([`by login`](cli-user.md#sign-in-with-by-login)). The agent never runs `by login` itself, which waits up to ten minutes for the owner, nor `by logout`. The codes are listed in [the API technical document](api-technical.md#failure-modes).

## See also

- [The MCP technical document](mcp-technical.md)
- [The `by` CLI](cli-user.md): the same operations as commands, and `by run` and `by exec`
- [Leases, tickets and the queue](leases-user.md)
- [The serial tunnel](tunnel-user.md)
- [The HTTP API](api-user.md)
