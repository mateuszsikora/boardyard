// An agent that talks to `by mcp` with the official MCP SDK's client, as an agent's MCP host does: over stdio to a
// child process (connectStdioAgent), or over an in-memory transport to a server in the same process
// (connectInProcessAgent). The end-to-end suite (test/e2e/mcp.test.ts, test/e2e/parity.test.ts) uses it; it lives
// here so that the SDK resolves from packages/cli's dependencies.

import assert from "node:assert/strict";
import { ErrorDetailSchema } from "@boardyard/shared";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport, type Transport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { TOOLS } from "../../src/mcp/server.ts";

export type McpAgent = {
  client: Client;
  /** What `by mcp` wrote to stderr so far, as a child process; a server in this process writes none here. */
  stderr: () => string;
  /** Calls a tool that must succeed and returns its structured content. */
  call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Calls a tool that must fail and returns its error body's `error`. */
  fail: (name: string, args?: Record<string, unknown>) => Promise<z.output<typeof ErrorDetailSchema>>;
  close: () => Promise<void>;
};

/** How long one tool call may take: a flash of a simulated board takes minutes. */
const CALL_TIMEOUT_MS = 20 * 60_000;

/** Starts `command args` (a `by mcp`) with `env` and connects an MCP client to it. */
export async function connectStdioAgent(options: {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}): Promise<McpAgent> {
  const transport = new StdioClientTransport({
    command: options.command,
    args: options.args,
    env: options.env,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (bytes: Buffer) => {
    stderr += bytes.toString("utf8");
    if (process.env.E2E_VERBOSE === "1") process.stderr.write(`[by mcp] ${bytes.toString("utf8")}`);
  });
  const client = new Client({ name: "boardyard-e2e", version: "1.0.0" });
  await client.connect(transport);
  return agentOf(client, () => stderr);
}

/**
 * Connects an MCP client to a server of this process, such as `createMcpServer(…).connect`, over a linked pair of
 * in-memory transports.
 */
export async function connectInProcessAgent(connect: (transport: Transport) => Promise<void>): Promise<McpAgent> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await connect(serverSide);
  const client = new Client({ name: "boardyard-e2e", version: "1.0.0" });
  await client.connect(clientSide);
  return agentOf(client, () => "");
}

async function agentOf(client: Client, stderr: () => string): Promise<McpAgent> {
  const invoke = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT_MS });
  const textOf = (content: unknown) => (content as { type: string; text: string }[])[0]?.text ?? "";
  return {
    client,
    stderr,
    call: async (name, args = {}) => {
      const result = await invoke(name, args);
      if (result.isError) throw new Error(`${name} failed: ${textOf(result.content)}\nby mcp stderr:\n${stderr()}`);
      const answer = result.structuredContent as Record<string, unknown>;
      // Parsing drops a field the tool's output schema does not declare, so equality finds one.
      assert.deepEqual(TOOLS.find((tool) => tool.name === name)?.output.parse(answer), answer);
      return answer;
    },
    fail: async (name, args = {}) => {
      const result = await invoke(name, args);
      if (!result.isError) throw new Error(`${name} succeeded: ${textOf(result.content)}`);
      return z.object({ error: ErrorDetailSchema }).parse(JSON.parse(textOf(result.content))).error;
    },
    close: () => client.close(),
  };
}
