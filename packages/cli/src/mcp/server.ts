// The MCP server of `by mcp` (plan U33, R24, KTD19): the tools of mcp/tools/, listed with JSON Schemas generated from
// their zod schemas and run against the farm with the CLI's client. A tool's arguments are checked here, so a bad
// one gets the same `invalid_request` error body as any other failure; every error is a tool result with `isError`
// and the API's error body (`{"error": {code, message, reason, retryable, hint, details}}`) as its JSON text.
// Documented in docs/features/mcp-technical.md.

import { BoardyardError } from "@boardyard/shared";
import { type CallToolResult, Server, type Transport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeIssues } from "../args.ts";
import { answerSeen } from "../client.ts";
import type { Context } from "../context.ts";
import { McpSession, type SessionOptions } from "./session.ts";
import { boardTools } from "./tools/boards.ts";
import { farmTools } from "./tools/farm.ts";
import { leaseTools } from "./tools/leases.ts";
import { serialTools } from "./tools/serial.ts";
import type { Tool } from "./tools/tool.ts";
import { tunnelTools } from "./tools/tunnels.ts";

/** Every tool of `by mcp`, in the order `tools/list` gives them. */
export const TOOLS: readonly Tool[] = [...farmTools, ...leaseTools, ...boardTools, ...serialTools, ...tunnelTools];

/** What the server tells the agent about itself when it connects. */
export const INSTRUCTIONS = `boardyard: lease real ESP dev boards of a shared farm, flash them, and read their serial output.
Typical flow: list_boards, build your firmware, acquire (lease or ticket; wait_ticket for a ticket), flash with capture, read_serial from the returned logCursor, reset, open_tunnel for esptool or idf.py, and always release when done.
A lease ends after its idleTimeout without activity (a call that names it, or bytes through its tunnel while a tool is connected), and after maxDuration (2 hours by default) however active; this server never renews it in the background, so call renew before a long build.
For hours of work with long pauses, such as a soak test, acquire with until (a time, or a duration such as 4h) takes a long lease that ends only at until or on release.
Errors are JSON bodies {"error": {code, message, reason, retryable, hint}}: do not retry when retryable is false, e.g. lease_ended with reason revoked_by_user or tainted.
After a restart, find your leases again with list_my_leases; other agent sessions and subagents may share your token, so use or release only a lease whose ID you kept or whose label you set (thisSession marks the leases of this session).`;

/**
 * The JSON Schema of a tool's input or output, as tools/list gives it. MCP wants an object schema at the root, so a
 * root that zod writes as a `$ref` to its own definition (a schema with a `meta` id, such as LeaseSchema) is inlined.
 */
export function jsonSchemaOf(schema: z.ZodObject, io: "input" | "output"): { type: "object"; [key: string]: unknown } {
  const { $ref, $defs, ...json } = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown> & {
    $ref?: string;
    $defs?: Record<string, unknown>;
  };
  const defs = { ...$defs };
  let root: Record<string, unknown> = json;
  if ($ref?.startsWith("#/$defs/")) {
    const name = $ref.slice("#/$defs/".length);
    root = { ...json, ...(defs[name] as Record<string, unknown>) };
    // Kept when something else refers to it.
    if (!JSON.stringify(defs).includes(`"${$ref}"`)) delete defs[name];
  }
  return withContentEncoding({ ...root, ...(Object.keys(defs).length === 0 ? {} : { $defs: defs }), type: "object" });
}

/**
 * Replaces zod's `format: "base64"`, which is no format of JSON Schema and which validators such as Ajv warn about,
 * with the standard `contentEncoding: "base64"`.
 */
function withContentEncoding<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withContentEncoding) as T;
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).map(([key, inner]) => [key, withContentEncoding(inner)] as const);
  const object = Object.fromEntries(entries) as Record<string, unknown>;
  if (object.format === "base64") {
    delete object.format;
    object.contentEncoding = "base64";
  }
  return object as T;
}

/** The tool result of an error: `isError`, with the error body as JSON text. */
export function errorResult(error: unknown): CallToolResult {
  const known =
    error instanceof BoardyardError
      ? error
      : new BoardyardError("internal_error", {
          message: `by mcp failed: ${error instanceof Error ? error.message : String(error)}`,
        });
  return { isError: true, content: [{ type: "text", text: JSON.stringify(known.toBody()) }] };
}

export type McpServerOptions = SessionOptions & {
  /** This client's version, given to the MCP client as the server's. */
  version: string;
};

export type BoardyardMcp = {
  server: Server;
  session: McpSession;
  connect: (transport: Transport) => Promise<void>;
  /**
   * Stops the calls still running (an acquire gives its ticket back), cancels the session's tickets, closes its
   * tunnels, then the MCP connection (plan KTD19).
   */
  close: () => Promise<void>;
};

/** An MCP server whose tools act through `ctx.client`, with a session of its own. */
export function createMcpServer(ctx: Context, options: McpServerOptions): BoardyardMcp {
  const session = new McpSession(ctx, options);
  // Aborts the calls still running when the server closes, e.g. an acquire waiting for a grant.
  const closing = new AbortController();
  const server = new Server(
    { name: "boardyard", title: "boardyard", version: options.version },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );
  const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));

  server.setRequestHandler("tools/list", () => ({
    tools: TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: jsonSchemaOf(tool.input, "input"),
      outputSchema: jsonSchemaOf(tool.output, "output"),
      annotations: tool.annotations,
    })),
  }));

  server.setRequestHandler("tools/call", async (request, extra): Promise<CallToolResult> => {
    const tool = byName.get(request.params.name);
    if (tool === undefined) {
      return errorResult(
        new BoardyardError("invalid_request", {
          message: `Unknown tool ${request.params.name}; the tools are ${TOOLS.map((each) => each.name).join(", ")}.`,
        }),
      );
    }
    const raw = request.params.arguments ?? {};
    const leaseId = typeof raw.leaseId === "string" ? raw.leaseId : undefined;
    const seen = { answered: false };
    session.begin();
    try {
      const args = tool.input.safeParse(raw);
      if (!args.success) {
        throw new BoardyardError("invalid_request", {
          message: `Invalid arguments for ${tool.name}: ${describeIssues(args.error)}.`,
          details: { issues: args.error.issues.map(({ path, message }) => ({ path: path.map(String), message })) },
        });
      }
      const value = (await answerSeen.run(seen, () =>
        tool.run(args.data, { session, signal: AbortSignal.any([extra.mcpReq.signal, ctx.signal, closing.signal]) }),
      )) as Record<string, unknown>;
      if (leaseId !== undefined && tool.claims) session.claimed(leaseId);
      return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
    } catch (error) {
      // The server claims a granted lease on the first call that names it (plan KTD11), also when that call then
      // fails; a call refused before it reached the server (its arguments, the image, the pattern) claims nothing.
      if (leaseId !== undefined && tool.claims && seen.answered) session.claimed(leaseId);
      return errorResult(error);
    } finally {
      session.end();
    }
  });

  return {
    server,
    session,
    connect: (transport) => server.connect(transport),
    close: async () => {
      closing.abort(new BoardyardError("internal_error", { message: "by mcp is shutting down." }));
      await session.close();
      await server.close();
    },
  };
}
