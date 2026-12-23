# boardyard

A zero-configuration farm of ESP dev boards on a Raspberry Pi. Plug boards into a USB hub on the Pi, and agents (and the people they work for) on the local network can lease a board, flash it, and talk to its serial port through an RFC2217 tunnel, as if it were plugged into their own machine.

It is built for AI coding agents and test scripts first: the `by` CLI and its MCP server cover leasing, flashing and serial access, every command that returns data answers in JSON with `--json`, and nothing ever prompts. A web UI lets the owner run the farm.

> [!NOTE]
> Versions before 1.0 are prereleases. The checks on real boards that close each milestone, M1 to M3, are in [the hardware checklist](docs/guides/hardware-checklist.md#results).

## What it does

- **No board configuration.** The server finds boards as they are plugged in, detects the chip and its interfaces (UART bridge, USB-Serial/JTAG, USB CDC), and follows native USB boards across the re-enumeration of every reset ([boards](docs/features/boards-user.md)). Any ESP32 works; the ESP32, ESP32-S3, ESP32-C3 and ESP32-C6 also have an idle firmware and are tested.
- **Leases with a queue.** An agent asks for a board by chip, tags or interface; it gets one now or waits in a queue. A lease ends when it is released, after a period without activity, or at its maximum duration, so a crashed agent does not block a board; a long lease, for soak tests, ends at the time it was given and is requested through the HTTP API ([leases](docs/features/leases-user.md)).
- **Native-feeling serial.** `by attach` opens `rfc2217://localhost:<port>` for esptool, idf.py or a serial monitor; the server also flashes images itself and keeps a log of each session's serial output ([the tunnel](docs/features/tunnel-user.md), [serial logs](docs/features/serial-logs-user.md)).
- **Clean boards between leases.** After every lease the farm erases the flash the agent used, checks the eFuses and puts an idle firmware back (unless the owner set the board to reset only), so the next agent starts from a known board; a board whose eFuses changed unexpectedly is kept out of the pool ([cleanup](docs/features/cleanup-user.md)).
- **Power cycle** of a leased board, emulated with a reset (see [Hardware](#hardware) and [power control](docs/features/power-user.md)).
- **One owner, tokens for agents.** The owner creates API tokens in the web UI; every route but a few public ones (the health check, the version, first run and sign-in) needs a token or the owner's session ([authentication](docs/features/auth-user.md)).
- **Simulated boards** through esp32sim (installed separately), for tests without hardware ([simulated boards](docs/features/sim-boards-user.md)).

The farm is one Docker container on the Pi, with SQLite on a data volume. It is meant for a local network, not for exposure to the internet.

```
 agent machine                              Raspberry Pi                     USB hub
┌───────────────────────────┐   HTTP +    ┌──────────────────────────┐     ┌──────────┐
│ by run / by exec / by mcp │  WebSocket  │ boardyard (Docker)       │ USB │ ESP32    │
│ esptool ─► rfc2217://     ├────────────►│ leases · queue · flashing├────►│ ESP32-S3 │
│            localhost:port │             │ serial logs · cleanup    │     │ ESP32-C3 │
└───────────────────────────┘             │ web UI                   │     │ …        │
                                          └──────────────────────────┘     └──────────┘
```

## Quick start

[Getting started](docs/guides/getting-started.md) walks through every step below, from an empty Raspberry Pi to an agent that uses the farm.

### Run the farm

On a Raspberry Pi 4 (or another 64-bit Linux host) with Docker and its Compose plugin:

1. Name the host `boardyard`, so the farm is reachable as `boardyard.local` (with Avahi, as Raspberry Pi OS has).
2. Download `docker-compose.yml` from a GitHub Release, check it against the release's `SHA256SUMS` as [the install guide](docs/guides/install.md#installing) shows, and start it with `docker compose up -d`.
3. Open `http://boardyard.local` and create the owner account.
4. Plug in boards.

The [install guide](docs/guides/install.md) has the details, including two host services (ModemManager and brltty) that must not claim the serial ports.

### Use it from an agent or a script

Install `by` of the farm's version with `npm install -g boardyard@<version>` (Node.js 24 or later), or take the standalone binary for Linux, macOS or Windows from the release. Point `by` at the farm: in the web UI, **Tokens**, **New token** creates a token and shows a command that saves it, with the farm's address, in `~/.config/boardyard/config.toml`; run that command on your machine (on Windows, set `BOARDYARD_SERVER` and `BOARDYARD_TOKEN` instead). Then:

```bash
by boards                                              # what is plugged in, and what is free
by run --chip esp32 build/ --capture 10s               # lease, flash, print the boot output, release
by exec --chip esp32 -- esptool --port '$BY_PORT' chip-id   # your own command against the board's port
```

For an agent, register the MCP server, for example with Claude Code:

```bash
claude mcp add boardyard -- by mcp
```

and give it [the agent instructions](docs/guides/agent-instructions.md): `by skill install` installs a skill that tells the agent to run `by guide`, which prints the instructions of the installed `by`; or paste them into its `CLAUDE.md` or `AGENTS.md`.

## Hardware

The reference farm is a Raspberry Pi 4 with Raspberry Pi OS Lite 64-bit and a TP-Link UH720 hub. The image is built for `linux/arm64` and `linux/amd64`. The UH720 switches only the data lines of a port, not its power, so a power cycle is emulated with a reset; v1 has no backend that switches a port's power ([the plan](docs/plan.md), KTD14). Nothing is soldered or wired to the boards' pins.

## Documentation

- [Specification](docs/spec.md): what boardyard is for and what v1 does, and how it compares with labgrid, Jumpstarter and PlatformIO Remote.
- [Getting started](docs/guides/getting-started.md): from an empty Raspberry Pi to an agent that uses the farm, step by step; start here.
- [Install guide](docs/guides/install.md): running the farm as a Docker container on a Raspberry Pi, updating it, and what the image contains.
- [Host setup](docs/guides/host-setup.md): optional hardening of the Raspberry Pi (watchdog, `/data` on an SSD, read-only root), and patched usb-serial drivers for boards on a CH340 at high baud rates.
- [The `by` CLI](docs/features/cli-user.md) and [the MCP server](docs/features/mcp-user.md): what agents and scripts use.
- [Agent instructions](docs/guides/agent-instructions.md): what an agent using the farm should know, which `by guide` prints and `by skill install` makes a skill of, or to paste into its `CLAUDE.md`.
- [Features](docs/features/README.md): a user document and a technical document for each feature.
- [Plan](docs/plan.md): how v1 is built, unit by unit.
- [Hardware checklist](docs/guides/hardware-checklist.md): the checks on real boards that close each milestone, and their results.
- [Documentation index](docs/README.md): every other document.

## Contributing

- [Development guide](docs/guides/development.md): setting up a working copy, the commands, CI, releases.
- [Contributing](CONTRIBUTING.md): branches, commits, pull requests and merging.
- [AGENTS.md](AGENTS.md): instructions for coding agents working on this repository.
- [Security policy](SECURITY.md): how to report a vulnerability.

## License

[MIT](LICENSE). esptool and other GPL tools run as separate processes and are not linked into boardyard; the container image ships esptool and espefuse as separate programs under GPL-2.0-or-later.
