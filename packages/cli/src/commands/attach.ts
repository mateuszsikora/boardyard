// `by attach` (plan U18, R11): a local RFC2217 port for a leased board, `rfc2217://localhost:<port>`, held until the
// lease ends (exit 5) or Ctrl+C. Documented in docs/features/cli-user.md.

import { BoardyardError, type Lease, LeaseSchema } from "@boardyard/shared";
import { integerFlag, parseCommand, usage } from "../args.ts";
import type { Command, Context } from "../context.ts";
import { openTunnel } from "../tunnel/local-listener.ts";
import { leaseEnded } from "../tunnel/ws-pipe.ts";

const HELP = `Usage: by attach LEASE [--board BOARD_ID] [--port PORT] [--json]

Open a local RFC2217 port for the leased board and print its URL, rfc2217://localhost:<port>; then hold it
until the lease ends (exit 5) or Ctrl+C. esptool, pySerial, idf.py monitor and PlatformIO use the URL as a
serial port. The port listens on 127.0.0.1 only and takes one connection at a time. When the server or the
network drops, by keeps the local connection open, reconnects, and answers the tool's settings meanwhile.
--json prints {"url", "port", "leaseId", "boardId"} on one line before it holds.

  --board BOARD_ID    The board of a lease that holds several.
  --port PORT         Listen on this port instead of a free one.
`;

export const TUNNEL_OPTIONS = {
  board: { type: "string" },
  port: { type: "string" },
} as const;

/** A `--port` value: 1 to 65535. */
export function portFlag(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const port = integerFlag("--port", text);
  if (port < 1 || port > 65535) throw usage(`--port takes 1 to 65535, not ${port}.`);
  return port;
}

/**
 * The lease and the board to tunnel to: `board`, which must be one of the lease's, or its only board. Throws
 * `lease_ended` (exit 5) for an ended lease, and `board_required` or `board_not_in_lease` (exit 2) otherwise.
 */
export async function leaseBoard(
  ctx: Context,
  leaseId: string,
  board: string | undefined,
  /** How the caller's user names the board option in the message: `--board`, or `board` for an MCP tool. */
  option = "--board",
): Promise<{ lease: Lease; boardId: string }> {
  const lease = await ctx.client.call("getLease", LeaseSchema, { params: { id: leaseId } });
  if (lease.ended !== null) throw leaseEnded(leaseId, lease.ended);
  const boards = lease.items.map((item) => item.board.id);
  if (board !== undefined) {
    if (!boards.includes(board)) {
      throw new BoardyardError("board_not_in_lease", {
        message: `Board ${board} is not part of lease ${leaseId}, which holds ${boards.join(", ")}.`,
      });
    }
    return { lease, boardId: board };
  }
  if (boards.length !== 1) {
    throw new BoardyardError("board_required", {
      message: `Lease ${leaseId} holds several boards (${boards.join(", ")}); name one with ${option}.`,
    });
  }
  return { lease, boardId: boards[0] as string };
}

/** Waits for `ended`; throws what it settles with, or the signal's reason (Ctrl+C) first. */
export async function holdUntil(ctx: Context, ended: Promise<BoardyardError>): Promise<never> {
  const aborted = new Promise<never>((_, reject) => {
    if (ctx.signal.aborted) reject(ctx.signal.reason);
    ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
  });
  throw await Promise.race([ended, aborted]);
}

export const attachCommand: Command = {
  name: "attach",
  summary: "Open a local rfc2217:// port for a leased board and hold it.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, TUNNEL_OPTIONS);
    const [leaseId, ...rest] = parsed.positionals;
    if (leaseId === undefined) throw usage("by attach needs a lease ID.");
    if (rest.length > 0) throw usage(`by attach takes one lease ID, not also ${rest[0]}.`);
    const port = portFlag(parsed.values.port);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const { boardId } = await leaseBoard(ctx, leaseId, parsed.values.board);
        const tunnel = await openTunnel({
          client: ctx.client,
          leaseId,
          ...(parsed.values.board === undefined ? {} : { board: parsed.values.board }),
          label: boardId,
          ...(port === undefined ? {} : { port }),
          onNotice: (text) => ctx.out.note(text),
          ...(ctx.tunnel === undefined ? {} : { pipe: ctx.tunnel }),
        });
        try {
          ctx.out.note(`Tunnel to ${boardId} of lease ${leaseId} at ${tunnel.url}; Ctrl+C closes it.`);
          ctx.out.line({ url: tunnel.url, port: tunnel.port, leaseId, boardId });
          ctx.out.stream(`${tunnel.url}\n`);
          return await holdUntil(ctx, tunnel.ended);
        } finally {
          await tunnel.close();
        }
      },
    };
  },
};
