// An agent that talks to `by mcp` as a child process over stdio with the official MCP SDK's client, as an agent's
// MCP host does. The end-to-end suite (test/e2e/mcp.test.ts) uses it; it lives here so that the SDK resolves from
// packages/cli's dependencies.

import { ErrorDetailSchema } from "@boardyard/shared";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";

export type StdioAgent = {
  client: Client;
  /** What `by mcp` wrote to stderr so far. */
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
}): Promise<StdioAgent> {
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
  await client.listTools();
  const invoke = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT_MS });
  const textOf = (content: unknown) => (content as { type: string; text: string }[])[0]?.text ?? "";
  return {
    client,
    stderr: () => stderr,
    call: async (name, args = {}) => {
      const result = await invoke(name, args);
      if (result.isError) throw new Error(`${name} failed: ${textOf(result.content)}\nby mcp stderr:\n${stderr}`);
      return result.structuredContent as Record<string, unknown>;
    },
    fail: async (name, args = {}) => {
      const result = await invoke(name, args);
      if (!result.isError) throw new Error(`${name} succeeded: ${textOf(result.content)}`);
      return z.object({ error: ErrorDetailSchema }).parse(JSON.parse(textOf(result.content))).error;
    },
    close: () => client.close(),
  };
}
