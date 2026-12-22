// The tunnel tools of `by mcp` (plan U33, KTD19, KTD22): open_tunnel starts the CLI's tunnel module in this process
// and returns its `rfc2217://localhost:<port>` URL for esptool, idf.py or pySerial, one tunnel per board of a lease;
// close_tunnel closes it. Every tunnel closes when the lease ends or the MCP process exits. Documented in
// docs/features/mcp-user.md.

import { BoardParamSchema, BoardyardError, LeaseIdSchema } from "@boardyard/shared";
import { z } from "zod";
import { heldByAnother, leaseBoard, tunnelInUseWarning } from "../../commands/attach.ts";
import { openTunnel } from "../../tunnel/local-listener.ts";
import { CHANGES, defineTool, type Tool } from "./tool.ts";

const TunnelSchema = z.object({
  url: z.string().describe("rfc2217://localhost:<port>: pass it as the serial port to esptool, idf.py or pySerial."),
  port: z.int().positive(),
  leaseId: LeaseIdSchema,
  boardId: z.string(),
});

export const TunnelResultSchema = TunnelSchema.extend({
  tunnelInUse: z
    .boolean()
    .describe(
      "True when another client, not a tool on this URL, held the board's tunnel at this call, such as a by monitor: until it disconnects, a tool on the URL gets nothing from the board and fails as if the board were silent.",
    ),
});

export const CloseTunnelResultSchema = z.object({
  closed: z.array(TunnelSchema).describe("The tunnels that were closed; empty when none was open."),
});

export const tunnelTools: Tool[] = [
  defineTool({
    name: "open_tunnel",
    description:
      "Open a local RFC2217 port for the leased board and return its URL, rfc2217://localhost:<port>, which esptool (--port), idf.py (-p) and pySerial take as a serial port, e.g. `esptool --port rfc2217://localhost:4000 chip-id`. The port listens on 127.0.0.1 only and takes one connection at a time; it stays open until close_tunnel, release, the end of the lease, or the exit of this MCP server. One tunnel per board: calling it again for the same board returns the same URL (an error when it names another `port`). Bytes through a connected tunnel count as activity on the lease; an open tunnel without a connected tool does not. When `tunnelInUse` is true, another client, such as a by monitor, holds the board's tunnel, and until it disconnects a tool on the URL fails as if the board were silent: stop that client first.",
    input: z.strictObject({
      leaseId: LeaseIdSchema,
      board: BoardParamSchema,
      port: z.int().min(1).max(65535).optional().describe("Listen on this local port instead of a free one."),
    }),
    output: TunnelResultSchema,
    annotations: CHANGES,
    run: async (args, { session, signal }) => {
      const ctx = session.ctx;
      const target = await leaseBoard(ctx, args.leaseId, args.board, "board", signal);
      const { boardId } = target;
      // Before the tunnel is looked up: a close_tunnel during this wait must not leave the answer with a closed port.
      const own = () => session.tunnel(args.leaseId, boardId)?.tunnel.connected === true;
      const tunnelInUse = await heldByAnother(ctx, args.leaseId, target, signal, own);
      // A cancel that arrived with the lease's answer aborted no request; it must not leave a tunnel nobody asked for.
      signal.throwIfAborted();
      const { open, created } = await session.tunnelFor(args.leaseId, boardId, () =>
        openTunnel({
          client: ctx.client,
          leaseId: args.leaseId,
          ...(args.board === undefined ? {} : { board: args.board }),
          label: boardId,
          ...(args.port === undefined ? {} : { port: args.port }),
          onNotice: (text) => ctx.out.note(text),
          ...(ctx.tunnel === undefined ? {} : { pipe: ctx.tunnel }),
        }),
      );
      const { url, port } = open.tunnel;
      if (created) ctx.out.note(`Tunnel to ${boardId} of lease ${args.leaseId} at ${url}.`);
      else if (args.port !== undefined && args.port !== port) {
        throw new BoardyardError("invalid_request", {
          message: `A tunnel to ${boardId} is open at ${url} already, not on port ${args.port}; close_tunnel it first to move it.`,
          details: { field: "port", url },
        });
      }
      if (tunnelInUse) ctx.out.note(tunnelInUseWarning(boardId));
      return { url, port, leaseId: args.leaseId, boardId, tunnelInUse };
    },
  }),
  defineTool({
    name: "close_tunnel",
    description:
      "Close the local tunnel open_tunnel opened for the leased board (`board` is needed only when tunnels to several boards of the lease are open). The lease stays.",
    input: z.strictObject({ leaseId: LeaseIdSchema, board: BoardParamSchema }),
    output: CloseTunnelResultSchema,
    annotations: CHANGES,
    claims: false,
    run: async (args, { session }) => {
      const open = session
        .tunnelsOf(args.leaseId)
        .filter((each) => args.board === undefined || each.boardId === args.board);
      if (open.length > 1) {
        throw new BoardyardError("board_required", {
          message: `Tunnels to several boards of lease ${args.leaseId} are open (${open.map((each) => each.boardId).join(", ")}); name one with board.`,
        });
      }
      await Promise.all(open.map((each) => session.closeTunnel(each)));
      return {
        closed: open.map((each) => ({
          url: each.tunnel.url,
          port: each.tunnel.port,
          leaseId: each.leaseId,
          boardId: each.boardId,
        })),
      };
    },
  }),
];
