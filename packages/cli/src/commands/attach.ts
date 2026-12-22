// `by attach` (plan U18, R11): a local RFC2217 port for a leased board, `rfc2217://localhost:<port>`, held until the
// lease ends (exit 5) or Ctrl+C. Documented in docs/features/cli-user.md.

import { BoardyardError, type Lease, LeaseSchema } from "@boardyard/shared";
import { integerFlag, parseCommand, usage } from "../args.ts";
import { sleep } from "../client.ts";
import type { Command, Context } from "../context.ts";
import { openTunnel } from "../tunnel/local-listener.ts";
import { leaseEnded } from "../tunnel/ws-pipe.ts";

const HELP = `Usage: by attach LEASE [--board BOARD_ID] [--port PORT] [--json]

Open a local RFC2217 port for the leased board and print its URL, rfc2217://localhost:<port>; then hold it
until the lease ends (exit 5) or Ctrl+C. esptool, pySerial, idf.py monitor and PlatformIO use the URL as a
serial port. The port listens on 127.0.0.1 only and takes one connection at a time. When the server or the
network drops, by keeps the local connection open, reconnects, and answers the tool's settings meanwhile.
When another client holds the board's tunnel already, such as a by monitor, by warns on stderr first: a tool
on the URL gets nothing from the board until that client disconnects.
--json prints {"url", "port", "leaseId", "boardId", "tunnelInUse"} on one line before it holds.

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

/** The warning of a tunnel opened while another client is connected to the board's one tunnel on the server. */
export const tunnelInUseWarning = (boardId: string) =>
  `Warning: another client holds the tunnel to ${boardId}, such as a by monitor or a tool on another by attach; until it disconnects, a tool on this URL gets nothing from the board.`;

/**
 * The lease and the board to tunnel to: `board`, which must be one of the lease's, or its only board, and whether a
 * client was connected to that board's tunnel when the server answered. Throws `lease_ended` (exit 5) for an ended
 * lease, and `board_required` or `board_not_in_lease` (exit 2) otherwise.
 */
export async function leaseBoard(
  ctx: Context,
  leaseId: string,
  board: string | undefined,
  /** How the caller's user names the board option in the message: `--board`, or `board` for an MCP tool. */
  option = "--board",
  /** Aborts the request instead of the context's signal, e.g. when an MCP client cancels its call. */
  signal: AbortSignal = ctx.signal,
): Promise<{ lease: Lease; boardId: string; tunnelConnected: boolean }> {
  const lease = await ctx.client.call("getLease", LeaseSchema, { params: { id: leaseId }, signal });
  if (lease.ended !== null) throw leaseEnded(leaseId, lease.ended);
  const boards = lease.items.map((item) => item.board.id);
  const found = (boardId: string) => ({
    lease,
    boardId,
    tunnelConnected: lease.items.some((item) => item.board.id === boardId && item.tunnelConnected),
  });
  if (board !== undefined) {
    if (!boards.includes(board)) {
      throw new BoardyardError("board_not_in_lease", {
        message: `Board ${board} is not part of lease ${leaseId}, which holds ${boards.join(", ")}.`,
      });
    }
    return found(board);
  }
  if (boards.length !== 1) {
    throw new BoardyardError("board_required", {
      message: `Lease ${leaseId} holds several boards (${boards.join(", ")}); name one with ${option}.`,
    });
  }
  return found(boards[0] as string);
}

/**
 * How long the server gets to see that a client has disconnected before `heldByAnother` reads the lease again: a tool
 * that ended just before leaves the board's tunnel taken for some milliseconds more.
 */
const TUNNEL_RECHECK_MS = 250;

/**
 * Whether another client holds the board's tunnel, given the `tunnelConnected` that `leaseBoard` read: when that was
 * true, reads the lease once more after TUNNEL_RECHECK_MS, and only a tunnel still taken counts. `own` says whether
 * the caller's own tunnel is the connected one, which does not count. Throws `lease_ended` when the lease ended
 * meanwhile, and the signal's reason; when the second read fails otherwise, the first one stands, since a warning
 * must not cost the caller its URL.
 */
export async function heldByAnother(
  ctx: Context,
  leaseId: string,
  read: { boardId: string; tunnelConnected: boolean },
  signal: AbortSignal,
  own: () => boolean = () => false,
): Promise<boolean> {
  if (!read.tunnelConnected || own()) return false;
  await sleep(TUNNEL_RECHECK_MS, signal);
  let stillConnected = true;
  try {
    stillConnected = (await leaseBoard(ctx, leaseId, read.boardId, undefined, signal)).tunnelConnected;
  } catch (error) {
    if (signal.aborted || (error instanceof BoardyardError && error.code === "lease_ended")) throw error;
  }
  return stillConnected && !own();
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
        const target = await leaseBoard(ctx, leaseId, parsed.values.board);
        const { boardId } = target;
        const tunnelInUse = await heldByAnother(ctx, leaseId, target, ctx.signal);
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
          if (tunnelInUse) ctx.out.note(tunnelInUseWarning(boardId));
          ctx.out.note(`Tunnel to ${boardId} of lease ${leaseId} at ${tunnel.url}; Ctrl+C closes it.`);
          ctx.out.line({ url: tunnel.url, port: tunnel.port, leaseId, boardId, tunnelInUse });
          ctx.out.stream(`${tunnel.url}\n`);
          return await holdUntil(ctx, tunnel.ended);
        } finally {
          await tunnel.close();
        }
      },
    };
  },
};
