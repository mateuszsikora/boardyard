// `by flash` (plan U17, R13): upload an image that the server flashes onto a leased board, optionally with a
// capture of the board's output from the reset after flashing. Documented in docs/features/cli-user.md.

import { type FlashResult, FlashResultSchema } from "@boardyard/shared";
import {
  CAPTURE_HELP,
  CAPTURE_OPTIONS,
  type CaptureRequest,
  captureFields,
  captureMs,
  captureRequest,
  parseCommand,
  usage,
} from "../args.ts";
import type { Command, Context } from "../context.ts";
import { describeImage, imageBytes, imageForm, type LocalImage, loadImageWithParts, parsePartSpec } from "../image.ts";
import { logText } from "../output.ts";

const HELP = `Usage: by flash LEASE [IMAGE] [--offset OFFSET] [--part OFFSET=FILE]... [--board BOARD_ID] [capture] [--json]

Upload IMAGE and have the server flash it onto the leased board, then reset it. IMAGE is an ESP-IDF build
directory (or its flasher_args.json), or a single .bin. A .bin goes to --offset; without it, an application
image goes to 0x10000 and a merged image (bootloader first) to 0x0. With --capture, the board's output from
the reset on is printed (--json: the flash result with the capture).

  --offset OFFSET     Flash offset of a single .bin, e.g. 0x10000.
  --part OFFSET=FILE  Also write the .bin FILE at OFFSET; repeat for each file. With --part alone, IMAGE may be
                      left out: --part 0x0=bootloader.bin --part 0x8000=partition-table.bin --part 0x10000=app.bin.
                      Only the files are uploaded, never the erased flash between them.
  --board BOARD_ID    The board of a lease that holds several. A lease runs one flash, reset or power action at a
                      time, so flash its boards one after another.

${CAPTURE_HELP}`;

export const FLASH_OPTIONS = {
  ...CAPTURE_OPTIONS,
  offset: { type: "string" },
  part: { type: "string", multiple: true },
  board: { type: "string" },
} as const;

/**
 * How long writing `bytes` takes at least: sent uncompressed at the esp driver's 460800 baud (10 bits a byte). A flash
 * adds it to the 300 s every answer may take, so a large image that writes slowly is not reported as `server_timeout`
 * while the server still writes it; 16 MiB adds about 6 minutes.
 */
export function flashWriteMs(bytes: number): number {
  return Math.ceil((bytes * 10 * 1000) / 460_800);
}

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
    extraAnswerMs: flashWriteMs(imageBytes(image)) + captureMs(capture),
  });
}

/** The note after a flash: what was written, and whether the read-back check passed. */
export function describeFlash(result: FlashResult): string {
  const regions = result.written.map((region) => `0x${region.offset.toString(16)} (${region.size} bytes)`).join(", ");
  return `Flashed ${result.boardId}: ${regions}; ${result.verified ? "verified" : "NOT verified"}.`;
}

/** Prints the answer's `warning` of a flash or reset, when it has one, as a note on stderr. */
export function noteWarning(ctx: Context, result: { warning: string | null }): void {
  if (result.warning !== null) ctx.out.note(`Warning: ${result.warning}`);
}

export const flashCommand: Command = {
  name: "flash",
  summary: "Flash an image onto a leased board, optionally capturing its output.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, FLASH_OPTIONS);
    const [leaseId, path, ...rest] = parsed.positionals;
    const parts = (parsed.values.part ?? []).map(parsePartSpec);
    if (leaseId === undefined || (path === undefined && parts.length === 0)) {
      throw usage("by flash needs a lease ID and an image: a build directory, a .bin, or --part OFFSET=FILE.");
    }
    if (rest.length > 0) throw usage(`by flash takes a lease ID and an image, not also ${rest[0]}.`);
    const capture = captureRequest(parsed.values);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const image = await loadImageWithParts(ctx.cwd, path, parsed.values.offset, parts);
        ctx.out.note(`Flashing ${describeImage(image)} onto lease ${leaseId}…`);
        const result = await flashImage(ctx, leaseId, image, capture, parsed.values.board);
        ctx.out.note(describeFlash(result));
        noteWarning(ctx, result);
        ctx.out.result(result, () => (result.capture === null ? "" : logText(result.capture.log)));
        return 0;
      },
    };
  },
};
