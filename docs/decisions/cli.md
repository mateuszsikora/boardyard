# Agent CLI decisions

Decisions about the agent's command line, the `by` CLI and its `by mcp` subcommand in `packages/cli` (plan KTD1, plan U17, plan U18, plan U33). What the CLI does will be in the CLI's feature documents, written with its code.

## The agent CLI is called by

Status: decided (#44)

The CLI that agents and people run on their own machines is the binary `by`, short for boardyard: `by boards`, `by run --chip esp32c6 fw.bin --capture 10s`, `by exec --chip esp32 -- esptool --port $BY_PORT chip-id`, and `by mcp` for the MCP server. Agents type it in every command and paste it into their instructions, so a short name costs less, the way `gh` or `jq` does, and no common macOS or Linux command is called `by`. The npm package stays `@kolektiv/boardyard`, so the project's name is what people search for and install.

`boardyard` stays the server's binary (`packages/server/package.json`), with `boardyard admin` for the owner on the machine the server runs on. So `by` is the client on an agent's machine and `boardyard` is the server, and a command never means one thing on a laptop and another on the Raspberry Pi. `exec` gives its child the tunnel's URL in `BY_PORT`, because `BOARDYARD_PORT` is already the port the server listens on (see [the server listens on port 80 by default](server.md#the-server-listens-on-port-80-by-default)). In prose `by` is always in backticks, so it can be told apart from the English word and searched for.

**Rejected:** `farm`, the name the specification and the plan first used, because it names what the project is rather than the project, and nothing ties it to boardyard. **Rejected:** `boardyard` for the client, because the server's binary has that name: the server would have to be renamed and `boardyard admin` would have to change, or two different programs would share one name.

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

## With --json, an error is written to stdout as its error body

Status: decided (#18)

With `--json`, stdout holds exactly one JSON object when the command ends by itself, so an agent can parse it whatever happened: the result, or `{"error": {…}}` when the command failed. The human message goes to stderr in both cases. `by run` prints its own result, which carries the error and the rounds that completed, instead of a bare error body, and turns any failure that is not a boardyard error into `internal_error` so that the result is always printed. After SIGINT or SIGTERM, stdout stays empty except for `by run`, whose result says `interrupted`: no error code describes a signal, and the exit code (130 or 143) already does.

**Rejected:** errors on stderr only, because an agent would have to parse two different streams depending on the exit code. **Rejected:** an error code for signals, because `ERRORS` maps every code to an exit code of `EXIT_CODES`, and a signal's exit code is not one of them.

## A .bin without --offset goes to 0x10000 or 0x0 by its content

Status: decided (#18)

`by flash` and `by run` take a single `.bin` without `--offset` when its content says where it goes: an ESP-IDF application image (byte 0 is `0xE9` and the `esp_app_desc_t` magic follows the image and segment headers at byte 32) to `0x10000`, the factory partition's default offset; a merged image (the bootloader's `0xE9` at `0x0`, or at `0x1000` as on the ESP32, and a partition table entry at `0x8000`) to `0x0`. Anything else needs `--offset`, a bootloader alone included, since it starts with `0xE9` too but goes to `0x1000` on the ESP32 and ESP32-S2 and to `0x0` on the others. This keeps the specification's `by run --chip esp32 fw.bin --capture 10s` working for the common case without guessing for files that could be anything.

**Rejected:** always requiring `--offset`, because the specification's examples have none. **Rejected:** `0x10000` for any file, because a merged image flashed there would leave the board unbootable. **Rejected:** `0x0` for any file starting with `0xE9`, because an ESP32 bootloader written there would too.

## The CLI is tested against the real server with the fake driver

Status: decided (#18)

`packages/cli` has `@boardyard/server` as a development dependency, and its tests start the server in-process with the fake driver, a fake USB tree and fake serial ports, as the server's own tests do, then run `main()` against it. The queue, the ticket heartbeats, the capture and the release are then the server's real ones, which a hand-written fake server would only imitate; a test that needs a failure the fake driver cannot produce answers that one request through the injected `fetch`.

**Rejected:** a fake HTTP server in the CLI's tests, because it would have to reimplement the lease engine's behaviour and could drift from it.
