# Agent CLI decisions

Decisions about the agent's command line, the `by` CLI and its `by mcp` subcommand in `packages/cli` (plan KTD1, plan U17, plan U18, plan U33). What the CLI does will be in the CLI's feature documents, written with its code.

## The agent CLI is called by

Status: decided (#44)

The CLI that agents and people run on their own machines is the binary `by`, short for boardyard: `by boards`, `by run --chip esp32c6 fw.bin --capture 10s`, `by exec --chip esp32 -- esptool --port $BY_PORT chip-id`, and `by mcp` for the MCP server. Agents type it in every command and paste it into their instructions, so a short name costs less, the way `gh` or `jq` does, and no common macOS or Linux command is called `by`. The package in `packages/cli` is `@boardyard/cli` (see [the CLI package is named @boardyard/cli until its npm name is chosen](#the-cli-package-is-named-boardyardcli-until-its-npm-name-is-chosen)).

`boardyard` stays the server's binary (`packages/server/package.json`), with `boardyard admin` for the owner on the machine the server runs on. So `by` is the client on an agent's machine and `boardyard` is the server, and a command never means one thing on a laptop and another on the Raspberry Pi. `exec` gives its child the tunnel's URL in `BY_PORT`, because `BOARDYARD_PORT` is already the port the server listens on (see [the server listens on port 80 by default](server.md#the-server-listens-on-port-80-by-default)). In prose `by` is always in backticks, so it can be told apart from the English word and searched for.

**Rejected:** `farm`, the name the specification and the plan first used, because it names what the project is rather than the project, and nothing ties it to boardyard. **Rejected:** `boardyard` for the client, because the server's binary has that name: the server would have to be renamed and `boardyard admin` would have to change, or two different programs would share one name.

## The CLI package is named @boardyard/cli until its npm name is chosen

Status: superseded (#101)

Replaced by [The CLI is published to npm as boardyard](#the-cli-is-published-to-npm-as-boardyard).

The package in `packages/cli` is `@boardyard/cli`, in the scope of the workspace's other packages (`@boardyard/server`, `@boardyard/shared`). Its `package.json` keeps `"private": true`, and `release.yml` only builds and packs it (plan U20), so nothing is published under this name. The name it gets on npm is chosen together with the owner's approval to publish. The candidates are `boardyard` and `@boardyard/cli`, both unpublished on npm on 2026-12-03; `@boardyard/cli` also needs the npm scope `boardyard` (a user or organization of that name), which could not be checked without an npm account. People search for and install the project's name, which speaks for `boardyard`. The owner chooses between them when approving the publication.

**Rejected:** the scoped name the specification and the plan first used, because its npm scope belongs to an unrelated npm account, so the package could never be published under it.

## The CLI is published to npm as boardyard

Status: decided

The owner approved publishing the CLI to npm on 2026-12-08 and chose the name `boardyard`, which was still free: people search for and install the project's name, and it needs no npm organization. The workspace package keeps the name `@boardyard/cli` and `"private": true`, which the `--filter` commands and the Vitest project use; the `cli` job of `release.yml` sets the name and drops `private` in its own checkout before it packs. The job `npm` of `publish-release.yml` publishes the tarball that `release.yml` packed for the tag when the owner publishes the GitHub Release, so a version reaches npm together with its release notes and binaries, after the owner's review, not at the tag. It authenticates with npm's trusted publishing (OIDC), so no npm token is stored in the repository, and npm records provenance (the tag's commit and the publishing workflow). A `0.x` version gets the dist-tag `latest`, because it is the only line there is; a version with a prerelease part gets `next`.

**Rejected:** `@boardyard/cli`, because it needs the npm organization `boardyard` and people install the project's name. **Rejected:** renaming the workspace package to `boardyard`, because every `pnpm --filter @boardyard/cli` command and the Vitest project would change for a name only npm needs. **Rejected:** an `NPM_TOKEN` secret, because it is a long-lived credential that can publish from anywhere, where trusted publishing works only from this workflow. **Rejected:** publishing from `release.yml` at the tag, because the release is still a draft the owner has not reviewed then.

## `--cold` erases data partitions by flashing erased images

Status: decided (#18)

`by run --repeat N --cold` puts the data partitions (`nvs`, `phy`, `fat`, `spiffs`, `littlefs`) back as they were after the first flash before every round, with the flash route the server already has: the CLI reads the partition table from the image, builds one upload with a file of `0xFF` per partition (with the bytes the agent's image writes there laid over it), and flashes it with the round's capture. Round 1 uploads the same partition files with the image cut around them, so it starts from the same state as the later rounds. One upload means one reset, straight into the round's capture; flashing the partitions one by one would boot the firmware between them, and it could write NVS again before the capture starts. Every upload keeps the build's own `flasher_args.json` keys but `flash_files`, so the server's flash encryption check sees the build as it is. The cleanup after the lease erases every partition the table lists anyway, and a server-side flash does not set `tunnel_flashed`, so a cold run still ends with the partial erase.

Each partition is written in full, so every round costs an upload and a flash write as large as the data partitions together, and a run whose upload would exceed the 16 MiB the server accepts (`MAX_FLASH_IMAGE_BYTES`) is refused before anything is leased. That is the price of a state that is certainly the first boot's: invalidating only the start of a file system is not enough for SPIFFS, which repairs one blank block and keeps its files, nor for FAT behind wear levelling, which keeps its state at the end of the partition.

**Rejected:** a new erase route on the server (`POST /leases/:id/erase`), because the flash route already writes any region and a new route would add an operation, its OpenAPI entry and its MCP tool for the same effect. **Rejected:** erasing with esptool through the tunnel, because the tunnel client is not built yet (plan U18) and a flash command through the tunnel turns the cleanup into a full `erase-flash`. **Rejected:** erasing only the first blocks of a file system partition, for the reasons above.

## `acquire` waits 10 minutes in the queue unless `--wait` says otherwise

Status: decided (#18)

When every matching board is busy, `by acquire` and `by run` wait in the queue for the specification's default of 10 minutes ("Queue wait on the CLI side", in [the default parameters](../spec.md#default-parameters-to-be-confirmed)), heartbeating the ticket and showing its position on stderr. `--wait DURATION` sets another limit, `--wait` alone keeps the default (so `--wait --json` reads naturally), and `--wait 0` does not queue: the ticket is cancelled at once and the command exits 4 (`queue_timeout`). `--wait` takes the next argument only when it is a duration, so it may stand before `--json` or the image. There is no unlimited wait: a long one is written as a long duration, such as `--wait 8h`.

**Rejected:** not queueing without `--wait`, because the specification gives the wait a default. **Rejected:** `--wait` alone meaning no limit, because an agent that forgets a duration would hang until its own timeout.

## The config file is refused when it has any permission bit outside 0600

Status: decided (#18)

The specification says the file is `0600`; `by` refuses it, outside Windows, when its mode has a bit outside `0600` (so `0644` and `0700` are refused, `0400` is read), with the client-only error code `config_invalid` (exit 1) and the hint `Run: chmod 600 <path>`. The file is read only when a flag or variable leaves the server or the token missing, so an agent that passes both is never stopped by a file it does not use. It is parsed with `smol-toml` (no dependencies, no native code, so the Bun binary of plan KTD18 stays possible).

**Rejected:** refusing only group and other bits, because an executable token file is a mistake too and the rule should read like the specification. **Rejected:** `invalid_request` for the refusal, because exit 2 means a malformed command line, and the agent's command was fine.

## A signal exits 130 or 143, after the release

Status: decided (#18)

SIGINT and SIGTERM abort the request in flight; `by run` then releases its lease and `by acquire` cancels its ticket (and releases a lease granted meanwhile), each with its own 10 s timeout. A lease request whose answer the signal cut off is sent again with the same `Idempotency-Key`, and what it created is given back, since the server may have created it before the answer was lost. Then `by` exits 128 plus the signal number: 130 for SIGINT, 143 for SIGTERM, as shells report a process killed by the signal. A second signal exits at once. These two codes are not in `EXIT_CODES`, whose codes describe how a command ended, not that it was stopped.

**Rejected:** exit 1 after a signal, because an agent could not tell an interruption from a failure.

## A closed stdout or stderr ends a command as a signal does, with 141

Status: decided (#203)

Agents pipe `by` into `head` and `grep -m1`. When the reader goes away, the failed write (`EPIPE`) aborts the command as SIGINT does, so `by run` and `by exec` release their lease and `by acquire` gives up its ticket, or the lease it got when the write of its ID or of a note failed, since the caller may not know the ID; and `by` exits 141, 128 plus the number of SIGPIPE, which a shell reports for most programs in that place. The results of `by run` and `by exec` say `interrupted: "SIGPIPE"`. A command whose work was done when its last write failed exits 141 too, since its output did not arrive, but a failure keeps its own code. `by exec` stops its command with SIGTERM, because Python and Node.js programs ignore SIGPIPE. A first Ctrl+C after the pipe closed does not count as the second signal, so it does not cut the release short. Any other failed write, such as a full disk, gives leases and tickets back in the same way, but is an error of its own (`internal_error`, exit 1), since nothing chose to stop reading.

**Rejected:** exit 0, because under `set -o pipefail` a run stopped halfway would look complete. **Rejected:** finishing the command without its output, because the board would stay leased for rounds nobody reads. **Rejected:** ignoring a closed stderr, because `by run … 2>&1 | head` closes both. **Rejected:** keeping the lease of a `by acquire` whose stderr alone was closed, because it exits 141, and a script that stops on a non-zero exit would never release it.

## With --json, an error is written to stdout as its error body

Status: decided (#18)

With `--json`, stdout holds exactly one JSON object when the command ends by itself, so an agent can parse it whatever happened: the result, or `{"error": {…}}` when the command failed. The human message goes to stderr in both cases. `by run` prints its own result, which carries the error and the rounds that completed, instead of a bare error body, and turns any failure that is not a boardyard error into `internal_error` so that the result is always printed. After SIGINT or SIGTERM, stdout stays empty except for `by run`, whose result says `interrupted`: no error code describes a signal, and the exit code (130 or 143) already does.

**Rejected:** errors on stderr only, because an agent would have to parse two different streams depending on the exit code. **Rejected:** an error code for signals, because `ERRORS` maps every code to an exit code of `EXIT_CODES`, and a signal's exit code is not one of them.

## A .bin without --offset goes to 0x10000 or 0x0 by its content

Status: decided (#18)

`by flash` and `by run` take a single `.bin` without `--offset` when its content says where it goes: an ESP-IDF application image (byte 0 is `0xE9` and the `esp_app_desc_t` magic follows the image and segment headers at byte 32) to `0x10000`, the factory partition's default offset; a merged image (the bootloader's `0xE9` at `0x0`, or at `0x1000` as on the ESP32, and a partition table entry at `0x8000`) to `0x0`. Anything else needs `--offset`, a bootloader alone included, since it starts with `0xE9` too but goes to `0x1000` on the ESP32 and ESP32-S2 and to `0x0` on the others. This keeps the specification's `by run --chip esp32 fw.bin --capture 10s` working for the common case without guessing for files that could be anything.

**Rejected:** always requiring `--offset`, because the specification's examples have none. **Rejected:** `0x10000` for any file, because a merged image flashed there would leave the board unbootable. **Rejected:** `0x0` for any file starting with `0xE9`, because an ESP32 bootloader written there would too.

## Separate .bin files are uploaded as a synthesized build directory

Status: decided (#140)

`--part OFFSET=FILE` of `by flash` and `by run`, and `parts` of the MCP tool `flash`, send the files as an ESP-IDF build directory that `by` puts together: a `flasher_args.json` whose `flash_files` lists each file at its offset, keeping the other keys of IMAGE's own when there is one. The server already takes build directories with any number of files and checks them (sectors, size, flash encryption, secure boot), so the API does not change and only the files' own bytes are uploaded. One part without IMAGE goes as a plain `.bin`. `by` checks that no two files share a 4 KB erase sector before it sends anything, with the server's constant, so the error names the paths the user typed and no lease is taken for an image the server would refuse.

**Rejected:** merging the files in the client into one image padded with `0xFF`, because a data partition far into the flash (`0x610000`) would upload and write megabytes of erased flash. **Rejected:** a new upload form in the API for a list of offsets and files, because the build directory form already is one.

## A partition table given as a part is found by its entry magic

Status: decided (#140)

`by run --cold` needs the image's partition table. In a build directory it is the `partition-table` entry of `flasher_args.json`; among `--part` files nothing names it, so `by` takes the first file that starts with a partition table entry (magic `0x50AA`), at whatever offset it is written, since a table can be moved from `0x8000` with `CONFIG_PARTITION_TABLE_OFFSET`. Bootloaders and application images start with `0xE9`, and NVS, SPIFFS, FAT and LittleFS images do not in practice start with `0xAA 0x50`, so another kind of file is unlikely to match. A merged image is still read at `0x8000`.

**Rejected:** a flag that names the table (`--partition-table FILE`), because the content already says which file it is.

## The CLI is tested against the real server with the fake driver

Status: decided (#18)

`packages/cli` has `@boardyard/server` as a development dependency, and its tests start the server in-process with the fake driver, a fake USB tree and fake serial ports, as the server's own tests do, then run `main()` against it. The queue, the ticket heartbeats, the capture and the release are then the server's real ones, which a hand-written fake server would only imitate; a test that needs a failure the fake driver cannot produce answers that one request through the injected `fetch`.

**Rejected:** a fake HTTP server in the CLI's tests, because it would have to reimplement the lease engine's behaviour and could drift from it.

## The local tunnel opens a WebSocket per local connection and takes one at a time

Status: decided (#19)

`by attach` and `by exec` listen on `127.0.0.1` and open the lease's tunnel WebSocket only while a local tool is connected, one WebSocket per local connection, closed when the tool disconnects. While a WebSocket is open, the board's output counts as activity on the lease (plan KTD10), so a WebSocket held open with no tool behind it would keep a forgotten `by attach` lease alive for as long as the board prints. Without one, `by attach` watches the lease on `WS /events` instead, so it still exits 5 when the lease ends. A second local connection while one is connected is closed at once, with a note on stderr: the server takes one tunnel per board (plan KTD22), and the specification leaves several readers for later. A tool that connects again after the first disconnected gets a fresh tunnel; when the server has not yet seen the previous one close (`tunnel_in_use`), the pipe retries. `by monitor` holds its WebSocket for as long as it runs, and so keeps the lease while the board prints: it is the reader itself, like a connected tool, and plan KTD10 (with Q4) counts a monitor's traffic as activity in v1; its user document says to stop it when done.

**Rejected:** one WebSocket for the whole `by attach`, because of the activity rule above. **Rejected:** a new local connection taking over from the connected one, because a monitor left running would lose its connection to whichever tool connects next without being told; the server refuses a second tunnel for the same reason.

## `by attach` warns when another client holds the tunnel

Status: decided (#206)

`by attach` reads the lease before it listens. When the board's item says `tunnelConnected`, it prints a warning on stderr before the URL, sets `tunnelInUse` in its `--json` line, and opens the port all the same; `open_tunnel` of `by mcp` answers the same field, since an agent does not see that server's stderr. Without it, the only sign was a note after a tool had connected, while the tool itself failed with an error that blames the board. The port stays useful because the pipe retries `tunnel_in_use`: the other client may be about to leave, and the server can take a moment to see a closed connection. `open_tunnel` does not count a tool on the session's own tunnel, since asking again for an open tunnel's URL is normal. A tunnel that reads as taken is read again 250 ms later before anything is said, because the server counts a client for some milliseconds after it disconnected, and a warning then would send the agent looking for a client that does not exist.

**Rejected:** exiting with `tunnel_in_use`, because an attach started right after another client closed would fail on a connection that is already going away, and the tunnel can be taken after the check anyway. **Rejected:** answering `open_tunnel` with a warning text, because the text would only repeat what the tool's description says of the field; it is said there because [`tools/list` gives no output schemas](#toolslist-of-by-mcp-gives-no-output-schemas).

## `by exec` replaces $BY_PORT in its command's arguments

Status: decided (#19)

`by exec` runs its command without a shell, with `BY_PORT`, `BY_LEASE` and `BY_BOARD` in its environment, and also replaces `$BY_PORT`, `$BY_LEASE`, `$BY_BOARD` and their `${…}` forms in the command's arguments. The specification's `by exec --chip esp32 -- esptool --port $BY_PORT chip-id` cannot work through the environment alone: the agent's shell expands `$BY_PORT` before `by` starts, to nothing. With the replacement, the same command works when `$BY_PORT` is single-quoted, and a URL with options (`'$BY_PORT?timeout=30'`) does too. Only these three names are replaced, and only as whole names (`$BY_PORTS` stays), so other dollar signs reach the command untouched.

**Rejected:** running the command through `sh -c`, because the arguments would then be parsed twice and quoting an argument with spaces or quotes in it would differ from running it directly, and Windows has no `sh`. **Rejected:** the environment variable alone, because the specification's own example would pass an empty port.

## `by exec` exits with its command's code and passes signals on

Status: decided (#19)

`by exec` exits with the code of the command it ran, or 128 plus the signal's number when a signal ended the command, so an agent that wraps `pytest` or esptool in `by exec` reads their result as it would without `by`. The codes of `by` itself apply only when `by` ends the command or cannot run it: 130 or 143 after Ctrl+C or SIGTERM, 5 when the lease ends under the command, 2 when the command cannot be started, and the release's error when the command exited 0 but the lease could not be released. `--json` prints `by exec`'s result, with `exitCode`, `signal` and `error`, for an agent that must tell them apart. On SIGINT or SIGTERM, `by` sends the same signal to the command and starts the release at once, then waits up to 10 s for the command before it kills it: the release must not wait for a command that ignores the signal, and a second Ctrl+C exits `by` at once (plan AE7). A Ctrl+C in a terminal reaches the command too, so it gets SIGINT twice; the command is not put in a process group of its own, because it would then lose the terminal and a monitor could not read the keyboard.

**Rejected:** exit codes of `by` only, with the command's code in `--json`, because an agent would have to parse JSON to learn whether its tests passed. **Rejected:** releasing only after the command has exited, because a command that ignores SIGINT would hold the lease until the 10 s kill, and a second Ctrl+C in between would leave it.

## `acquire --item` takes a selector as comma-separated key=value pairs

Status: decided (#32)

A lease of several boards is asked for with one `--item` per board, each a selector written as `key=value` pairs separated by commas, with the keys of the selector flags without their dashes (`chip`, `family`, `tag`, `interface`, `board`, and a bare `allow-efuse-writable`): `by acquire --item chip=esp32c6 --item chip=esp32c6,tag=psram`. `tag` repeats inside an item as `--tag` does on the command line. `--item` is refused together with the selector flags, so it is clear which board a flag belongs to. One `--item` is sent as a plain `selector`, so it is the same request as the flags. Only `acquire` takes `--item`: `run` and `exec` flash and open one board.

**Rejected:** JSON selectors (`--item '{"chip":"esp32c6"}'`), because they need quoting in every shell for the common case. **Rejected:** positional groups of the selector flags separated by `--and`, because the order of flags would then matter and errors could not name the item.

## `acquire --until` takes a time with its zone or a duration counted on the client

Status: decided (#161)

`by acquire --until TIME` and the `until` of the MCP tool `acquire` ask for a long lease. TIME is an ISO 8601 time with its zone (`Z` or an offset), sent in UTC, or a duration from now with the units of the other duration flags plus days (`4h`, `2d`), its unit required, since a bare `0800` is more likely meant as a clock time than as seconds, which the client turns into a time on its own clock, rounded down to the second so that a duration of exactly the farm's maximum is not past it, and sends as `until`. A client clock ahead of the farm's can still make such a duration too long; that is the cost of keeping the API absolute. The API keeps taking only an absolute `until`, so the server's checks and refusals stay as they are, and a resent request with the same `Idempotency-Key` carries the same body. A long lease is an `acquire` option only: `run` and `exec` release their lease when they end, so an end time means nothing there.

**Rejected:** a duration sent to the server (`"until": "4h"` or a new field), because it changes the API for something the client can compute, and a retry would then move the end. **Rejected:** a time without a zone read in the machine's time zone, because the same command would then mean another time on another machine or in CI. **Rejected:** a separate `--long` flag beside `--until`, because the API ties `mode` `long` and `until` together, so the one flag says both. **Rejected:** another name, such as `--end` or `--for`, to keep apart the `--until PATTERN` of `by log`, because `until` is the API's field and the name agents find in the lease they get back, and the two commands never share a command line.

## `by mcp` answers every failure with the API's error body in a tool result

Status: decided (#33)

A failed tool call of `by mcp` is a tool result with `isError: true` whose text is the API's error body, `{"error": {"code", "message", "reason", "retryable", "hint", "details"}}`, also for arguments that do not match the tool's schema (`invalid_request`, with the issues in `details.issues`) and for an unknown tool. An agent then reads one shape for every failure, the same one the API and `by --json` give, and `retryable` tells it whether to try again, which plan R22 asks for. To check arguments itself, `by mcp` uses the low-level `Server` of the v2 SDK (`@modelcontextprotocol/server`, plan KTD18) with its own `tools/list` and `tools/call` handlers, and lists the JSON Schemas it generates from the tools' zod schemas with `z.toJSONSchema`.

**Rejected:** the SDK's `McpServer.registerTool`, because it checks the arguments before the tool runs and answers a mismatch with its own text (`Input validation error: …`), which has no code and no `retryable`. **Rejected:** JSON-RPC errors for failures, because MCP keeps those for protocol errors and hosts show them to the model differently or not at all.

## `acquire` in `by mcp` waits 30 seconds by default, at most 300, then returns the ticket

Status: decided (#33)

The MCP tool `acquire` waits up to `wait` seconds for a busy board (30 by default, 0 to 300) and then answers with the ticket instead of failing; `wait_ticket` waits again. The server keeps heartbeating that ticket while the agent keeps calling tools (plan KTD19), so nothing is lost between calls. Many busy moments are short, so a short wait inside the call saves the agent a second call, and the limit keeps one call well under the timeouts MCP hosts put on tool calls.

**Rejected:** the CLI's 10-minute default, because one tool call would block the agent that long and many hosts end a call sooner. **Rejected:** giving the ticket up when the wait runs out, as `by acquire` does, because an agent can do other work and come back, which a CLI process cannot.

## `read_serial` reads from the cursor the agent passes, from the start of the log without one

Status: decided (#33)

`read_serial` keeps no position of its own: the agent passes `since`, a cursor (`logCursor` of every operation, or `log.cursor` of the previous read) or a time, and without it the read starts at the beginning of the lease's log, as `GET /leases/:id/log` does. The specification's "the buffer since the last read" is reached by passing the last read's cursor; plan KTD19 asks for an explicit cursor. `untilPattern` requires `since`, because a pattern searched from the start of the log would match output from before the operation the agent waits after (a `ready` of the previous boot) and report success at once. The arguments are named in camelCase like the API's fields (`untilPattern`, `maxBytes`), not `until_pattern` as plan KTD19 writes it. A cursor that only the agent holds survives a restart of `by mcp`, and two agents, or an agent and its sub-agent, reading the same lease never move each other's position. `maxBytes` (8192 by default) bounds every answer, so an agent that forgets `since` gets the first 8 KiB and `truncated`, not the whole log. To see the end of the log it passes `tail` instead ([the decision](api.md#the-newest-log-lines-and-events-are-asked-for-by-name)).

**Rejected:** a last-read position per lease and board kept in the `by mcp` process, because it is hidden state that a restart loses and that two readers would share.

## `write_serial` sends through a short tunnel connection

Status: decided (#33)

The API has no route that writes to a board's serial port; the tunnel is the only way to the board's input. `write_serial` opens the board's tunnel WebSocket, sends the bytes as RFC2217 data, and closes it at once, without any Telnet negotiation or COM-PORT-OPTION command, so the baud rate and the DTR and RTS lines stay as they are. Holding the connection between writes would count the board's output as activity on the lease for as long as it stays open (plan KTD10), which would keep a forgotten lease alive while the board prints. While a tool is connected to the board's local tunnel, the server refuses the second connection (`tunnel_in_use`), and `write_serial` passes that on.

**Rejected:** a new route `POST /leases/:id/serial`, because it would add an operation, its OpenAPI entry, a CLI command and its parity rows for something the tunnel already does. **Rejected:** one tunnel connection held for the session's writes, because of the activity rule above.

## `by mcp` gives its tickets back on exit but leaves granted leases to their idle timeout

Status: decided (#33)

When `by mcp` ends (stdin closed, SIGINT or SIGTERM, or stdout or stderr closed), it cancels the tickets still waiting in the queue and closes its local tunnels, and leaves every lease to its `idleTimeout`, as plan KTD19 says, including a lease granted to one of its tickets that no call has claimed yet. The agent knows that ticket's ID, so a `by mcp` started again finds the lease with `wait_ticket` (or `list_my_leases`) within the `idleTimeout`; after it, the server ends the lease on its own. A call still running at the exit is stopped, and an `acquire` that was waiting cancels its ticket and releases a lease granted meanwhile, since the agent never got that answer.

**Rejected:** releasing every lease on exit, because an MCP host restarts its servers (an update, a reconnect) and the agent would lose its board in the middle of a task. **Rejected:** releasing a granted, unclaimed lease on exit as `by acquire` does when it gives up, because the agent can still claim it through the ticket.

## Parity counts the command or tool that gives the agent an operation's answer or effect

Status: decided (#34)

`test/e2e/parity.test.ts` (plan U34) holds one row per agent operation, `SURFACES`, naming the `by` commands and `by mcp` tools through which an agent gets that operation's answer or its effect, or the reason a surface leaves it out. A command that sends a request only for its own bookkeeping does not count: `by attach` reads the lease before it listens, and `by release` lists the caller's leases to find one released earlier, yet neither gives the agent a lease or a list, so `getLease` and `listLeases` are excluded from the CLI with a reason. Ticket heartbeats and cancels count for `by acquire`, `run` and `exec`, since keeping the ticket in the queue and leaving none behind is what the agent asked of them. In `by mcp` both are excluded: the session heartbeats on its own, and no tool cancels a ticket, since `acquire` cancels its own only when its call is cancelled and a ticket it returned stays queued until `wait_ticket` gets its lease, `by mcp` exits, or the agent stops calling tools for the request's `idleTimeout`. The rows are written by hand in the test rather than declared on each command and tool, so a reviewer reads every exclusion and its reason in one place.

A `cancel_ticket` tool would close that gap and is left for later. The CLI leaves listing and reading leases, `renew` outside `by exec`, past events and a board's lease history to `by mcp` (reading the session log came later, with [`by log`](#by-log-reads-the-session-log-as-read_serial-does-and-writing-stays-the-tunnels)); `docs/guides/agent-instructions.md` lists what `by` offers instead. The specification's command table has none of them, and an agent that needs them registers `by mcp`.

**Rejected:** counting every request a command sends, because the test would then pass while an agent could not list its leases with `by`. **Rejected:** an `operations` field on `Command` and `Tool` checked against the requests each one sends, because those requests depend on arguments and server answers (a waiting `acquire`, a `--cold` run), so the field could only be checked by running every command and tool against a farm. **Rejected:** adding `by leases`, `by renew` and `by log` in this change, because plan U34 is the instructions and the tests; the exclusions mark where they would go.

## `by log` reads the session log as `read_serial` does, and writing stays the tunnel's

Status: decided (#149)

`by log LEASE` gives the CLI the `readLog` operation, which until then only `read_serial` of `by mcp` had: a script that had to wait for a line from the board ("wait for `READY`", "wait for `DONE`") opened the tunnel itself and wrote its own read loop, for example with pySerial on `$BY_PORT` inside `by exec`. Both surfaces call one function, `readSerial` of `packages/cli/src/serial-log.ts`, so they take the same limits (`--max-bytes` 8192 by default, at most 1048576; `--timeout` 10 s by default, at most 300 s) and the same rules: no position is kept between calls ([`read_serial` reads from the cursor the agent passes](#read_serial-reads-from-the-cursor-the-agent-passes-from-the-start-of-the-log-without-one)), `--until` needs `--since`, and `--json` returns `read_serial`'s result, `{log, matched}`. Because it reads the server's log and not the tunnel, it works while a tool holds the board's port, also inside `by exec` next to that tool. A `--until` that does not match before the timeout ([not the byte limit](#a-wait-for-a-pattern-ends-at-its-timeout-and-the-byte-limit-bounds-only-what-is-returned)) exits 1, after the read is printed, so `by log … --until READY && next-step` reads as a script expects; the read with `--json` still says `matched: false`.

**Rejected:** an expect/send language in `by run` (`--on 'READY=@burst.bin'`), because sending bytes at the right moment is what a serial library on the tunnel already does, in the language the project's tests are written in, and a language of `by`'s own would grow without end; writing to the board stays the tunnel's job, and `write_serial` stays in `by mcp` only. **Rejected:** a larger default byte limit for `by log` than for `read_serial`, because the same flags would then return different reads on the two surfaces, and an agent running `by log` floods its context just as one calling `read_serial` would. **Rejected:** a timeout without a cap, because a wait beyond 300 s is a loop of `by log` calls from the cursor the previous one printed, which also shows the agent progress.

## The boardyard skill sends the agent to `by guide`

Status: decided (#126)

The skill an agent installs, `skills/boardyard/SKILL.md`, which `by skill install` writes to `~/.claude/skills/boardyard/SKILL.md` or the directory `--dir` names, holds a description and a short body that tells the agent to run `by guide`. `by guide` prints the agent instructions built into the installed `by` (`GUIDE` in `packages/cli/src/guide.ts`, the section of `docs/guides/agent-instructions.md` word for word). What an agent can do is decided by its `by`: the commands, flags and tools it has. The instructions therefore travel with `by`, and updating the npm package or the binary updates them, while the skill stays the same file unless its description changes. `by guide` and `by skill install` need no server and no token, so they work before `by` is pointed at a farm.

`by skill install` is run on purpose: it writes into one agent's directory, Claude Code's unless `--dir` says otherwise, and replaces a `SKILL.md` it did not write only with `--force`, since that file may be a copy someone edited. It knows its own skill by the last line, `SKILL_MARKER` (`` <!-- boardyard skill, written by `by skill install`, which replaces this file with the skill of the by it comes with. --> ``), so a skill from an older `by`, whose description differs, is updated without `--force`. It never writes through a symbolic link at `boardyard/` or `SKILL.md`, which may lead into a checkout of this repository or a dotfiles repository. The refusals exit 2 (`invalid_request`), like `--out` naming a directory `by run` cannot use: the command needs another flag to go on, and no error code of `ERRORS` describes a local file.

**Rejected:** the farm serving the instructions, because the server supports older clients (from `clients.min`) and is updated before them ([the client range](api.md#the-client-range-ends-at-the-servers-minor)), so it would describe commands and flags the agent's `by` does not have yet. What a farm has (boards, chips, tags) already comes from `by boards --json`. **Rejected:** the first run of any `by` command writing the skill, because `by` cannot know which agent the user runs or where its skills live, and writing into an agent's configuration unasked surprises the user. **Rejected:** a skill that points at this repository's copy of the instructions, because the agent's project has no checkout of boardyard, and a link to GitHub gives the instructions of `main`, not of the installed `by`. **Rejected:** recognising an older skill by its body alone, because a future body change would then need `--force` too. **Rejected:** reading the Markdown files at run time, because the npm package is one bundled file and the standalone binaries carry no files beside them; the text is a string constant, which the parity test keeps equal to the guide.

## `by login` signs in through the browser and asks only in a terminal

Status: decided

`by login [SERVER]` gets a token through the farm's sign-in in the browser ([the auth decision](auth.md#a-client-signs-in-through-the-browser-with-the-device-authorization-flow)), and `by logout` gives it back: the names `gh`, `npm` and `docker` use, which a user tries first. `by login` is the one exception to the rule that `by` never prompts (plan R23, which is about agents): it asks for the server's address when nothing gives one, and offers Enter to open the browser, but only when stdin and stderr are a terminal and `--json` is not given. Everywhere else it prints the address and the code on stderr, takes `boardyard.local` for the server, and polls at once, so a script or an agent gets no question that would hang it. Polling starts right after the code is shown, with Enter beside it, so the owner can approve on another device without anyone pressing Enter.

**Rejected:** `by auth login`, because `by` has no other `auth` commands and the short name is what users type. **Rejected:** prompting regardless of the terminal, because an agent running `by login` would hang on the question. **Rejected:** opening the browser without asking, because over SSH it would open on the wrong screen, or not at all.

## The config file's token goes only to the farm at the file's address

Status: superseded

Replaced by [The config file's token goes to every command's server only when it is the token's farm](#the-config-files-token-goes-to-every-commands-server-only-when-it-is-the-tokens-farm).

One config file holds one farm. "The same farm" is the same server address once `serverUrl` normalized it (scheme, host in lower case, port without the default, path), compared literally. Only then does `by login` send the file's token, which the sign-in replaces, and only then does `by logout` send it: with another `--server` or `BOARDYARD_SERVER`, `by logout` exits 2 and sends nothing, since an `unauthorized` from another server would otherwise remove a valid token from the file. The price is that the same farm under another address (`boardyard.local` and its IP address) counts as another farm: `by login` then makes a new token, and says that the file named another server whose token may still be valid. A looser comparison could send the token to a server that is not its farm.

Later: a farm identifier in `GET /api/version`, which would recognize the same farm under another address; and the same protection in every other command, which today sends the file's token to any `--server`, because `resolveSettings` takes the server and the token from independent sources.

**Rejected:** comparing host names after resolving them, because two names of one address may be two farms behind a proxy, and resolving takes time on every command. **Rejected:** sending the file's token wherever `by login` points, because it would hand the token to whatever server answers there.

## `by mcp` reads the file's token again after `unauthorized`

Status: decided

`by mcp` runs as long as the agent's session, and a `by login` meanwhile replaces the token it read at its start; the old key is refused at once and its WebSockets close with `4401`. When its token came from the config file, `by mcp` reads the file again after an `unauthorized`, and when the token there is another one, takes it and sends that one HTTP request once more; an event stream or a tunnel closed with `4401` reconnects with it. Every request refused for the old key is sent again, not only the first: a refusal of what was sent before the client took the new token counts as a new token, so parallel tool calls, a tunnel and its lease watch all recover. It never repeats a whole tool: a tool of several requests, such as an `acquire` that created a ticket and then waits, finishes only the step that failed, so it never leases twice. Sending the request again is safe even for routes with `resend: "never"` (power, flash), because the server refuses a token before anything happens: in `scopeMiddleware`, before the handler, or in the lease engine's `tokenOwnerCheck`, before a lease or ticket exists. A tunnel that `open_tunnel` opened reconnects on the same local port, since the lease belongs to the name, which the new key has; `esptool` on the other side sees a short gap, as on any reconnect. `by run` and `by exec` keep their token in memory and do not read the file, so their tunnel ends as before. With a token from `BOARDYARD_TOKEN` or `--token`, `by mcp` has to be restarted, which the agent instructions say.

**Rejected:** reading the file before every request, because it costs a file read per request for a change that happens once in weeks. **Rejected:** repeating the whole tool call, because its earlier steps already happened. **Rejected:** watching the file for changes, because the `unauthorized` answer already says when to look.

## The config file's token goes to every command's server only when it is the token's farm

Status: decided

Every command, not only `by login` and `by logout`, sends the config file's token only to the file's farm: the file's address, normalized by `serverUrl` and compared literally, or another address whose server proves the farm ID saved in the file. Until now the other commands sent it to whatever `--server` or `BOARDYARD_SERVER` named, because `resolveSettings` takes the server and the token from independent sources; an agent talked into `by boards --server attacker.example` would have handed the token over. `main` now gives the client no token for another address and, when the file has `farm`, sends a challenge with the version check; the token goes along only when the answer proves the file's farm ([the auth decision](auth.md#the-farm-proves-who-it-is-with-its-own-key)). The farm ID comes from `by login`, which saves the ID the farm proved at the address the user chose, and from the web UI's command for a new token. A file without it keeps the old rule: its address only. `--token` and `BOARDYARD_TOKEN` are not checked, since whoever sets them names the token for that server.

**Rejected:** a farm ID the server only states, because any server can repeat it: the check would cost nothing to an impostor and would turn the literal match into a leak. **Rejected:** refusing another address outright (exit 2, as `by logout` did), because the same farm under its IP address is the common case on a LAN where `.local` names do not resolve. **Rejected:** asking the farm to prove it holds the token, because it would need a route that tests token hashes, where a key of its own proves the farm once for every token.


## `by` sends its requests over node:http and sets the deadline for the answer itself

Status: decided (#160)

`by` sent its requests with the runtime's `fetch`. Node's `fetch` (undici) gives up after 300 s without an answer's headers, and Bun's `fetch`, which the compiled `by` binary uses, after 300 s too, while `POST /leases/:id/flash` and `POST /leases/:id/reset` with a capture answer only after the capture ends, up to 10 minutes later. A `--capture 300s` failed as `could not be reached: Headers Timeout Error`, with the hint to check the server address. `Client` now sends through `httpFetch` (`packages/cli/src/http.ts`), `fetch` semantics over `node:http` and `node:https`, which wait without a limit on both runtimes, and sets the deadline itself: 300 s plus the time a call adds, the capture's duration for a flash or reset, and for a flash the time to write the image uncompressed at the esp driver's 460800 baud, which the client knows from the image's size. `httpFetch` follows no redirect: a 3xx answer is reported as `server_unreachable` naming the address it points to, with a hint that has an agent ask its user to set it (the agent instructions forbid an address from a tool's output), because the WebSockets of the tunnel and the event stream (`ws`) do not follow redirects either, so a farm reached only through one never fully worked. An answer that does not come by then is the client-only error `server_timeout` (exit 1), whose hint says the server may still be carrying the request out, not `server_unreachable`.

**Rejected:** passing an undici `Agent` with longer `headersTimeout` and `bodyTimeout` to Node's `fetch`, because Node's built-in undici refuses an `Agent` of the `undici` package of another major version (`invalid onRequestStart method`), the `undici` package's own `fetch` sends a global `FormData` as the text `[object FormData]`, and the built-in `Agent` class is reachable only through the global dispatcher's internals, which differ between Node 24 and 26; none of it applies to Bun. **Rejected:** Bun's `timeout: false` for the binary alone, because it leaves Node, and the npm package, with the bug. **Rejected:** the server's own flash and reset deadlines as the client's, because they depend on the image's size and are four times longer for a simulated board; adding the capture to the 300 s that every answer had keeps every flash that worked before working with any capture.

## `by mcp` cuts a capture to `maxBytes` itself, by reading its start again

Status: decided (#204)

`flash`, `reset` and `power` of `by mcp` returned everything the board printed during `capture`, half a million characters for 3 s of firmware that prints without a pause, although `read_serial` was bounded so that a chatty board never floods the agent's context. The three tools now take `maxBytes`, 8192 by default as in `read_serial`, and keep the start of the capture, where the boot is. The limit belongs to the tools and not to the API: `by run`, `by flash` and `--out` want the whole capture, and only a tool's answer lands in a context. A cursor is opaque and only the server can make one, so `by mcp` reads the log again from the capture's start with `limit`, which gives the cut and the cursor to continue from in one answer. It costs a second request, only for a capture over the limit. A failure of that request does not fail the call, since the board has been flashed or reset: an agent told otherwise would flash again. For the same reason it has 10 s, not the 300 s of other requests, before an agent's MCP client gives up on the call. The log is then cut in `by`, with the capture's start as the cursor, which repeats output instead of skipping it.

Bytes alone do not bound the answer: each line is an object with its time and direction, about 80 characters around the text, so 8192 empty lines made 650,000 characters. The entries of a capture and of `read_serial` are therefore also held to 4 characters of JSON per byte of `maxBytes`, which ordinary logs stay under or, with colour codes, barely pass, and the read is cut the same way, by a lower `limit`. `by log` keeps to bytes, since it prints the text alone.

**Rejected:** a `maxBytes` field in the flash, reset and power requests of the API, because their schemas are strict, so a `by mcp` with it would get `invalid_request` for every capture from a server of the same minor without it, which [the client range](api.md#the-client-range-ends-at-the-servers-minor) says it may talk to. **Rejected:** counting the JSON of the entries in `maxBytes` itself, because `maxBytes` of `read_serial` has meant the board's bytes since it exists, and an ordinary log would shrink to about a third. **Rejected:** keeping the end of the capture, because the reset reason, the bootloader's lines and the first error are at its start, and the end is one `read_serial` away.

## `tools/list` of `by mcp` gives no output schemas

Status: decided (#204)

The 16 tools took 208 KB in `tools/list`, 183 KB of them output schemas, because each lease and board answer repeats the whole schema of a lease or a board. MCP leaves `outputSchema` optional, and a client that passes it on to the model puts all of it into the agent's context for the whole session. The answers are JSON with the API's field names, and the descriptions say what an agent must know of them, so the list now gives names, descriptions, input schemas and annotations, about 25 KB. `structuredContent` stays in every answer. A tool still declares its output schema in the code: it types the tool's function, and the test clients check every successful answer against it, over stdio and in the end-to-end suite too.

**Rejected:** shorter output schemas, because they are 127 KB without their descriptions and 73 KB without any constraint either, still three times the rest of the list. **Rejected:** output schemas for the small answers only, because the tools whose answers need explaining are the large ones, and a list that is half typed tells a client nothing it can rely on.

## A wait for a pattern ends at its timeout, and the byte limit bounds only what is returned

Status: decided (#205)

`by log --until` and `untilPattern` of `read_serial` search the log until the pattern matches or the timeout passes, and return the newest `--max-bytes` (`maxBytes`) of what they read, which `by mcp` also holds to [the size of its JSON](#by-mcp-cuts-a-capture-to-maxbytes-itself-by-reading-its-start-again), with `log.omitted` true when some of it was dropped. Before, the byte limit ended the search too: on a board that prints a lot, a wait of 5 s gave up in under a second, and the caller had to write the loop the command exists to replace. The limit protects the agent's context, and what is returned is all that reaches it. The log is searched at least 8192 bytes at a time, whatever the limit is, so a small limit neither slows the search below the board's output nor hides a match in a line longer than it. When the output after the match would push it out of the answer, the last read is made again so that no more output of the board follows the match, and the cursor continues there, so a caller that continues from it misses nothing the board printed after the matching line. The matching line has the first claim on the limit, and of a longer one the part with the match is returned, because a caller that waits for `READY|panic` needs to see which came. The rest of such a line is the one thing the board printed from the match on that the cursor passes without showing it; `omitted` says so, and the same call with a larger limit returns it. More than 8192 bytes at a time would make a pattern such as `.*READY` slow on raw output without line endings, because its time grows with the square of the text.

**Rejected:** searching in pieces of the byte limit, because a limit of 40 bytes then searched about 14 kB/s on localhost, hardly more than a board prints at 115200 baud. **Rejected:** returning the end of each entry in the log from the server, which would save the repeated reads, because every read of every client would carry it for a case that costs a few requests. **Rejected:** a separate exit code for the byte limit, because the caller would still have to write the loop. **Rejected:** searching in the server, because a regular expression from a client could block the process that records every board.

## A connection has 10 s to be made, apart from the wait for the answer

Status: decided (#229)

The only limit on a request was [the one for its whole answer](#by-sends-its-requests-over-nodehttp-and-sets-the-deadline-for-the-answer-itself), 300 s, so a connection to an address that drops packets waited for the operating system: about 75 s on macOS, three times for a request that is safe to resend, 227 s of silence in all. An agent takes that for a hang, or its own time limit ends the command before the reason is printed. A new connection now has 10 s, counted over the name's lookup, TCP and TLS, and fails as `server_unreachable`; nothing else is cut short, so a slow link or a long capture works as before. `by` also writes a line to stderr before it sends a request again, whatever failed, so the first sign comes after 10 s and the error after about 31 s. Requests in the background (the renewals of `by exec`, the ticket heartbeats of `by mcp`) write none, because an outage would put two lines a round into the output an agent reads. A release or cancel at the end of a command keeps its limit of 10 s in all, so without a connection it still ends as `server_timeout`: its hint, to release again or let the idle timeout end the lease, is what helps there, and a longer limit would hold up the exit after Ctrl+C. A WebSocket of the event stream or a tunnel has the same 10 s to open, and then the usual reconnect follows. There the limit includes the answer to the upgrade, because Bun's `ws`, which the `by` binaries use, does not say when the connection is made; the server answers an upgrade at once.

**Rejected:** a shorter limit for the whole answer, because a flash or a capture needs the time. **Rejected:** trying an address that does not answer only once, because a network that drops connections for a moment is what the repeats are for. **Rejected:** the option `handshakeTimeout` of `ws`, because Bun's `ws` ignores it.
