// `by flash` (plan U17, R13): upload an image that the server flashes onto a leased board, optionally with a
// capture of the board's output from the reset after flashing. Documented in docs/features/cli-user.md.

import { resolve } from "node:path";
import { type FlashResult, FlashResultSchema } from "@boardyard/shared";
import {
  CAPTURE_HELP,
  CAPTURE_OPTIONS,
  type CaptureRequest,
  captureFields,
  captureRequest,
  parseCommand,
  usage,
} from "../args.ts";
import type { Command, Context } from "../context.ts";
import { describeImage, imageForm, type LocalImage, loadImage } from "../image.ts";
import { captureText } from "../output.ts";

const HELP = `Usage: by flash LEASE IMAGE [--offset OFFSET] [--board BOARD_ID] [capture] [--json]

Upload IMAGE and have the server flash it onto the leased board, then reset it. IMAGE is an ESP-IDF build
directory (or its flasher_args.json), or a single .bin. A .bin goes to --offset; without it, an application
image goes to 0x10000 and a merged image (bootloader first) to 0x0. With --capture, the board's output from
the reset on is printed (--json: the flash result with the capture).

  --offset OFFSET     Flash offset of a single .bin, e.g. 0x10000.
  --board BOARD_ID    The board of a lease that holds several.

${CAPTURE_HELP}`;

export const FLASH_OPTIONS = {
  ...CAPTURE_OPTIONS,
  offset: { type: "string" },
  board: { type: "string" },
} as const;

/** Flashes `image` onto the lease's board (`board` when it holds several), with the capture fields `capture`. */
export async function flashImage(
  ctx: Context,
  leaseId: string,
  image: LocalImage,
  capture: CaptureRequest,
  board?: string,
): Promise<FlashResult> {
  const fields = captureFields(capture);
  if (board !== undefined) fields.board = board;
  return ctx.client.call("flashBoard", FlashResultSchema, {
    params: { id: leaseId },
    form: imageForm(image, fields),
  });
}

/** The note after a flash: what was written, and whether the read-back check passed. */
export function describeFlash(result: FlashResult): string {
  const regions = result.written.map((region) => `0x${region.offset.toString(16)} (${region.size} bytes)`).join(", ");
  return `Flashed ${result.boardId}: ${regions}; ${result.verified ? "verified" : "NOT verified"}.`;
}

export const flashCommand: Command = {
  name: "flash",
  summary: "Flash an image onto a leased board, optionally capturing its output.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, FLASH_OPTIONS);
    const [leaseId, path, ...rest] = parsed.positionals;
    if (leaseId === undefined || path === undefined) throw usage("by flash needs a lease ID and an image.");
    if (rest.length > 0) throw usage(`by flash takes a lease ID and an image, not also ${rest[0]}.`);
    const capture = captureRequest(parsed.values);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const image = await loadImage(resolve(ctx.cwd, path), parsed.values.offset);
        ctx.out.note(`Flashing ${describeImage(image)} onto lease ${leaseId}…`);
        const result = await flashImage(ctx, leaseId, image, capture, parsed.values.board);
        ctx.out.note(describeFlash(result));
        ctx.out.result(result, () => (result.capture === null ? "" : captureText(result.capture)));
        return 0;
      },
    };
  },
};
