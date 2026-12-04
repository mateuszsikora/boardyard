// `by mcp` (plan U33, R24): boardyard's MCP server on stdin and stdout, with the server and token of every other
// command. It runs until the MCP client closes stdin or a signal stops it, then cancels its tickets and closes its
// tunnels (plan KTD19). Documented in docs/features/cli-user.md and docs/features/mcp-user.md.

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import packageJson from "../../package.json" with { type: "json" };
import { parseCommand, usage } from "../args.ts";
import type { Command, Context } from "../context.ts";
import { createMcpServer } from "../mcp/server.ts";

const HELP = `Usage: by mcp

Run boardyard's MCP server for an agent's MCP client, on stdin and stdout. It reaches the farm with the same
server and token as every other command (--server, --token, BOARDYARD_SERVER, BOARDYARD_TOKEN, or
~/.config/boardyard/config.toml), checks the server's version first, and runs until the client closes stdin.
On exit it cancels the tickets it is still waiting with and closes its tunnels; leases end after their idle
timeout. Register it with your agent, e.g. for Claude Code: claude mcp add boardyard -- by mcp
`;

/** Serves MCP on this process's stdin and stdout until stdin ends or the context's signal aborts. */
async function serveStdio(ctx: Context): Promise<number> {
  const mcp = createMcpServer(ctx, { version: packageJson.version });
  const transport = new StdioServerTransport(process.stdin, process.stdout);
  let stop: (why: "closed" | "signal") => void = () => {};
  const stopped = new Promise<"closed" | "signal">((resolve) => {
    stop = resolve;
  });
  const onEnd = () => stop("closed");
  const onAbort = () => stop("signal");
  process.stdin.once("end", onEnd);
  process.stdin.once("close", onEnd);
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal.aborted) onAbort();
  try {
    await mcp.connect(transport);
    mcp.server.onclose = onEnd;
    ctx.out.note(`by mcp: serving the boardyard farm at ${ctx.client.server.origin} on stdio.`);
    const why = await stopped;
    await mcp.close();
    if (why === "signal") throw ctx.signal.reason;
    return 0;
  } finally {
    process.stdin.off("end", onEnd);
    process.stdin.off("close", onEnd);
    ctx.signal.removeEventListener("abort", onAbort);
    process.stdin.destroy();
  }
}

export const mcpCommand: Command = {
  name: "mcp",
  summary: "Run the MCP server for agents on stdin and stdout.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, {});
    if (parsed.positionals.length > 0) throw usage(`by mcp takes no arguments, not ${parsed.positionals[0]}.`);
    if (parsed.values.json === true) throw usage("by mcp takes no --json: stdout carries the MCP protocol only.");
    return { globals: parsed.values, run: serveStdio };
  },
};
