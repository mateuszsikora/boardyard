// The per-board operations of `by mcp` (plan U33, KTD19, KTD22): flash, reset and power, each on the board of a
// lease, named with `board` when the lease holds several. Each answer carries the board's log cursor, from which
// read_serial continues. Documented in docs/features/mcp-user.md.

import {
  BoardParamSchema,
  CAPTURE_RULES,
  type Capture,
  captureShape,
  FlashResultSchema,
  LeaseIdSchema,
  PowerRequestSchema,
  PowerResultSchema,
  parseFlashOffset,
  ResetRequestSchema,
  ResetResultSchema,
  refineCaptureOptions,
  refineDespiteOtherFields,
  refinePowerRequest,
} from "@boardyard/shared";
import { z } from "zod";
import { captureMs } from "../../args.ts";
import { flashImage } from "../../commands/flash.ts";
import { resetBoard } from "../../commands/reset.ts";
import { loadImageWithParts } from "../../image.ts";
import { DEFAULT_READ_BYTES, limitCapture, MAX_READ_BYTES } from "../../serial-log.ts";
import { CHANGES, defineTool, type Tool, type ToolCall } from "./tool.ts";

/** What the three descriptions say of the size of a capture. */
const CAPTURE_SIZE = `its first \`maxBytes\` (${DEFAULT_READ_BYTES} by default) are returned as \`capture.log\`. When \`capture.log.truncated\` is true the board printed more; continue reading with read_serial from \`capture.log.cursor\``;
const CAPTURE = `With \`capture\` (seconds), the board's output from the reset on is recorded, and ${CAPTURE_SIZE}.`;

/** The tools' own limit on the capture they return; the API has none, so it is never sent to the server. */
const maxBytes = z
  .int()
  .positive()
  .max(MAX_READ_BYTES)
  .optional()
  .describe(
    `Most bytes of the capture to return, from its start, 1 to ${MAX_READ_BYTES}; ${DEFAULT_READ_BYTES} by default. Less is returned when the lines are very short. Needs capture.`,
  );

function refineMaxBytes(args: { capture?: number | undefined; maxBytes?: number | undefined }, ctx: z.RefinementCtx) {
  if (args.maxBytes === undefined || args.capture !== undefined) return;
  ctx.addIssue({
    code: "custom",
    message: "maxBytes needs capture: without it nothing is recorded.",
    path: ["capture"],
  });
}
const MAX_BYTES_RULE = refineDespiteOtherFields(["capture", "maxBytes"]);

/** The answer of an operation with its capture, if any, cut to `limit` bytes. */
async function limited<R extends { boardId: string; capture: Capture | null }>(
  result: R,
  leaseId: string,
  limit: number = DEFAULT_READ_BYTES,
  { session, signal }: ToolCall,
): Promise<R> {
  if (result.capture === null) return result;
  const options = { leaseId, board: result.boardId, capture: result.capture, maxBytes: limit };
  return { ...result, capture: await limitCapture(session.ctx.client, options, signal) };
}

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
        maxBytes,
      })
      .superRefine(refineCaptureOptions, CAPTURE_RULES)
      .superRefine(refineMaxBytes, MAX_BYTES_RULE),
    output: FlashResultSchema,
    annotations: { ...CHANGES, destructiveHint: true },
    run: async ({ leaseId, image: path, offset, parts, board, maxBytes, ...capture }, call) => {
      const ctx = call.session.ctx;
      const specs = (parts ?? []).map((part) => ({ offset: parseFlashOffset(part.offset.trim()), path: part.file }));
      const image = await loadImageWithParts(ctx.cwd, path, offset, specs);
      return limited(await flashImage(ctx, leaseId, image, capture, board), leaseId, maxBytes, call);
    },
  }),
  defineTool({
    name: "reset",
    description: `Reset the leased board, normally or (mode bootloader) into its download mode. ${CAPTURE}`,
    input: z
      .strictObject({ leaseId: LeaseIdSchema, ...ResetRequestSchema.shape, maxBytes })
      .superRefine(refineCaptureOptions, CAPTURE_RULES)
      .superRefine(refineMaxBytes, MAX_BYTES_RULE),
    output: ResetResultSchema,
    annotations: CHANGES,
    run: async ({ leaseId, board, mode, maxBytes, ...capture }, call) =>
      limited(await resetBoard(call.session.ctx, leaseId, capture, { mode, board }), leaseId, maxBytes, call),
  }),
  defineTool({
    name: "power",
    description: `Switch the power of the leased board's slot off or on, or cycle it. On a slot that cannot cut its power, cycle resets the board through RTS instead and the answer says \`emulated: true\`. With \`capture\` (seconds, on and cycle only), the board's output from the start of the action on is recorded, and ${CAPTURE_SIZE}. \`on\` while the power is on switches nothing, so for a fresh boot use \`cycle\`, or \`on\` after \`off\`. The duration counts from the start of the action, so it includes the time the power is off and the wait for the board to come back. On a slot that cuts power, the first output after the power returns is lost and the farm's MAC check with esptool resets the board again, so the capture shows the boot after that reset, not the power-on reset (a board on USB-Serial/JTAG is not reset by the check). A timed baud switch (\`baudSwitchAfter\`) is refused; switch on \`baudSwitchPattern\`.`,
    input: z
      .strictObject({ leaseId: LeaseIdSchema, ...PowerRequestSchema.shape, maxBytes })
      .superRefine(refinePowerRequest, CAPTURE_RULES)
      .superRefine(refineMaxBytes, MAX_BYTES_RULE),
    output: PowerResultSchema,
    annotations: { ...CHANGES, destructiveHint: true },
    run: async ({ leaseId, action, board, maxBytes, ...capture }, call) => {
      const result = await call.session.ctx.client.call("powerBoard", PowerResultSchema, {
        params: { id: leaseId },
        json: { ...capture, action, ...(board === undefined ? {} : { board }) },
        extraAnswerMs: captureMs(capture),
      });
      return limited(result, leaseId, maxBytes, call);
    },
  }),
];
