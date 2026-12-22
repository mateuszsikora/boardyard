// How a tool of `by mcp` is defined (plan U33): a name, a description for the agent, an input and an output schema
// built from the shared zod schemas, and the function that runs it. Documented in docs/features/mcp-technical.md.

import type { ToolAnnotations } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { McpSession } from "../session.ts";

/** What a tool's function gets besides its arguments. */
export type ToolCall = {
  session: McpSession;
  /** Aborted when the client cancels the call or the process stops. */
  signal: AbortSignal;
};

export type Tool = {
  name: string;
  description: string;
  /** An object schema: MCP tool arguments are a JSON object. */
  input: z.ZodObject;
  /**
   * What the answer holds, an object since MCP structured content is one. It types `run`, and the test clients check
   * every answer against it; tools/list leaves it out for its size (docs/decisions/cli.md).
   */
  output: z.ZodObject;
  annotations: ToolAnnotations;
  /**
   * True (the default) when a call with `leaseId` sends it to the server, which claims a granted lease on the first
   * call that names it (plan KTD11); false for a tool that only acts locally (close_tunnel).
   */
  claims: boolean;
  run: (args: unknown, call: ToolCall) => Promise<unknown>;
};

/** A tool whose function is typed by its schemas. */
export function defineTool<I extends z.ZodObject, O extends z.ZodObject>(tool: {
  name: string;
  description: string;
  input: I;
  output: O;
  annotations: ToolAnnotations;
  claims?: boolean;
  run: (args: z.output<I>, call: ToolCall) => Promise<z.input<O>>;
}): Tool {
  return { claims: true, ...tool } as unknown as Tool;
}

/** Annotations of a tool that only reads. */
export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };

/** Annotations of a tool that changes something on the farm. */
export const CHANGES: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
