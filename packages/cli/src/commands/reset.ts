// `by reset` (plan U17): reset a leased board, normally or into its bootloader, optionally with a capture.
// Documented in docs/features/cli-user.md.

import { type ResetRequest, type ResetResult, ResetResultSchema } from "@boardyard/shared";
import {
  CAPTURE_HELP,
  CAPTURE_OPTIONS,
  type CaptureRequest,
  captureMs,
  captureRequest,
  parseCommand,
  usage,
} from "../args.ts";
import type { Command, Context } from "../context.ts";
import { logText } from "../output.ts";
import { noteWarning } from "./flash.ts";

const HELP = `Usage: by reset LEASE [--bootloader] [--board BOARD_ID] [capture] [--json]

Reset the leased board; with --bootloader, into its bootloader (download mode). With --capture, the board's
output from the reset on is printed (--json: the reset result with the capture).

  --bootloader        Reset into the bootloader instead of running the firmware.
  --board BOARD_ID    The board of a lease that holds several. A lease runs one flash, reset or power
                      action at a time, so reset its boards one after another.

${CAPTURE_HELP}`;

/** Resets the lease's board (`board` when it holds several) in `mode`, with the capture fields `capture`. */
export async function resetBoard(
  ctx: Context,
  leaseId: string,
  capture: CaptureRequest,
  options: { mode?: ResetRequest["mode"]; board?: string | undefined } = {},
): Promise<ResetResult> {
  return ctx.client.call("resetBoard", ResetResultSchema, {
    params: { id: leaseId },
    json: {
      ...capture,
      mode: options.mode ?? "normal",
      ...(options.board === undefined ? {} : { board: options.board }),
    },
    extraAnswerMs: captureMs(capture),
  });
}

export const resetCommand: Command = {
  name: "reset",
  summary: "Reset a leased board, optionally into its bootloader or with a capture.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, {
      ...CAPTURE_OPTIONS,
      bootloader: { type: "boolean" },
      board: { type: "string" },
    });
    const [leaseId, ...rest] = parsed.positionals;
    if (leaseId === undefined) throw usage("by reset needs a lease ID.");
    if (rest.length > 0) throw usage(`by reset takes one lease ID, not also ${rest[0]}.`);
    const capture = captureRequest(parsed.values);
    const mode = parsed.values.bootloader === true ? "bootloader" : "normal";
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const result = await resetBoard(ctx, leaseId, capture, { mode, board: parsed.values.board });
        ctx.out.note(`Reset ${result.boardId}${mode === "bootloader" ? " into the bootloader" : ""}.`);
        noteWarning(ctx, result);
        ctx.out.result(result, () => (result.capture === null ? "" : logText(result.capture.log)));
        return 0;
      },
    };
  },
};
