// `by monitor` (plan U18): the leased board's serial output on the terminal, through the same tunnel pipe as
// `by attach`, until the lease ends (exit 5) or Ctrl+C. Documented in docs/features/cli-user.md.

import type { BoardyardError } from "@boardyard/shared";
import { integerFlag, parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { baudCommand, MonitorTelnet, SET_BAUDRATE } from "../tunnel/rfc2217.ts";
import { WsPipe } from "../tunnel/ws-pipe.ts";
import { holdUntil, leaseBoard } from "./attach.ts";

const HELP = `Usage: by monitor LEASE [--board BOARD_ID] [--baud N] [--json]

Print the leased board's serial output until the lease ends (exit 5) or Ctrl+C. It only reads: nothing is
sent to the board, and the DTR and RTS lines stay as they are. The board keeps the baud rate it was last set
to; --baud sets it first, and again after every reconnect. When the server or the network drops, by
reconnects; what the board printed meanwhile is in the lease's session log. With --json, each piece of
output is one line {"data": "<the bytes, base64>"}.

  --board BOARD_ID    The board of a lease that holds several.
  --baud N            Set the board's baud rate, e.g. 115200.
`;

export const monitorCommand: Command = {
  name: "monitor",
  summary: "Print a leased board's serial output on the terminal.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, { board: { type: "string" }, baud: { type: "string" } });
    const [leaseId, ...rest] = parsed.positionals;
    if (leaseId === undefined) throw usage("by monitor needs a lease ID.");
    if (rest.length > 0) throw usage(`by monitor takes one lease ID, not also ${rest[0]}.`);
    const baud = parsed.values.baud === undefined ? undefined : integerFlag("--baud", parsed.values.baud);
    if (baud !== undefined && (baud < 1 || baud > 0xffffffff)) throw usage(`--baud takes a baud rate, not ${baud}.`);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const { boardId } = await leaseBoard(ctx, leaseId, parsed.values.board);
        const telnet = new MonitorTelnet();
        let end: (error: BoardyardError) => void = () => {};
        const ended = new Promise<BoardyardError>((resolve) => {
          end = resolve;
        });
        const pipe: WsPipe = new WsPipe({
          open: () =>
            ctx.client.webSocket("openTunnel", {
              params: { id: leaseId },
              ...(parsed.values.board === undefined ? {} : { query: { board: parsed.values.board } }),
            }),
          leaseId,
          label: boardId,
          answerLocally: false,
          deliver: (bytes) => {
            const { data, replies } = telnet.receive(bytes);
            for (const reply of replies) pipe.send(reply);
            for (const chunk of data) {
              if (ctx.out.json) ctx.out.line({ data: Buffer.from(chunk).toString("base64") });
              else ctx.out.stream(chunk);
            }
          },
          onOpen: (send) => {
            telnet.reset();
            if (baud !== undefined) send(baudCommand(SET_BAUDRATE, baud));
          },
          onNotice: (text) => ctx.out.note(text),
          onEnd: (error) => end(error),
          ...ctx.tunnel,
        });
        ctx.out.note(`Monitoring ${boardId} of lease ${leaseId}; Ctrl+C stops.`);
        try {
          return await holdUntil(ctx, ended);
        } finally {
          pipe.close();
        }
      },
    };
  },
};
