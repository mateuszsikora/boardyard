// The per-board operations of `by mcp` (plan U33, KTD19, KTD22): flash, reset and power, each on the board of a
// lease, named with `board` when the lease holds several. Each answer carries the board's log cursor, from which
// read_serial continues. Documented in docs/features/mcp-user.md.

import {
  BoardParamSchema,
  CAPTURE_RULES,
  captureShape,
  FlashResultSchema,
  LeaseIdSchema,
  PowerRequestSchema,
  PowerResultSchema,
  parseFlashOffset,
  ResetRequestSchema,
  ResetResultSchema,
  refineCaptureOptions,
  refinePowerRequest,
} from "@boardyard/shared";
import { z } from "zod";
import { captureMs } from "../../args.ts";
import { flashImage } from "../../commands/flash.ts";
import { resetBoard } from "../../commands/reset.ts";
import { loadImageWithParts } from "../../image.ts";
import { CHANGES, defineTool, type Tool } from "./tool.ts";

const CAPTURE =
  "With `capture` (seconds), the board's output from the reset on is recorded and returned as `capture.log`, which is bounded by its duration; continue reading with read_serial from `logCursor` or the capture's cursor.";

export const boardTools: Tool[] = [
  defineTool({
    name: "flash",
    description: `Flash an image onto the leased board on the server, verify it, and reset the board. \`image\` is a path on this machine: an ESP-IDF build directory (or its flasher_args.json), or a single .bin. A .bin goes to \`offset\`; without it, an application image goes to 0x10000 and a merged image (bootloader first) to 0x0. \`parts\` adds .bin files, each at its own offset, and can stand alone without \`image\`; only the files are uploaded, never the erased flash between them. The answer's \`written\` lists each region with the SHA-256 of what was written. ${CAPTURE}`,
    input: z
      .strictObject({
        leaseId: LeaseIdSchema,
        image: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Path of the image on this machine: a build directory, its flasher_args.json, or a .bin. Needed unless parts is given.",
          ),
        offset: z
          .string()
          .optional()
          .describe("Flash offset of a single .bin, decimal or 0x hexadecimal, e.g. 0x10000."),
        parts: z
          .array(
            z.strictObject({
              offset: z.string().describe("Flash offset, decimal or 0x hexadecimal, e.g. 0x610000."),
              file: z
                .string()
                .min(1)
                .describe(
                  "Path of the .bin on this machine, relative to the MCP server's working directory; ~ is not expanded.",
                ),
            }),
          )
          .optional()
          .describe(
            "More .bin files to write, each at its offset, e.g. [{offset: '0x610000', file: 'data.bin'}]; parts must not share a 4 KB flash sector.",
          ),
        board: BoardParamSchema,
        ...captureShape("json"),
      })
      .superRefine(refineCaptureOptions, CAPTURE_RULES),
    output: FlashResultSchema,
    annotations: { ...CHANGES, destructiveHint: true },
    run: async ({ leaseId, image: path, offset, parts, board, ...capture }, { session }) => {
      const ctx = session.ctx;
      const specs = (parts ?? []).map((part) => ({ offset: parseFlashOffset(part.offset.trim()), path: part.file }));
      const image = await loadImageWithParts(ctx.cwd, path, offset, specs);
      return flashImage(ctx, leaseId, image, capture, board);
    },
  }),
  defineTool({
    name: "reset",
    description: `Reset the leased board, normally or (mode bootloader) into its download mode. ${CAPTURE}`,
    input: z
      .strictObject({ leaseId: LeaseIdSchema, ...ResetRequestSchema.shape })
      .superRefine(refineCaptureOptions, CAPTURE_RULES),
    output: ResetResultSchema,
    annotations: CHANGES,
    run: async ({ leaseId, board, mode, ...capture }, { session }) =>
      resetBoard(session.ctx, leaseId, capture, { mode, board }),
  }),
  defineTool({
    name: "power",
    description:
      "Switch the power of the leased board's slot off or on, or cycle it. On a slot that cannot cut its power, cycle resets the board through RTS instead and the answer says `emulated: true`. With `capture` (seconds, on and cycle only), the board's output from the start of the action on is recorded and returned as `capture.log`; `on` while the power is on switches nothing, so for a fresh boot use `cycle`, or `on` after `off`. The duration counts from the start of the action, so it includes the time the power is off and the wait for the board to come back. On a slot that cuts power, the first output after the power returns is lost and the farm's MAC check with esptool resets the board again, so the capture shows the boot after that reset, not the power-on reset (a board on USB-Serial/JTAG is not reset by the check). A timed baud switch (`baudSwitchAfter`) is refused; switch on `baudSwitchPattern`. Continue reading with read_serial from `logCursor` or the capture's cursor.",
    input: z
      .strictObject({ leaseId: LeaseIdSchema, ...PowerRequestSchema.shape })
      .superRefine(refinePowerRequest, CAPTURE_RULES),
    output: PowerResultSchema,
    annotations: { ...CHANGES, destructiveHint: true },
    run: async ({ leaseId, action, board, ...capture }, { session }) =>
      session.ctx.client.call("powerBoard", PowerResultSchema, {
        params: { id: leaseId },
        json: { ...capture, action, ...(board === undefined ? {} : { board }) },
        extraAnswerMs: captureMs(capture),
      }),
  }),
];
