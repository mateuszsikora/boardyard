# The `by` CLI

`by` is the command line agents and people use on their own machines to lease the farm's boards, flash them, and read their output. It is built for agents: every command takes `--json`, nothing prompts (only `by login` asks, and only in a terminal), and the exit code says what happened. `by run` leases a board, flashes it, prints the board's output and releases the lease in one command, and `by exec` leases a board, runs your own command against its serial port and releases it; both release the lease however they end, Ctrl+C and a closed pipe (`by run … | head`) included.

The commands are `boards`, `leases`, `acquire`, `attach`, `monitor`, `flash`, `reset`, `power`, `release`, `run`, `exec`, `mcp`, the MCP server for agents ([its user document](mcp-user.md)), `login` and `logout`, which sign this machine in and out ([below](#sign-in-with-by-login)), and `guide` and `skill`, which give a coding agent the instructions for using the farm ([below](#teach-your-agent-to-use-the-farm)). `npm install -g boardyard` installs `by` for Node.js 24 or later (versions from 0.2.0; for an older server take the binary of its release); from the repository it also runs as `node packages/cli/src/main.ts …`. Each GitHub Release also carries standalone binaries that need no Node.js: `by-linux-x64`, `by-linux-arm64`, `by-darwin-x64`, `by-darwin-arm64` and `by-windows-x64.exe`, with their `SHA256SUMS`. Download the one for your machine, check it with `sha256sum -c SHA256SUMS --ignore-missing` (`shasum -a 256 -c SHA256SUMS --ignore-missing` on macOS), rename it to `by` (`by.exe`), make it executable and put it on your `PATH`. The macOS binaries are not notarized, so macOS refuses a downloaded one until you remove the quarantine flag: `xattr -d com.apple.quarantine by`. If macOS still kills it at start (`Killed: 9`, exit 137), give it a new ad hoc signature: `codesign --force -s - by`. Use a `by` from the same release as the server, which refuses clients outside its range (exit 7, see the next section). The same holds for the npm package: install the version of the farm's server, `npm install -g boardyard@<version>`.

## Point `by` at the farm

`by` needs the server's address and a token. Each is looked up in this order, and the first one found wins:

| Value | 1. Flag | 2. Environment | 3. `~/.config/boardyard/config.toml` | Default |
|---|---|---|---|---|
| Server | `--server ADDRESS` | `BOARDYARD_SERVER` | `server = "…"` | `boardyard.local` |
| Token | `--token TOKEN` | `BOARDYARD_TOKEN` | `token = "…"` | none |

An address is a host (`boardyard.local`), a host and port (`boardyard.local:8080`, `[::1]:8080`), or an `http://` or `https://` URL. A config file looks like this:

```toml
server = "boardyard.local"
token = "…"
```

The file holds a token, so on Linux and macOS `by` reads it only when nobody but you can read or write it (mode `0600` or narrower). Otherwise every command stops with exit 1:

```text
by: /home/me/.config/boardyard/config.toml has mode 0644, so other users may read the token in it; by reads it only with mode 0600 or narrower.
hint: Run: chmod 600 /home/me/.config/boardyard/config.toml
```

Windows has no such modes, and there the file is read as it is. When the flags and the environment give both the server and the token, the file is not read at all.

The easiest way to get both into the file is `by login` ([below](#sign-in-with-by-login)): the farm's owner approves the sign-in in the browser, and `by` saves the server and a new token in the file with mode `0600`. For CI, or a machine with no browser at hand, the farm's web UI also creates a token (**Tokens**, **New token**, [authentication](auth-user.md#creating-a-token)) and shows a command that writes the same file; it is a command for a POSIX shell, so on Windows write the file's two lines to `%USERPROFILE%\.config\boardyard\config.toml` yourself, or set the two environment variables. [Getting started](../guides/getting-started.md) walks through it.

The server needs a token for every command. Without one, `by` sends nothing after the version check, prints the following and exits 1 (`unauthorized`); `by mcp` answers every tool call that needs the farm with the same error:

```text
by: by has no token for the farm at http://boardyard.local, and the farm answers only with one.
hint: Run: by login (an agent asks its user to). In CI, set BOARDYARD_TOKEN to a token from the farm's web UI (Tokens).
```

A token the server does not accept (revoked, expired, replaced by a new sign-in, or mistyped) gets the server's `unauthorized` message, `The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.`, and exits 1. When the token came from the config file, the hint is `The token in ~/.config/boardyard/config.toml was not accepted (revoked, expired or replaced). Run: by login`; for one from `--token` or `BOARDYARD_TOKEN` it stays the server's, and a new token comes from the owner ([authentication](auth-user.md#agent-tokens)).

When no connection to the farm is made within 10 s, because a firewall drops it, a VPN is down or the machine is switched off, `by` stops that try with `The server at <address> could not be reached: it did not accept a connection within 10 s.` A request that is safe to repeat is tried three times in all, also when the farm refuses the connection or a proxy answers 502, 503 or 504, and before each repeat `by` says so on stderr (not for the renewals `by exec` sends while your command runs: it says once that the lease could not be renewed):

```text
The server at http://boardyard.local could not be reached: it did not accept a connection within 10 s; trying again (2 of 3).
```

So a farm that does not answer ends the command after about 31 s, with exit 1 and `server_unreachable`. The request of a flash, reset or power action itself is sent only once, but `by` checks the server's version before it, and that check is repeated like any other, so `by flash` takes as long to give up on such a farm. The 10 s count only until the connection is made; how long `by` then waits for the answer is [below](#capture-options-flash-reset-power-run).

`by` does not follow HTTP redirects. When a proxy in front of the farm redirects (for example from `http://` to `https://`), `by` exits 1 with `server_unreachable`, `The server at <address> answered <path> with a redirect (HTTP <status>) to <location>.`, and the hint names the address the redirect points to (with the server's path prefix, if it has one). Set it as the server yourself if it is your farm; an agent is told to ask you.

An answer that is not boardyard's makes `by` exit 1 with `internal_error`, except a 413:

- **A 502 or 503**, which a reverse proxy in front of the farm answers while the boardyard container restarts or is updated, says `The address answered <path> with HTTP <status> and no boardyard error: the boardyard server behind it is not answering right now, perhaps restarting.`
- **A 504**, which a proxy also answers when it stops waiting for a slow answer, says `The address answered <path> with HTTP 504 and no boardyard error: the proxy in front of the farm gave up waiting for the boardyard server, which may be restarting or still at work on the request.`
- All three are `retryable`, and the hint depends on the request:
  - a flash, reset or power action is sent once, and the server may have carried it out: `The server may have got the request and carried it out anyway: see what it did (by log LEASE, the MCP tool read_serial) before sending it again. If it keeps answering like this, check that the boardyard server (and any proxy in front of it) is running.` After a 504 to a flash, reset or power action, also `A proxy whose read timeout is shorter than a flash or a capture answers 504 every time; its owner can raise the timeout.` They answer only after their capture, so a proxy with nginx's default `proxy_read_timeout` of 60 s cuts a longer one off;
  - a new lease (`by acquire`, `by run`, `by exec`) is sent three times with the same idempotency key, but the lease may exist although no answer came back, and a new `by acquire` makes a new key: `The farm may be restarting or being updated: try again in a minute, but the lease may have been made anyway: by leases (the MCP tool list_my_leases) lists it. If it keeps answering like this, check that the boardyard server (and any proxy in front of it) is running.`;
  - any other request (a read such as `by boards` or `by log`, a renewal, a release, `by login`'s) is safe to send again: `The farm may be restarting or being updated: try again in a minute. If it keeps answering like this, check that the boardyard server (and any proxy in front of it) is running.` A read, a renewal and a release have been sent three times by then.
- **A 413** is a proxy with a body limit below the server's. It exits 2 with `payload_too_large` and says `The address answered <path> with HTTP 413 and no boardyard error: something in front of the boardyard server, such as a reverse proxy, refused the upload for its size.` The address is right and the image may be fine: `by` has already checked it against the server's limit ([images](#images-flash-run)). The hint says what to change: `The body limit of the proxy in front of the farm must allow the server's own: 16 MiB of image plus 64 KiB for the form around it. Its owner can raise it, for nginx with client_max_body_size 17m.` nginx allows 1 MB unless told otherwise.
- **Any other status**, such as a 404 page of something that is not boardyard, says `The server answered <path> with HTTP <status> and no boardyard error.`, with the hint `Check that the address names a boardyard server and not a proxy in front of it.`

### Which farm a token belongs to

The token in the config file belongs to one farm, and `by` sends it to no other server, whatever `--server` or `BOARDYARD_SERVER` names: an agent told to point `by` at another address must not hand the token over. The file's farm is the server at the file's `server` address, the same once `by` writes it out (`http://boardyard.local/`, the host in lower case, the port only when it is not the default), and any other address of that farm that proves it. `by login` saves the farm's ID beside the token (`farm = "farm_…"`, as does the command a new token comes with in the web UI); asked at another address, `by` sends a fresh challenge with the version check, and only when the server there signs it with the key of that farm, for that address, does the token go along. So `by boards --server 192.168.1.20` works with the token saved for `boardyard.local` when both are the same farm, and no request carries the token to a server that only claims to be it.

Without that proof (a file without `farm`, a server before 0.3.0, another farm, a reverse proxy that changes the `Host` header, or an address whose port is not the one the farm listens on, such as an SSH tunnel, `localhost:9000` for `ssh -L 9000:boardyard.local:80`, or a port forward on a router), a command that needs the token sends nothing after the version check and exits 1:

```text
by: ~/.config/boardyard/config.toml holds a token for http://boardyard.local/, not for http://192.168.1.20/, and by sends it only to its own farm.
hint: Leave out --server and BOARDYARD_SERVER to use the farm in the file. Never pass that file's token with --token or BOARDYARD_TOKEN: if this server is another farm, ask the user.
```

The proof names the host, not the scheme, so a token saved for an `https://` address never goes to an `http://` one, proven or not. A token from `--token` or `BOARDYARD_TOKEN` goes to whatever server the command names, since you gave it for that one; never put the file's token there to get around this rule.

### Agent sessions

Every agent session on a machine signed in with `by login` uses the same token, and the farm lists leases by token, so `by` also names the agent session it works for, in the `Boardyard-Session` header of every request that carries the token (never to a server the file's token is withheld from). The farm stores it on each lease as `session` ([leases, tickets and the queue](leases-user.md), "Name your agent session"), and `list_my_leases` of `by mcp` and `by leases` mark the leases of their own session ([the MCP server](mcp-user.md#tools), [below](#your-leases-and-tickets-by-leases)). The session is, the first found:

1. `BOARDYARD_SESSION`, which an agent harness or you set: 1 to 128 visible ASCII characters, such as a UUID. Any other value stops every command but `by login`, `by logout`, `by guide` and `by skill` before it sends anything, with exit 2: `BOARDYARD_SESSION is not a session ID: give 1 to 128 visible ASCII characters, e.g. a UUID.`
2. `CLAUDE_CODE_SESSION_ID`, which Claude Code sets for the shell commands and the MCP servers it starts, so `by` and `by mcp` of one Claude Code session name the same session. Its subagents see the same ID, so their leases all count as that session's, and only their labels tell them apart.
3. For `by mcp` only, a UUID it makes at its start: one session per process, so after a restart it is a new session. Another `by` command then sends none, and its lease's `session` is null.

With an agent that sets no session ID of its own, start it with one, so that its shell commands and its `by mcp` inherit the same value, e.g. `BOARDYARD_SESSION=$(uuidgen) codex`. Agents it starts in turn inherit the variable, which wins over their own `CLAUDE_CODE_SESSION_ID`, so they count as the same session, as subagents do. Do not put a fixed value in a configuration every session reads, such as the `env` of a `by mcp` entry: every session would then name the same one.

Every command first asks the server for its version (`GET /api/version`). When this `by` is outside the range of clients the server supports, the command stops before doing anything and exits 7 (`client_outdated`), naming both versions, with the hint `Install the by of the server's version: npm install -g boardyard@<server version> (on npm from 0.2.0), or the by binary of the boardyard <server version> release.`

## Commands

| Command | What it does | stdout without `--json` |
|---|---|---|
| `by boards` | Lists the boards: ID, chip with its silicon revision (`esp32c6 v0.2`) when the farm's probe read one, slot, interfaces, what a power cycle does (`POWER`, the board's `capabilities.power_cycle`: `real` where the slot cuts power, so a cycle is a power-on; `emulated` where it cannot, so a cycle is at most a reset ([boards](boards-user.md#what-a-reset-and-a-power-cycle-are-on-each-board)); `none` where the board cannot be reset), status, queue length, tags, and who holds each or why it cannot be leased now. A held board reads `held by <token>`, then `until <time>` when the lease has a deadline (a manual hold has none), with the lease's label after the token when it has one (`held by laptop-claude (uart-tout-c6) until …`), so give parallel leases different `--label`s to tell them apart. A label cannot contain control characters such as a newline, line separators or text direction marks (the farm refuses it); one stored before that rule shows them as `?`. The note adds `keeps firmware` on a board whose cleanup after a lease only resets it, so the next user gets your firmware and flash as you left them. With `--json`, each board's `cleanup` is `full`, `reset` or null (a generic-serial board, no cleanup), and its `hardware` holds the chip model, package, revision, features, crystal, MAC and flash ([the API](api-user.md#boards-settings-and-holds)). | the table |
| `by leases` | Lists your active leases and your tickets waiting in the queue ([below](#your-leases-and-tickets-by-leases)). Listing is not activity: it keeps no lease alive. | the tables, or nothing when you hold nothing |
| `by acquire [selector \| --item SELECTOR…] [--until TIME] [--wait DURATION]` | Leases a board that matches the selector, or one board per `--item`, all at once; with `--until`, a [long lease](#a-long-lease-acquire---until). | the lease ID |
| `by attach LEASE [--port PORT]` | Opens a local serial port for the board, `rfc2217://localhost:<port>`, and holds it until the lease ends or Ctrl+C. | the URL |
| `by monitor LEASE [--baud N]` | Prints the board's serial output until the lease ends or Ctrl+C. | the board's output |
| `by log LEASE [--tail N \| --since CURSOR [--until PATTERN] [--timeout DURATION]] [--max-bytes N] [--format lines\|raw]` | Prints the last lines of the lease's session log, or the log from a cursor, optionally until the board prints a match of `--until` ([below](#by-log)). | the board's output |
| `by flash LEASE [IMAGE] [--offset OFFSET] [--part OFFSET=FILE…] [capture]` | Uploads an image; the server flashes it and resets the board. | the capture, if any |
| `by reset LEASE [--bootloader] [capture]` | Resets the board, or with `--bootloader` puts it in download mode. On `usb-cdc`, firmware that ignores esptool's reset is reached with a 1200 baud touch for a reset without `--bootloader`; with `--bootloader` it fails with a hint ([boards](boards-user.md)). | the capture, if any |
| `by power LEASE off\|on\|cycle [capture]` | Switches the slot's power, or cycles it; with `--capture` (`on` and `cycle`), records the boot after it ([below](#capture-the-boot-after-a-power-cycle)). | the capture, if any |
| `by release LEASE` | Ends the lease; releasing it again succeeds too. | nothing |
| `by run [selector] [IMAGE] [--part OFFSET=FILE…] [--capture DURATION] [--repeat N [--cold]] [--out DIR]` | Acquire, flash with a capture, print it, release. | the capture(s), or the `--out` file paths |
| `by exec [selector] [--port PORT] -- COMMAND [ARGS…]` | Acquire, open a local serial port, run COMMAND with it in `BY_PORT`, release. | COMMAND's output |
| `by mcp` | Runs the MCP server on stdin and stdout until the MCP client closes stdin ([the MCP server](mcp-user.md)); it takes no `--json`. | the MCP messages |
| `by login [SERVER]` | Signs this machine in through the browser and saves the server and token in the config file ([below](#sign-in-with-by-login)). | what it saved |
| `by logout [--force]` | Revokes the token `by` uses and removes it from the config file ([below](#sign-out-with-by-logout)). | what it revoked |
| `by guide` | Prints the instructions for a coding agent that uses the farm, written for this version of `by`. | the instructions, in Markdown |
| `by skill install [--dir DIR] [--force]` | Writes the boardyard skill, which tells the agent to run `by guide`, into an agent's skills directory (`~/.claude/skills` by default). | the path of the `SKILL.md` |

`by --help` lists the commands and `by <command> --help` the options of one; neither contacts the server, and `by guide` and `by skill install` do not either, so they need no server address and no token. `by --version` prints the client's version. `--board BOARD_ID` names the board of a lease that holds several (on `attach`, `monitor`, `log`, `flash`, `reset` and `power`); on `acquire`, `run` and `exec` it selects one board by ID. A mistyped command exits 2 with the closest command, when one is close: `by: Unknown command: flsh. Did you mean flash?`

### Selector and lease options (`acquire`, `run`, `exec`)

| Option | Meaning |
|---|---|
| `--chip CHIP` | e.g. `esp32`, `esp32s3`, `esp32c3`, `esp32c6`; the way Espressif writes it, `ESP32-C6`, works too |
| `--family FAMILY` | e.g. `esp`; `--family sim` for [simulated boards](sim-boards-user.md) |
| `--tag TAG` | a tag the board must carry; repeat it for several |
| `--interface TYPE` | `uart`, `usb-serial-jtag` or `usb-cdc` |
| `--board BOARD_ID` | one board by ID; not with the four options above |
| `--allow-efuse-writable` | also match boards whose eFuses may be written |
| `--idle-timeout DURATION` | end the lease after this long without activity, 10 s to 30 min; 5 min by default. Anything else exits 2: `by: --idle-timeout takes 10s to 30m, not 5s.` With `--until` leave it out: a long lease does not end when it is idle |
| `--label TEXT` | free text to find the lease again |
| `--wait DURATION` | how long to wait in the queue when every matching board is busy; 10 min by default (also for `--wait` alone), `--wait 0` does not queue |

Durations are written `10` or `10s` (seconds), `500ms`, `5m`, `1.5m` or `2h`.

### Several boards in one lease (`acquire --item`)

`by acquire` takes `--item SELECTOR` once per board instead of the selector options, and gets all the boards in one lease, all at once or not at all ([leases, tickets and the queue](leases-user.md), "Several boards in one lease"):

```bash
LEASE=$(by acquire --item chip=esp32c6 --item chip=esp32c6,tag=psram)
by attach "$LEASE" --board c6-a1b2c3 &
by flash "$LEASE" build/ --board c6-d4e5f6
```

SELECTOR is `key=value` pairs separated by commas, with the keys `chip`, `family`, `tag` (repeat it for several tags), `interface`, `board`, and `allow-efuse-writable` without a value. `--item` cannot be combined with `--chip`, `--family`, `--tag`, `--interface`, `--board` or `--allow-efuse-writable`; `--idle-timeout`, `--label` and `--wait` apply to the whole lease. At most 8 items. The note on stderr lists every board, for example `Leased c6-a1b2c3 (esp32c6), c6-d4e5f6 (esp32c6) as lease_…; ends after 300 s without activity, …`, and `--json` prints the lease with one entry per board in `items`. Use the board IDs with `--board` on `attach`, `monitor`, `flash`, `reset` and `power`: each board has its own tunnel. A lease runs one flash, reset or power action at a time, so work on its boards one after another: a second one meanwhile, also on another board, exits 6 with, for example, `by: A flash of c6-a1b2c3 is running, and a lease runs one operation at a time.` (`hint: Run the operations of a lease one after another, or try again when the running one ends; to run them on several boards at the same time, lease each board separately.`). Boards in separate leases can be flashed at the same time, but the farm then grants them one by one, not all at once. A farm that could never serve all items at once exits 3 (`The farm has too few boards to serve all 3 items at once.`). For the first `starvationTimeout` (5 minutes by default) of its wait, requests for single boards can take the boards it needs; after that, free boards it can use are reserved for it, so they stop overtaking it.

### A long lease (`acquire --until`)

`by acquire --until TIME` takes a long lease ([leases, tickets and the queue](leases-user.md), "Long leases"), for a test that runs for hours or days, or a debugging session with long pauses: it does not end after `--idle-timeout` without activity or after the farm's `maxDuration` (2 hours by default), only at TIME or when you release it.

```bash
LEASE=$(by acquire --chip esp32c6 --until 4h --label soak)
by flash "$LEASE" build/
# … come back later, from any shell with the same token
by log "$LEASE" --since 2026-12-20T18:00:00Z
by release "$LEASE"
```

- TIME is an ISO 8601 time with its zone, `2026-12-21T08:00:00Z`, `2026-12-21T09:00+01:00` (seconds may be left out) or `2026-12-21T09:00:00+0100`, which `by` sends in UTC, or a duration from now: `4h`, `90m`, `2d` (the durations above, and days with `d`; the unit is required, so `0800` or `2026` is refused rather than read as seconds). A duration counts from this machine's clock and is rounded down to the second, so `--until 7d` asks for the farm's default maximum exactly; when this machine's clock is ahead of the farm's, the farm counts that as more than 7 days and refuses it, so ask for a little less. A time without a zone, a date alone, a day no calendar has, a duration past any date (over 10000000000 s) or anything else exits 2 before anything is sent: `by: --until takes an ISO 8601 time with its zone, such as 2026-12-21T08:00:00Z, or a duration from now, such as 4h or 2d, not "2026-12-21T08:00:00".`
- The farm checks TIME as for any long lease: in the future, at most `longLeaseMaxDuration` (7 days by default) after the grant, and not after your token expires. Otherwise `by` exits 2 with the farm's message, for example `by: until must be in the future; the server's time is <time>.` or `by: until may be at most 7d after the lease started: <time> at the latest.`; with `--json`, stdout holds the error with `details.field` `until`. When the owner caps the long leases of a chip, a request that only a chip at the cap could serve exits 1 with `long_lease_limit`.
- It works with `--item` (one long lease of several boards), `--label` and `--wait`; when every matching board is busy, `by` waits in the queue as for any lease, and a long ticket still waiting at TIME ends with `ticket_expired`. `--idle-timeout` then only bounds how long a lease granted from the queue may wait to be claimed, which `by acquire` does at once.
- The note on stderr gives the end: `Leased c6-a1b2c3 (esp32c6 v0.2) as lease_…; a long lease, ends at 2026-12-21T08:00:00.000Z unless released before.`; `--json` prints the lease with `mode` `long`, its `until`, and `idleTimeout`, `idleExpiresAt` and `hardExpiresAt` null.
- Nothing ends it before TIME but `by release LEASE` (or the farm's owner), so release it when you are done. `by run` and `by exec` take no `--until`: they release their lease when they end.

When the board's USB device left after the reset of `by flash`, `by reset` or a round of `by run` and had not come back 5 s after it (or by the end of the capture, when that is later), the command still succeeds, and the answer's `warning` says so; `by` notes it on stderr after the command's own note, as `Warning: The image is written and verified, but the board's USB device /dev/ttyACM0 left after the reset and has not come back within 5 s: the board may have been unplugged, its hub reset or its power cut, or its firmware took over the USB port.`, and `--json` keeps it in `warning` (null otherwise, and null too for a device that leaves after the answer: without `--capture` the check runs right after the reset; [the API](api-user.md#flash-reset-and-the-serial-log)).

### Capture options (`flash`, `reset`, `power`, `run`)

A capture records the board's output from before the reset, so on a UART bridge it holds the ROM bootloader's banner too, and on USB-Serial/JTAG for `by flash`, `by run` and `by reset` without `--bootloader`; `by reset --bootloader` there goes through esptool, and on `usb-cdc` and from firmware that takes over the USB bus, so the capture can start later ([session logs](serial-logs-user.md)). Output the old firmware printed right before the reset can still come before the ROM's banner, mostly from firmware that prints without a pause: skip what precedes the banner. A reset through esptool (`usb-cdc`, and `--bootloader` on USB-Serial/JTAG) counts the capture's duration from when the port reopens after it, since nothing is recorded while esptool holds the port. For firmware with its own USB stack on a board without a UART bridge, capture 10 s or more: when it takes the USB port over without the host noticing, the farm needs about 6.5 s of the capture to bring the port back, and a shorter one can end without a line from the firmware and without a warning ([the API](api-user.md#flash-reset-and-the-serial-log)). To see a board boot, capture it with `--capture` on `by flash`, `by reset` or `by power` rather than running `by monitor` in the background around the command: the capture starts before the reset or power action and ends by itself, and a background monitor that outlives its `kill` holds the tunnel, so the next `by monitor` prints no board output, only a note with `tunnel_in_use` on stderr, and a tool on the URL of the next `by attach` gets nothing from the board until it ends ([the warning](#the-boards-serial-port-on-your-machine)).

| Option | Meaning |
|---|---|
| `--capture DURATION` | record for this long, whole seconds from 1 s to 10 min |
| `--format lines\|raw` | lines of text (default) or the board's raw bytes |
| `--boot-baud N` | baud rate of the bootloader phase, 115200 by default |
| `--app-baud N` | baud rate after the switch, 115200 by default |
| `--baud-switch-after DURATION` | switch to `--app-baud` this long after the reset; `by power` does not take it |
| `--baud-switch-pattern TEXT` | switch to `--app-baud` when this text appears |

Without `--json`, a `lines` capture is printed as the board's lines, one per line, and a `raw` capture as the board's bytes; markers (such as the reset) and the bytes sent to the board are left out. With `--json` the whole capture is in the result.

#### Capture the boot after a power cycle

`by power LEASE cycle --capture 15s` (or `on --capture 15s` after an `off`) prints the board's output from the start of the power action: the boot after the power returns. The duration counts from the start of the action, so it includes the time the power is off (2 s on a slot that cuts power) and the wait for the board to come back; 15 s leaves room for the application to start. On a slot that cuts power, the first output after the power returns is lost, and the farm's check of the board's MAC with esptool resets it again, so the capture shows the boot after that reset and its `rst:` line names that reset, not the power-on reset (a board on USB-Serial/JTAG is not reset by the check). On a slot that cannot cut its power, `cycle` is the reset `by reset` does and the capture holds the same: on a UART bridge or USB-Serial/JTAG it starts at the reset with the ROM's first line (output the old firmware printed right before the reset can still precede it, mostly from firmware that prints without a pause); on `usb-cdc` it starts when the port reopens. `on` while the power is already on switches nothing, so its capture holds at most the boot after the MAC check. The note on stderr is still `Power cycle on <board> done; power is on.`, and `--json` prints the power result with `capture` ([power control](power-user.md#capture-the-boot-after-a-power-cycle)).

`by power` exits 2 and sends nothing for `off --capture …` (`by power off takes no --capture: the board does not boot. Capture with on or cycle.`) and for `--baud-switch-after` (`by power takes no --baud-switch-after: a power action takes a varying time, so switch on what the board prints instead with --baud-switch-pattern.`); `--baud-switch-pattern` works. A failure of the capture alone after the power action succeeded is `operation_failed` with reason `capture_failed`: read the boot with `by log` rather than switching the power again.

The server answers a flash, reset or power action with a capture only after the capture ends, so `by` waits for the answer 5 minutes plus the capture's duration (15 minutes for `by reset --capture 10m`); a flash adds the time to write the image at 460800 baud too (about 6 minutes for 16 MiB). When no answer comes by then, `by` exits 1 with `server_timeout`, `The server at <address> did not answer <path> within <n> s.`: the server got the request and may still be carrying it out, so look at the board's output with `by log` before you send it again.

### Images (`flash`, `run`)

IMAGE is an ESP-IDF build directory, or its `flasher_args.json`, of which `by` uploads only the files `flash_files` lists, each by its path inside the directory (an absolute path or one with `..` stops `by` with exit 2 before anything is sent); or a single `.bin`. A `.bin` is written at `--offset` (decimal or `0x` hexadecimal). Without `--offset`, an application image goes to `0x10000` and a merged image (the bootloader at `0x0`, or at `0x1000` as on the ESP32, and a partition table at `0x8000`) to `0x0`; for any other file, a bootloader alone included, `by` stops with exit 2 and asks for `--offset`. The server refuses an image built for another chip before it writes anything, also a single `.bin` or a `--part` ([what it checks](boards-user.md#esp-flash-images)): `by` exits 2 with `The build is for esp32c6, and the board is an esp32s3.`, or, when the files are for different chips, with the name of the one that does not fit: `app.bin is built for esp32s3, and the board is an esp32c6.`

`--part OFFSET=FILE` adds a `.bin` at its own offset, and can be repeated: `by flash LEASE --part 0x0=bootloader.bin --part 0x8000=partition-table.bin --part 0x10000=app.bin`. With `--part`, IMAGE may be left out; with IMAGE, the parts are written next to its files, in the same flash. `by` uploads only the files, never the erased flash between them, so a data partition far into the flash (`--part 0x610000=storage.bin`) costs only its own size. `--offset` applies only to IMAGE. A FILE that starts with `~/` is read from your home directory, although the shell does not expand `~` after `=`. Two files that share a 4 KB flash erase sector stop `by` with exit 2 before anything is sent, naming both: `app.bin at 0x10000 ends at 0x13000 and shares a 4 KB flash erase sector with data.bin at 0x12000; parts must not overlap.`

The files of one flash hold at most 16 MiB (16777216 bytes) together. `by flash` stops before it uploads a larger image, and `by run` before it leases a board, with exit 2 (`payload_too_large`): `The image is <n> bytes, more than the 16777216 bytes the server accepts.` A pipe such as `<(…)` is read only until it passes the limit, so the message then leaves out the size: `The image is more than the 16777216 bytes the server accepts.`

## Waiting for a board

When every matching board is busy, `by acquire`, `by run` and `by exec` wait in the queue, up to 10 minutes or the `--wait` you give. With `--wait 0` they do not queue: they exit 4 with `by: Every matching board is busy (the request would be number N in the queue).` While waiting, `by` writes to stderr its place and what the boards it waits for are doing, whenever either changes, for example `Waiting in the queue: position 1 (ticket t_…). c6-a1b2c3 is being cleaned after a lease.` A board being cleaned is free again in seconds; `c6-a1b2c3 is leased.` means that another lease holds it. More than three boards are counted: `4 boards match: 3 leased, 1 being cleaned after a lease.` `c6-a1b2c3 is free.` appears in a request for several boards that waits for the others, and `c6-a1b2c3 is held back by the farm's limit on long leases.` in one with `--until`. When a board the request needs is gone, for example unplugged, the line says `No board is left for chip=esp32s3; the request ends soon unless one comes back.`: after 60 s like that it ends with exit 3. Against an older server the line ends after the ticket; stdout gets only the result, so `acquire --json` prints exactly one JSON object. If the event stream drops, `by` says `Event stream closed (…); reconnecting, and heartbeats keep the ticket meanwhile.` and keeps waiting.

A wait ends in one of these ways:

| Outcome | Exit | Message on stderr |
|---|---|---|
| A board was granted | 0 | `Leased <board> (<chip>) as <lease>; ends after 300 s without activity, at … at the latest.`, the chip with its revision when known: `Leased c6-a1b2c3 (esp32c6 v0.2) as …` |
| The wait (10 min, or `--wait DURATION`) ran out | 4 | `by: No board was granted within <duration>; the ticket was cancelled.` |
| No board that can be leased can serve the selector any more (for example the only matching board was unplugged for 60 s) | 3 | the `no_matching_board` error |
| The ticket expired or was removed | 4 | the `ticket_expired` or `ticket_cancelled` error |
| Ctrl+C or SIGTERM | 130 or 143 | `by: interrupted by SIGINT` |
| The reader of stderr went away ([below](#a-reader-that-goes-away)) | 141 | none, stderr is closed |

Whenever `by` gives up, it cancels its ticket, and if a board was granted while it was cancelling, it releases that lease too and says `Released lease <lease>, granted while the ticket was being cancelled.`, so nothing is left behind. Ctrl+C that arrives before the server's answer to the lease request is covered too: `by` sends the request again with the same idempotency key, gets the lease or ticket the first one created, and gives it back (`Released lease <lease>, granted to the interrupted request.`). `by acquire` releases its lease with the same note when it is interrupted, or cannot write to stdout or stderr, before it has printed the lease ID.

A token at its limit of active leases and waiting tickets (16 together by default, [`leaseLimitPerToken`](admin-cli-user.md#changing-the-lease-settings)) gets no place in the queue: `by` exits 1 at once, also with `--wait` and when a matching board is free. Agent sessions that share the token share the limit, so some of the leases may be another session's:

```text
by: This token holds 14 leases and 2 queued tickets; the limit is 16.
hint: Other sessions may share this token: release only leases you took, or try again when one ends.
```

When nothing in the farm could ever match, `by` exits 3 at once and shows the chips, families, tags and interfaces of the boards that can be leased (a board that is unplugged or out of the pool is not among them, and neither is an `efuse_writable` board unless the request allows one) and the boards that came closest, for example:

```text
by: No board matches the selector.
chips that can be leased: esp32, esp32c6
families: esp; tags: psram; interfaces: uart
closest boards:
  c6-a1b2c3: chip is esp32c6, not esp32h2
hint: details lists the families, chips, tags, and interfaces of the boards that can be leased and the closest boards; relax the selector.
```

When the boards that match are there but cannot be leased now (unplugged, in `error`, `tainted`, `disabled`, `unreachable`, held by the owner or excluded from the pool), `by` exits 3 too, because a request does not wait for such a board, and lists them first under their own heading, with the status, when an `offline` board was last seen, and why it cannot be leased. The hint then asks to tell the user instead of changing the selector, for example for `by acquire --board esp32-8e97f7` while that board is unplugged:

```text
by: Board esp32-8e97f7 is offline (last seen 2026-12-16T09:12:00.000Z); a request does not wait for an offline board.
boards that match but cannot be leased now:
  esp32-8e97f7 (offline, last seen 2026-12-16T09:12:00.000Z): The board is unplugged.
chips that can be leased: esp32c6, esp32s3
families: esp; tags: none; interfaces: uart, usb-serial-jtag
hint: details.unavailable names the boards that match but cannot be leased now, and why; a request does not wait for them. Tell the user which board needs the owner (unplugged, in error, tainted …) instead of retrying or changing the selector, unless another board will do.
```

With `--chip esp32` and every ESP32 out of the pool, the ESP32 is missing from `chips that can be leased:`, and the first line is `by: No board that can be leased matches the selector; 2 matching boards are offline.` At most three boards are listed; `and 1 more; by boards lists every board` follows when there are more. The same section follows a ticket that ended unsatisfiable while `by` waited.

## Your leases and tickets (`by leases`)

`by leases` lists what your token holds: its active leases and its tickets waiting in the queue, also those another `by` or `by mcp` with the same token holds. Run it after a restart or a lost context to find a lease again without its ID, and before you finish, to check that nothing is left held. It does not touch the leases (listing is not activity), so it neither keeps one alive nor claims one.

```text
LEASE                   BOARDS               MODE    STATE   IDLE-END                  LATEST-END                THIS-SESSION  LABEL
lease_6gZVQ9By_VmA8CpT  c6-35947a,c6-a63d01  normal  active  2026-12-20T17:05:00.000Z  2026-12-20T19:00:00.000Z  yes           pair-test
lease_YRYb9jCa3R_Hdwx4  esp32-46c13e         long    active  -                         2026-12-21T08:00:00.000Z  no            soak

TICKET                  POSITION  STATE    MODE    ITEMS                     LABEL
ticket_Q2b1n0sVv9_xk3A  1         waiting  normal  chip=esp32s3,tag=psram    -
```

A lease row has the lease ID, its boards, its mode, its state, when it ends without activity (`IDLE-END`), when it ends at the latest (`LATEST-END`: the farm's `maxDuration`, or the `--until` of a long lease), whether this agent session requested it (`THIS-SESSION`) and its label; `-` stands where there is no such time or label. Other agent sessions on this machine usually share your token, so the list can hold their leases: `THIS-SESSION` is `yes` only for a lease whose `session` is the one this `by` sends ([agent sessions](#agent-sessions)), and `no` for every lease when `by` sends none. Subagents of one session share it, so `yes` is a hint, not proof: use or release only a lease whose ID you kept or whose label you set. A lease granted from the queue that no call has used yet reads `active (unclaimed)`, and ends after its `idleTimeout` unless something claims it. A ticket row has the ticket ID, its place in the queue, its state, its mode, one selector per board in the `--item` form, `;` between boards (`any` for a selector without fields), and its label. A ticket lives only while the `by acquire`, `by run`, `by exec` or `by mcp` that waits with it sends heartbeats; no `by` command cancels another process's ticket, and it expires on its own once that process is gone. Release a lease you no longer need with `by release LEASE`.

When you hold nothing, stdout stays empty and stderr says `You hold no leases and have no tickets in the queue.`; the exit code is 0 either way. `--json` prints `{"session": ..., "leases": [...], "tickets": [...]}`: the session `by` sends (null without one), the lease objects of `GET /api/v1/leases?owner=me&active=true`, each with `thisSession` as in `list_my_leases`, and the ticket objects of `GET /api/v1/tickets?owner=me` ([the API](api-user.md)). A ticket carries no session, so the tickets of every session of the token are listed alike. Ended leases are not listed; `by mcp`'s `list_my_leases` with `active` false lists them.

## `by run`

`by run --chip esp32 build/ --capture 10s` leases an ESP32, flashes the build, prints the 10 s capture that starts before the reset after flashing, and releases the lease. The lease is released on every way out: success, a failed flash or reset, Ctrl+C (exit 130), SIGTERM (exit 143) and a reader of its output that went away, as in `by run … | head` ([exit 141](#a-reader-that-goes-away)). A second Ctrl+C exits at once, without waiting for the release.

### Several boots in one lease (`--repeat`)

`--repeat N` flashes once and then resets the board and captures again until there are N captures, all in the same lease, so N runs cost one cleanup. N is 1 to 100, and it needs `--capture`. Round 1 is the capture of the flash; rounds 2 to N each start at a reset.

Only round 1 is a first boot: the firmware initialises NVS, calibrates the PHY and formats its file system then, and the later rounds are warm boots whose output differs. With `--cold`, `by` erases the data partitions (`nvs`, `phy`, `fat`, `spiffs` and `littlefs`) before every round, round 1 included, so each round boots like the first; each round after the first is then a flash of the erased partitions instead of a reset. Where the image itself writes into a data partition, those bytes are written back instead of erased, in round 1 as in the others. Each partition is uploaded and written in full, so a large file system partition makes every round slower (a 1 MB partition is 1 MB of upload and of flash writing per round); when one upload would exceed the 16 MiB the server accepts, `by run` stops with exit 2 (`payload_too_large`) before leasing anything. When the data partitions end past the leased board's flash (a table for 16 MB on a 4 MB board), it stops with exit 2 after leasing, before the first flash, and releases the lease. `--cold` needs the image's partition table: a build directory, a merged image that holds it at `0x8000`, or the table given with `--part`, at whatever offset; for an application image alone it stops with exit 2 before leasing anything. It names what it erases: `--cold erases before every round: nvs (nvs at 0x9000), phy_init (phy at 0xf000).`

Without `--out`, the captures go to stdout; with `--repeat` above 1, each comes after a line `--- round N/M ---`. With `--out DIR`, each round is written to `DIR/round-N.log` (`round-N.bin` for `--format raw`) and stdout lists the files.

When a round fails, `by run` still releases the lease, prints the error, and exits with the error's code.

On stderr, once the run has ended and the lease is released, `by run`'s last note names the lease, its board, how long it was held and how the run ended, in the same shape as [`by exec`'s](#by-exec), so the stderr of parallel sessions interleaved in one log can be read line by line:

| The run | Last note |
|---|---|
| completed | `Released lease <lease> (<board>) after 41s; the run completed.`, with `--repeat 3`: `…; 3 of 3 rounds completed.` |
| failed (the flash, a reset, a capture, writing a capture to `--out`, or a check before the first flash) | `…; the run failed: <error code>.`, with `--repeat 3`: `…; round 2/3 failed: <error code>.` (rounds before it completed) |
| was interrupted | `…; interrupted by SIGINT.`, with `--repeat 3`: `…; interrupted by SIGINT in round 1/3.` (`SIGPIPE` when the reader of its output went away) |

The time held is counted on your machine, from the grant to the release's answer (`14s`, `1m2s`, `1h2m14s`). A release that fails is noted instead as `Could not release lease <lease>: …`, except when the lease had already ended for another reason (exit 5), which the error says itself. `--json` says the same in `rounds`, `error` and `interrupted`.

## The board's serial port on your machine

`by attach LEASE` opens a local TCP port for the leased board and prints its URL, for example `rfc2217://localhost:52269`; esptool, pySerial, `idf.py monitor` and PlatformIO take that URL as a serial port, with DTR, RTS and baud rate changes:

```sh
by attach lease_… &              # prints rfc2217://localhost:52269
esptool --port rfc2217://localhost:52269 chip-id
idf.py -p rfc2217://localhost:52269 monitor
```

The port listens on `127.0.0.1` only; any other address is refused, because whoever reaches the port can use the board. `--port PORT` picks the port; without it a free one is used. It takes one connection at a time, since the server allows one tunnel per board: a second tool that connects while the first is connected is disconnected at once, and `by` says `Refused a second local connection: the board takes one tunnel connection at a time.` A tool that disconnects and connects again (esptool, then a monitor) gets a new tunnel each time; while no tool is connected, nothing is open to the server, and the board's output still goes to the lease's [session log](serial-logs-user.md). `by attach` itself does not keep the lease: only a connected tool's traffic and your own calls on the lease do ([leases](leases-user.md)).

When another client is connected to the board's tunnel as `by attach` starts, such as a `by monitor` or a tool on another `by attach`, `by attach` still opens the port and prints the URL, since that client may be about to leave, but first says on stderr:

```text
Warning: another client holds the tunnel to c3-6a7b8c, such as a by monitor or a tool on another by attach; until it disconnects, a tool on this URL gets nothing from the board.
```

esptool run against the URL meanwhile fails with `Failed to connect to Espressif device: No serial data received.` although the board is fine: stop the other client first. The check is made only at the start, and a tunnel that is taken is looked at again after 250 ms, so a client that has just disconnected gives no warning; when a tool connects while another client holds the tunnel, `by` notes `The tunnel to <board> is not open yet (refused: tunnel_in_use); …` on stderr after 1.5 s and keeps trying.

`by attach --json` prints one line, `{"url": "rfc2217://localhost:…", "port": …, "leaseId": "…", "boardId": "…", "tunnelInUse": false}`, then holds; `tunnelInUse` is true when it gave that warning. `by attach` ends when the lease ends, with exit 5 and the reason on stderr (`by: Lease <lease> has ended. (released)`), also while no tool is connected; or on Ctrl+C, with exit 130. It checks the lease before it listens, so an ended lease exits 5 and a `--board` that is not in the lease exits 2 without printing a URL.

### When the server or the network drops

The local connection stays open. `by` reconnects to the server after 250 ms, 1 s, 2 s, and then every 5 s, and says so on stderr:

```text
The tunnel to c3-6a7b8c closed (1001: Server shutdown.); reconnecting; meanwhile, by answers the client's settings itself and drops its data.
The tunnel to c3-6a7b8c is open again; the latest baud rate and line levels were sent on; 15 bytes the client sent meanwhile were dropped.
```

Meanwhile `by` answers the tool's baud rate, control line, purge and other settings itself, at once, so pySerial and esptool do not fail with a timeout; what the tool sends to the board is dropped, and nothing from the board arrives. When the tunnel is back, `by` sends on the last baud rate and DTR and RTS levels the tool asked for during the gap, in the order of their last change, so the board ends up as the tool expects. A tool that was mid-command (esptool talking to the bootloader) usually still fails and has to be run again; a monitor or a script just goes on reading. After a server restart the lease is still active ([leases](leases-user.md)), and the session log marks the gap.

### `by monitor`

`by monitor LEASE` prints the board's output on stdout until the lease ends (exit 5) or Ctrl+C (exit 130). It only reads: nothing you type reaches the board, and DTR and RTS stay as they are. Unlike `by attach`, it keeps the tunnel open the whole time, and the board's output through an open tunnel counts as activity, so a running `by monitor` keeps the lease for as long as the board prints; stop it when you are done. The board keeps the baud rate it was last set to; `--baud N` sets it first, and again after every reconnect. With `--json`, each piece of output is one line `{"data": "<the bytes, base64>"}`.

### `by log`

`by log LEASE` prints what the board sent from the lease's [session log](serial-logs-user.md), which the server records the whole time the lease lasts, so it works whether or not a tool holds the tunnel, and it can run inside `by exec` next to the tool that talks to the board. It is the `read_serial` tool of [`by mcp`](mcp-user.md) on the command line.

- `--tail N` prints the last N lines the board printed, to see what it does now. It does not go with `--since` or `--until`.
- Without `--tail` or `--since` it reads from the start of the lease's log. `--since` takes a cursor (the `logCursor` that `flash`, `reset` and `power` print with `--json`, the lease's `items[].logCursor`, or the cursor of the previous `by log`) or a UTC time such as `2026-11-27T10:00:00Z`. A time is compared with the server's clock, not your machine's, so when the two differ by a second or more a time can skip the output you wait for or take in older output; take a cursor where you can.
- It prints at most `--max-bytes` (1 to 1048576, 8192 by default): the first after `--since`, the last with `--tail` or `--until`. When `--tail` or `--until` left something out, stderr says `Some output was left out to fit --max-bytes <n>; read again with a larger one to see it`. After every read, stderr says where to go on: `Continue with --since c_…`, or `More output follows; continue with --since c_…` when `--max-bytes` cut the read short.
- `--until PATTERN` is a regular expression (JavaScript syntax): `by log` reads on, every 250 ms once it has reached the end of the log, until a line the board printed matches it, and exits 0. However much the board prints, it searches until `--timeout` (10s by default, at most 300s); then it exits 1 with `by: --until "<pattern>" did not match within <timeout>s; continue with --since c_…` instead of the note above. Either way it prints the newest `--max-bytes` of what it read. After a match that is the output up to the matching line, and what the board printed after it only when both fit; the cursor continues right after the last line the board printed that you see, also when only part of that line was printed: to see all of it, run the same command with a larger `--max-bytes`. `--max-bytes` does not change what is searched. Of a matching line longer than it, `--format lines` prints the part with the match, not its end when that does not fit, and `--format raw` the bytes up to the end of the match. Only a line longer than 8192 bytes (or `--max-bytes`, when that is more) is cut before it is searched. `--until` needs `--since`, so that output from before the step you wait after cannot match; `--timeout` needs `--until`.
- `--format lines` (the default) prints the board's lines; a line counts only once it ends, so wait for a prompt without a line ending, such as `esp32> `, with `--format raw`, which prints the board's bytes and matches `--until` against the text read last (`--max-bytes` of it, at least 8192 bytes).
- `--json` prints `{"log": {"format", "boardId", "entries" or "data", "cursor", "truncated", "omitted"}, "matched"}`, the same as `read_serial`: `entries` (format lines) also holds timestamps, the bytes sent to the board (`dir: "tx"`) and markers such as resets, `data` (format raw) is base64, `truncated` is true when more output follows the cursor, `omitted` when `--tail` or `--until` left output out to fit `--max-bytes`, and `matched` is null without `--until`.

```sh
by log "$LEASE" --tail 20
cursor=$(by reset "$LEASE" --json | jq -er .logCursor)
by log "$LEASE" --since "$cursor" --until 'READY|panic' --timeout 30s
by exec --chip esp32c6 -- sh -c 'cursor=$(by reset "$BY_LEASE" --json | jq -er .logCursor) && python start_test.py "$BY_PORT" && by log "$BY_LEASE" --since "$cursor" --until "DONE|FAIL" --timeout 60s'
```

An ended lease exits 5; a lease that holds several boards needs `--board`.

### `by exec`

`by exec --chip esp32 -- esptool --port '$BY_PORT' chip-id` leases a board as `by acquire` does, opens a local port for it as `by attach` does, runs the command after `--`, and releases the lease when the command ends. The command gets the port's URL in `BY_PORT`, the lease ID in `BY_LEASE` and the board ID in `BY_BOARD`. Your shell would replace `$BY_PORT` before `by` runs, with nothing, so put it in single quotes: `by` replaces `$BY_PORT`, `$BY_LEASE` and `$BY_BOARD` (and `${BY_PORT}` …) in the command's arguments itself. The command runs in the current directory, without a shell; for pipes or several commands, give one: `by exec --chip esp32 -- sh -c 'esptool --port "$BY_PORT" chip-id && pytest'`.

While the command runs, `by` renews the lease (every third of its idle timeout, at most 10 s apart), so a long build or a test that keeps the board silent does not lose it. `by exec` exits with the command's exit code (128 plus the signal's number when a signal ended it), so an agent reads the command's result as if it had run it directly; `--json` prints `by exec`'s result instead, and the command's own stdout goes to stderr. When the command cannot be started, `by exec` releases the lease and exits 2 (`Cannot run <command>: …`).

On stderr, `by exec` notes `Leased …`, then `Tunnel to <board> at <url>; running <command>`, and, once the command has ended and the lease is released, a last note that names the lease, its board, how long it was held and how the command ended, so the stderr of several sessions interleaved in one log can be read line by line: `Released lease <lease> (<board>) after 2m14s; esptool exited 0.`, `… ; esptool was ended by SIGTERM.` when a signal ended it, or `… ; esptool did not run.` when it never ran (the command is named by the last part of its path). After Ctrl+C the lease is released at once, and the note still comes when the command has ended. A release that fails is noted instead as `Could not release lease <lease>: …`.

The lease is released on every way out:

| What happens | `by exec` | Exit |
|---|---|---|
| The command ends | releases the lease | the command's code |
| Ctrl+C or SIGTERM | passes the signal on to the command, releases the lease at once, waits up to 10 s for the command and then kills it; before the command has started, it is not started at all | 130 or 143 |
| The reader of `by`'s own stdout or stderr went away, noticed when `by` next writes to it | sends the command SIGTERM, then as after Ctrl+C | 141 |
| The lease ends under it (released elsewhere, revoked, its board removed) | says `Lease <lease> has ended. (<reason>) Stopping <command>.` and sends the command SIGTERM, then SIGKILL after 10 s | 5 |

Ctrl+C in a terminal reaches the command anyway, so it gets SIGINT twice; a `kill` of `by` alone reaches only the command `by` started, not the processes that command started in turn.

`by exec --json` prints, also when the command could not run or was interrupted:

| Field | Meaning |
|---|---|
| `lease` | the lease as granted |
| `boardId` | the board |
| `url` | the local port's URL, or null when it could not be opened |
| `command` | the command as it was to be run, with `$BY_PORT` and the others replaced; `exitCode` and `signal` say whether it ran |
| `exitCode` | the command's exit code, or null when it did not exit by itself |
| `signal` | the signal that ended the command, e.g. `SIGTERM`, or null |
| `released` | true when the lease has ended released, by this release or an earlier one; false when the release failed (noted on stderr) or the lease had ended for another reason |
| `error` | why `by` stopped the command or could not run it, or null |
| `interrupted` | `SIGINT` or `SIGTERM` when a signal stopped `by`, `SIGPIPE` when the reader of its output went away, else null |

## Sign in with `by login`

`by login` gets a token through the browser, so nobody copies one by hand:

```text
$ by login boardyard.local
To sign in, open http://boardyard.local/authorize and enter the code WDJB-MJHT (valid for 10 minutes).
Press Enter to open it in the browser.
Waiting for the approval…
Signed in to http://boardyard.local/ as by-laptop; the token is in ~/.config/boardyard/config.toml.
It does not expire.
Next: by boards, then by skill install.
```

The farm's owner opens the address, signs in to the web UI if needed, enters the code, checks what the page says about the machine, and approves or denies it; the page is described in [the web UI](web-ui-user.md#signing-in-by). `by` asks the farm every 5 seconds (longer when the farm says `slow_down`) and stops once the owner decided or the code expired.

- **The server** is `SERVER`, else `--server`, `BOARDYARD_SERVER` or the file's `server`. When none gives one, `by login` asks `Server address [boardyard.local]: ` in a terminal; with `--json`, or when stdin or stderr is not a terminal, it takes `boardyard.local` without asking. This question and the Enter are the only prompts of `by`.
- **Enter** opens the page in the default browser (`open` on macOS, `xdg-open` on Linux, `cmd /c start` on Windows); `by` keeps polling meanwhile, so typing the address on another device works just as well. When no browser can open here (over SSH without `DISPLAY` or `WAYLAND_DISPLAY`), it does not offer Enter; when opening fails it prints `Could not open a browser; open <address> yourself.`
- **The file** gets `server`, `token` and `farm`, the ID the farm proved at this address (removed when it proved none); its other keys stay, but its comments and the order of its keys do not. It is written as a temporary file of mode `0600` beside it and then renamed, so a file with a wider mode becomes `0600` too. `by login` checks that `~/.config/boardyard` can be written before anything is sent.
- **A token for the same farm** in the file is sent along, and the new token replaces it: it keeps the old token's name, its leases and its expiry, and the old token stops working at once. `by` then prints `It replaces the token by-laptop and keeps its 1 active lease (lease_…). A by run or by exec still running with the old token loses its tunnel and cannot release its lease; by release can.` A running `by mcp` that read its token from the file picks the new one up by itself ([the MCP server](mcp-user.md#signing-in-again-while-it-runs)).
- **The same farm** is the file's address, or another address of the farm that proves the farm ID saved in the file ([which farm a token belongs to](#which-farm-a-token-belongs-to)); `by login` saves the ID it proves each time. Then `by login 192.168.1.20` with a file saved for `boardyard.local` replaces the token and notes `Replaced the server http://boardyard.local/ in ~/.config/boardyard/config.toml with http://192.168.1.20/, the same farm under another address.` Without the proof, the other address counts as another farm: the token is not sent, the sign-in makes a new token, and the owner sees the old name as taken.
- **Another farm in the file** (also a `server` there that is not an address at all) is replaced, with `Replaced the server http://old/ in ~/.config/boardyard/config.toml. If it was another farm, its token is still valid there: revoke it in that farm's web UI (Tokens).` on stderr.
- **The environment** still wins over the file: when `BOARDYARD_TOKEN` or `BOARDYARD_SERVER` is set, `by login` saves the file anyway and warns on stderr, e.g. `BOARDYARD_TOKEN is set in this shell and overrides the token saved here; unset it to use the new one.` `--token` makes no sense here and is refused with exit 2: `by login gets its token from the browser; --token and BOARDYARD_TOKEN are for commands that use one.`

`by login --json` prints `{"server", "name", "expiresAt", "configPath", "replaced"}`, where `replaced` is `{"name", "activeLeases"}` or null; the code and the address go to stderr either way. It exits 1 with one of these, and saves nothing:

| stderr | `code` (`reason`) | When |
|---|---|---|
| `The request was denied in the browser.` | `sign_in_failed` (`denied`) | the owner denied it |
| `The code expired.` | `sign_in_failed` (`expired`) | nobody approved it within 10 minutes |
| `The sign-in request is no longer known to the farm (it expired or the server restarted).` | `not_found` | the server restarted meanwhile, or the approved token was handed out already |
| `The farm approved the sign-in but could not create the token: …` | `sign_in_failed` (`name_taken`, `expiry_passed`) | another token took the name since the approval, or the expiry passed before `by` asked ([authentication](auth-user.md#signing-in-a-client-through-the-browser)) |
| `This farm has no owner account yet. Open http://…/ to create it, then run by login again.` | `not_found` | nobody has set the farm up yet |
| `The farm's server (<version>) has no browser sign-in; update it, or create a token in its web UI (Tokens).` | `not_found` | a development build of the server without the routes |
| the server's message, e.g. too many sign-ins from this address | `rate_limited` | five open sign-ins from this address, or ten started in a minute |

The first four end with `hint: Run: by login`. Ctrl+C stops it (exit 130) and leaves the request to expire.

## Sign out with `by logout`

`by logout` revokes the token `by` uses, so it stops working everywhere, and removes it from the config file when it came from there; the file keeps `server`, so `by login` signs in to the same farm again. It refuses a token that still holds leases or queued tickets: `--force` ends them with it, as when the owner revokes the token.

| Case | stdout | `--json` `file` | File | Exit |
|---|---|---|---|---|
| the file's token | `Signed out of http://…/: revoked the token by-laptop and removed it from ~/.config/boardyard/config.toml.` | `removed` | `token` removed | 0 |
| a token from `BOARDYARD_TOKEN` or `--token` | `Revoked the token by-laptop on http://…/. ~/.config/boardyard/config.toml was left as it is; unset BOARDYARD_TOKEN.` (without the last clause for `--token`) | `untouched` | unchanged | 0 |
| `--force` | as above, then `Ended 1 lease (lease_…) and cancelled 0 tickets.` | as above | as above | 0 |
| leases or tickets, without `--force` | nothing; stderr `by: The token by-laptop holds 1 active lease (lease_…).` and `hint: Release them first, or run by logout --force to end them.` (`token_in_use`) | the error | unchanged | 1 |
| the file's token is no longer valid | `The token in ~/.config/boardyard/config.toml was no longer valid on http://…/; removed it from the file.` | `removed` | `token` removed | 0 |
| a token from `BOARDYARD_TOKEN` or `--token` that is not valid | nothing; stderr `by: The token from BOARDYARD_TOKEN is not valid on http://…/; nothing was revoked.` | the error | unchanged | 1 |
| the file's token, with `--server` or `BOARDYARD_SERVER` naming another address that does not prove the file's farm | nothing; stderr `by: ~/.config/boardyard/config.toml holds a token for http://Y/, not http://X/; run by logout without --server, or with --server http://Y/.` The token is not sent (with a farm ID in the file, only the version check with its challenge is). | the error | unchanged | 2 |
| no token | `by has no token for http://…/; nothing to sign out.` | `untouched` | unchanged | 0 |
| the answer to a revocation was lost, and its resend is refused | the file's token: `The token in ~/.config/boardyard/config.toml is no longer valid on http://…/; an earlier try whose answer was lost may have revoked it. Removed it from the file.` (with `--force`, also `, and by cannot list what that ended`); a token from the environment or flag: stderr `by: The token from BOARDYARD_TOKEN is not valid on http://…/; an earlier try whose answer was lost may have revoked it.` | `removed`, or the error | as in the rows above | 0, or 1 |

`--json` prints `{"server", "name", "endedLeases", "cancelledTickets", "file"}`; `name` is null when nothing was revoked. The file's token goes only to the file's server, as with `by login`: an answer from another server must not remove it.

## Teach your agent to use the farm

A coding agent in another project does not know about the farm. `by skill install` writes the boardyard skill to `~/.claude/skills/boardyard/SKILL.md`, where Claude Code finds it in every project:

```sh
by skill install                          # ~/.claude/skills/boardyard/SKILL.md
by skill install --dir .claude/skills     # this project only
by skill install --dir <skills directory> # another agent's skills directory
```

`--dir` names the skills directory; a relative path starts in the current directory. The skill's description tells the agent to load it when a task needs an ESP board, a flash, a boot log, esptool or idf.py against real hardware, or a boardyard lease, and its body tells the agent to run `by guide`. `by guide` prints the instructions built into the installed `by` ([agent instructions](../guides/agent-instructions.md)): how to choose, lease, flash and release a board, keep a lease alive, read its output, and which errors not to retry, with what agents otherwise look up in each session: that `by boards --json` prints `{"boards": [...]}`, the selector and lease flags of `by run`, `by exec` and `by acquire` (`--board`, `--label`, `--wait`), `by run --out` with its `round-N.log` files, checking the exit code of `by acquire` before a script uses the lease ID, that `by flash` ends with a reset, and that simulated boards need `--family sim`. So updating `by` updates what the agent reads. The skill itself changes only when a new `by` changes its description; run `by skill install` again after updating `by` to get it.

Running `by skill install` again reports `The boardyard skill in <path> is up to date.`, or, when an older `by` wrote the skill, `Updated the boardyard skill in <path> to the one of this by.` When the directory holds a `boardyard/SKILL.md` that `by skill install` did not write, such as a copy of the full instructions from an older boardyard, it exits 2 with `<path> holds a SKILL.md that by skill install did not write; it replaces it only with --force.`; `--force` replaces it. When `boardyard` or its `SKILL.md` is a symbolic link, for example into a checkout of this repository, it exits 2 with `<link> is a symbolic link to <target>; by skill install does not write through it.`, also with `--force`. With `--json` it prints `{"path", "status"}`, where `status` is `installed`, `unchanged`, `updated` or `replaced`, and `by guide --json` prints `{"version", "guide"}`.

## Output and exit codes

stdout carries only the result; progress, queue positions, reconnect notices, warnings and errors go to stderr. With `--json`, stdout holds exactly one JSON object: the API's answer (`by boards`: the board list; `acquire`: the lease; `flash`, `reset`, `power`: the operation's result; `log`: the read; `release`: the ended lease; `guide` and `skill install`: their results above), `by run`'s or `by exec`'s result, or, when the command failed, the error as `{"error": {"code", "message", "reason", "retryable", "hint", "details"}}`. Two commands print lines instead: `by attach --json` its one line before it holds, and `by monitor --json` a line per piece of output; an error after them goes to stderr only. On stderr an error reads `by: <message>` followed by `hint: <hint>`. After Ctrl+C or SIGTERM, stdout stays empty, except for `by run` and `by exec`, which print their result with `interrupted` set, and what `attach` and `monitor` printed before; the exit code (130 or 143) says what happened. `by exec` exits with its command's code when the command ends by itself, so there any code is possible.

`by run --json` prints, also when a round failed or the command was interrupted:

| Field | Meaning |
|---|---|
| `lease` | the lease as granted; each item's `board.hardware` names the chip model, package, silicon revision and flash |
| `boardId` | the board |
| `flash` | `written` (offset, size and SHA-256 of each region) and `verified` of the image's flash |
| `repeat`, `cold` | the options |
| `rounds` | the rounds that completed: `round` (from 1), `operation` (`flash` or `reset`), `operationId`, `logCursor`, `capture`, `warning` (the flash's or reset's, below) |
| `released` | true when the lease has ended released, by this release or an earlier one; false when the release failed (noted on stderr) or the lease had ended for another reason |
| `error` | why the run stopped early, or null |
| `interrupted` | `SIGINT` or `SIGTERM` when a signal stopped it, `SIGPIPE` when the reader of its output went away, else null |

| Exit | Meaning |
|---|---|
| 0 | the command did what it was asked |
| 1 | any other failure: `--until` of `by log` did not match in time, the server cannot be reached or does not answer in time, the config file is refused, the file's token withheld from another farm, another token's lease, a server error, output that cannot be written, a sign-in the owner denied or that expired or failed, a `by logout` refused for the token's leases |
| 2 | the command line or the request is malformed (an unknown flag, a bad selector, a missing `--offset`, a malformed `--part` or two files that share a flash erase sector, an image over 16 MiB, or one the server or a proxy's body limit refuses, a `--port` in use, a command `by exec` cannot start, a skill `by skill install` would replace without `--force`, a symbolic link it would write through, a skill it cannot write, `by login --token`, or `by logout` with the file's token and another server) |
| 3 | no board can ever satisfy the selector |
| 4 | waiting ended without a lease, or every board is busy and `--wait 0` was given |
| 5 | the lease has ended (also `by release` of a lease released so long ago that it is not among your newest 1000, `by log` of an ended lease, and `attach`, `monitor` or `exec` when the lease ends under them) |
| 6 | the board, or an operation on it, failed or cannot be done |
| 7 | this `by` is outside the range of clients the server supports |
| 130, 143 | interrupted by SIGINT (Ctrl+C) or SIGTERM |
| 141 | the reader of stdout or stderr went away before `by` had written everything |

The error codes behind these exits are listed in [the API technical document](api-technical.md#failure-modes).

### A reader that goes away

In `by run … | head -2` or `by monitor LEASE | grep -m1 ready`, the reader ends before `by` does. The next write to the closed stdout then stops `by` as Ctrl+C would: it aborts what it is doing, `by run` and `by exec` release their lease, `by acquire` gives up its ticket or the lease it just got, whose ID you may not have read, and `by` says `by: interrupted by SIGPIPE` on stderr and exits 141, the code a shell reports for a program that SIGPIPE ended. A closed stderr does the same. When only the end of the output was lost, because the command had already done its work (`by flash … --capture 2s | head -3`), `by` exits 141 without a message; a command that failed keeps its own code. A shell shows the reader's exit code for the pipeline unless `set -o pipefail` is on. `by` notices only when it writes, so `by attach LEASE | head -1` keeps its port open.

Output that cannot be written for another reason, such as a full disk under `by run … > boot.log`, stops the command in the same way, with exit 1 and `by: The output cannot be written: <cause>.`

## See also

- [The CLI technical document](cli-technical.md)
- [The MCP server, `by mcp`](mcp-user.md)
- [Agent instructions](../guides/agent-instructions.md): what `by guide` prints
- [The serial tunnel](tunnel-user.md)
- [Leases, tickets and the queue](leases-user.md)
- [The HTTP API](api-user.md)
- [Flash, reset and the serial log](api-user.md#flash-reset-and-the-serial-log)
