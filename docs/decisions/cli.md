# Agent CLI decisions

Decisions about the agent's command line, the `by` CLI and its `by mcp` subcommand in `packages/cli` (plan KTD1, plan U17, plan U18, plan U33). What the CLI does will be in the CLI's feature documents, written with its code.

## The agent CLI is called by

Status: decided (#44)

The CLI that agents and people run on their own machines is the binary `by`, short for boardyard: `by boards`, `by run --chip esp32c6 fw.bin --capture 10s`, `by exec --chip esp32 -- esptool --port $BY_PORT chip-id`, and `by mcp` for the MCP server. Agents type it in every command and paste it into their instructions, so a short name costs less, the way `gh` or `jq` does, and no common macOS or Linux command is called `by`. The npm package stays `@kolektiv/boardyard`, so the project's name is what people search for and install.

`boardyard` stays the server's binary (`packages/server/package.json`), with `boardyard admin` for the owner on the machine the server runs on. So `by` is the client on an agent's machine and `boardyard` is the server, and a command never means one thing on a laptop and another on the Raspberry Pi. `exec` gives its child the tunnel's URL in `BY_PORT`, because `BOARDYARD_PORT` is already the port the server listens on (see [the server listens on port 80 by default](server.md#the-server-listens-on-port-80-by-default)). In prose `by` is always in backticks, so it can be told apart from the English word and searched for.

**Rejected:** `farm`, the name the specification and the plan first used, because it names what the project is rather than the project, and nothing ties it to boardyard. **Rejected:** `boardyard` for the client, because the server's binary has that name: the server would have to be renamed and `boardyard admin` would have to change, or two different programs would share one name.
