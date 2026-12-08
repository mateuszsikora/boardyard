# boardyard

`by` is the command line client of [boardyard](https://github.com/mateuszsikora/boardyard), a farm of ESP32 dev boards on a Raspberry Pi. Agents and people use it to lease a board, flash it, and read its serial output, from their own machines.

```bash
npm install -g boardyard
```

It needs Node.js 24 or later. Use the version of the farm's server (`npm install -g boardyard@<version>`): the server refuses clients outside its range. Each [GitHub Release](https://github.com/mateuszsikora/boardyard/releases) also carries standalone `by` binaries that need no Node.js.

## Use it

```bash
export BOARDYARD_SERVER=boardyard.local   # the default; set the Pi's address when mDNS does not reach it
export BOARDYARD_TOKEN=<token>            # created in the farm's web UI

by boards                                              # what is plugged in, and what is free
by run --chip esp32 build/ --capture 10s               # lease, flash, print the boot output, release
by exec --chip esp32 -- esptool --port '$BY_PORT' chip-id   # your own command against the board's port
```

For a coding agent, `by mcp` is an MCP server, and `by skill install` installs a skill that tells the agent to run `by guide`, which prints how to use the farm.

The commands, flags, exit codes and configuration file are in [the CLI user document](https://github.com/mateuszsikora/boardyard/blob/main/docs/features/cli-user.md).

## License

MIT
