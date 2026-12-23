// `by run` (plan U17, R23): acquire, flash with a capture, and release in one command, releasing on every way out,
// Ctrl+C, SIGTERM and a closed stdout included. `--repeat N` flashes once and then resets and captures N-1 more
// times in the same lease, so N runs cost one cleanup; `--cold` erases the data partitions before every round.
// Documented in docs/features/cli-user.md.

import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  BoardDetailSchema,
  BoardyardError,
  CaptureSchema,
  ErrorDetailSchema,
  FlashResultSchema,
  type Lease,
  LeaseSchema,
  LogCursorSchema,
  MAX_FLASH_IMAGE_BYTES,
  OperationIdSchema,
} from "@boardyard/shared";
import { z } from "zod";
import {
  CAPTURE_HELP,
  CAPTURE_OPTIONS,
  type CaptureRequest,
  captureRequest,
  integerFlag,
  leaseWish,
  parseCommand,
  SELECTOR_HELP,
  SELECTOR_OPTIONS,
  usage,
} from "../args.ts";
import { type Command, type Context, INTERRUPTS, Interrupted } from "../context.ts";
import {
  coldFirstImage,
  coldImage,
  coldPartitions,
  describeImage,
  describePartition,
  imageBytes,
  type LocalImage,
  loadImageWithParts,
  type PartSpec,
  parsePartSpec,
  partitionTableOf,
} from "../image.ts";
import { acquire, describeLease, releasedNote, releaseLease } from "../lease.ts";
import { logText } from "../output.ts";
import { describeFlash, flashImage, noteWarning } from "./flash.ts";
import { resetBoard } from "./reset.ts";

const HELP = `Usage: by run [selector] [IMAGE] [--part OFFSET=FILE]... [--capture DURATION] [--repeat N [--cold]] [--out DIR] [--json]

Lease a board, flash IMAGE onto it with a capture, print the capture, and release the lease. The lease is
released however the command ends, also on Ctrl+C, on SIGTERM and when the reader of its output goes away
(by run … | head). IMAGE is an ESP-IDF build directory (or its flasher_args.json) or a single .bin, as for
by flash.

  --offset OFFSET     Flash offset of a single .bin (see by flash --help).
  --part OFFSET=FILE  Also write the .bin FILE at OFFSET; repeat for each file. With --part alone, IMAGE may be
                      left out: --part 0x0=bootloader.bin --part 0x8000=partition-table.bin --part 0x10000=app.bin.
                      Only the files are uploaded, never the erased flash between them.
  --repeat N          Flash once, then reset and capture again, N captures in all, in the same lease (one
                      cleanup for all of them). Needs --capture. Only the first round is a first boot (NVS
                      initialised, PHY calibrated, file system formatted); later rounds are warm boots and
                      print something else, unless --cold.
  --cold              Before every round, erase the data partitions (nvs, phy, fat, spiffs, littlefs) of the
                      image's partition table, so each round boots like the first. Needs a build directory
                      or a merged image that contains the partition table.
  --out DIR           Write each round's capture to DIR/round-N.log (raw: round-N.bin) and print the paths.
                      Without it, captures go to stdout, each after a "--- round N/M ---" line when N > 1.

${CAPTURE_HELP}
${SELECTOR_HELP}`;

const RoundSchema = z.object({
  round: z.int().positive(),
  operation: z.enum(["flash", "reset"]).describe("flash for the first round and for every --cold round."),
  operationId: OperationIdSchema,
  logCursor: LogCursorSchema,
  capture: CaptureSchema.nullable(),
  warning: z
    .string()
    .nullable()
    .describe("The flash's or reset's warning: e.g. the board's USB device did not come back after the reset."),
});
export type Round = z.infer<typeof RoundSchema>;

/** What `by run --json` prints: one object, also when a round failed or the command was interrupted. */
export const RunResultSchema = z.object({
  lease: LeaseSchema.describe("The lease as granted."),
  boardId: z.string(),
  flash: z.object({
    written: FlashResultSchema.shape.written,
    verified: z.boolean(),
  }),
  repeat: z.int().positive(),
  cold: z.boolean(),
  rounds: z.array(RoundSchema).describe("The rounds that completed, in order."),
  released: z
    .boolean()
    .describe(
      "True when the lease has ended released, by this release or an earlier one; false when the release failed (noted on stderr) or the lease had ended for another reason.",
    ),
  error: ErrorDetailSchema.nullable().describe("Why the run stopped before its last round."),
  interrupted: z.enum(INTERRUPTS).nullable(),
});
export type RunResult = z.infer<typeof RunResultSchema>;

const RUN_OPTIONS = {
  ...SELECTOR_OPTIONS,
  ...CAPTURE_OPTIONS,
  offset: { type: "string" },
  part: { type: "string", multiple: true },
  repeat: { type: "string" },
  cold: { type: "boolean" },
  out: { type: "string" },
} as const;

type Plan = {
  path: string | undefined;
  offset: string | undefined;
  parts: PartSpec[];
  capture: CaptureRequest;
  repeat: number;
  cold: boolean;
  out?: string;
};

/** The most rounds one `by run` does. */
export const MAX_REPEAT = 100;

/** What `by run` flashes: the first flash, and with `--cold` the flash of every later round. */
type Images = {
  image: LocalImage;
  first: LocalImage;
  erase: LocalImage | null;
  /** The end of the last data partition `--cold` writes, which the board's flash must reach; null without. */
  coldEnd: number | null;
};

/**
 * Loads the image and, with `--cold`, the images that erase the data partitions; refuses, before anything is leased,
 * an image larger than the server accepts and, with `--cold`, one without a partition table and cold uploads over the
 * same limit.
 */
async function prepareImages(ctx: Context, plan: Plan): Promise<Images> {
  const image = await loadImageWithParts(ctx.cwd, plan.path, plan.offset, plan.parts);
  if (!plan.cold) return { image, first: image, erase: null, coldEnd: null };
  const table = partitionTableOf(image);
  if (table === null) {
    throw usage(
      "--cold needs the image's partition table: pass the ESP-IDF build directory, a merged image that contains the table at 0x8000, or the table with --part.",
    );
  }
  const partitions = coldPartitions(table);
  if (partitions.length === 0) {
    ctx.out.note("The partition table has no nvs, phy or file system partition; --cold erases nothing.");
    return { image, first: image, erase: null, coldEnd: null };
  }
  const first = coldFirstImage(image, partitions);
  const erase = coldImage(image, partitions);
  for (const upload of [first, erase]) {
    const size = imageBytes(upload);
    if (size > MAX_FLASH_IMAGE_BYTES) {
      throw new BoardyardError("payload_too_large", {
        message: `--cold would upload ${size} bytes in one flash, the data partitions (${partitions.map(describePartition).join(", ")}) each in full, more than the ${MAX_FLASH_IMAGE_BYTES} bytes the server accepts.`,
        hint: "Run without --cold, or make the file system partitions smaller.",
        details: { limit: MAX_FLASH_IMAGE_BYTES, size },
      });
    }
  }
  ctx.out.note(`--cold erases before every round: ${partitions.map(describePartition).join(", ")}.`);
  const coldEnd = Math.max(...partitions.map((partition) => partition.offset + partition.size));
  return { image, first, erase, coldEnd };
}

/**
 * Refuses, before the first flash, a `--cold` partition table that reaches past the leased board's flash: the
 * server would refuse the upload anyway, with a message about the image rather than about --cold.
 */
async function checkFlashSize(ctx: Context, lease: Lease, coldEnd: number): Promise<void> {
  const boardId = lease.items[0]?.board.id;
  if (boardId === undefined) return;
  const board = await ctx.client.call("getBoard", BoardDetailSchema, { params: { id: boardId } });
  if (board.flashSize !== null && coldEnd > board.flashSize) {
    throw new BoardyardError("invalid_request", {
      message: `The partition table's data partitions end at 0x${coldEnd.toString(16)}, past the end of ${boardId}'s ${board.flashSize / (1024 * 1024)} MB flash, so --cold cannot erase them.`,
      hint: "Build for this board's flash size, or select a board with a larger flash.",
      details: { boardId, flashSize: board.flashSize, end: coldEnd },
    });
  }
}

async function emitRound(ctx: Context, plan: Plan, round: Round): Promise<void> {
  if (round.capture === null) return;
  const text = logText(round.capture.log);
  if (plan.out !== undefined) {
    const file = join(
      resolve(ctx.cwd, plan.out),
      `round-${round.round}.${round.capture.log.format === "raw" ? "bin" : "log"}`,
    );
    try {
      await writeFile(file, text);
    } catch (error) {
      throw new BoardyardError("internal_error", {
        message: `The capture of round ${round.round} cannot be written to ${file}: ${(error as Error).message}`,
        hint: "Check that the --out directory is writable and its disk has room.",
        retryable: false,
      });
    }
    ctx.out.stream(`${file}\n`);
    return;
  }
  if (plan.repeat > 1) ctx.out.stream(`--- round ${round.round}/${plan.repeat} ---\n`);
  ctx.out.stream(text);
}

/**
 * Runs the rounds, adding each to `result.rounds` before it is printed, and counting it in `progress.completed`
 * only once it is printed or written to --out, so that a capture --out cannot write is the round that failed.
 */
async function runRounds(
  ctx: Context,
  plan: Plan,
  images: Images,
  lease: Lease,
  result: RunResult,
  progress: { completed: number },
): Promise<void> {
  if (images.coldEnd !== null) await checkFlashSize(ctx, lease, images.coldEnd);
  ctx.out.note(`Round 1/${plan.repeat}: flashing ${describeImage(images.image)}…`);
  const flashed = await flashImage(ctx, lease.id, images.first, plan.capture);
  ctx.out.note(describeFlash(flashed));
  noteWarning(ctx, flashed);
  result.flash = { written: flashed.written, verified: flashed.verified };
  const firstRound: Round = {
    round: 1,
    operation: "flash",
    operationId: flashed.operationId,
    logCursor: flashed.logCursor,
    capture: flashed.capture,
    warning: flashed.warning,
  };
  result.rounds.push(firstRound);
  await emitRound(ctx, plan, firstRound);
  progress.completed = 1;
  for (let n = 2; n <= plan.repeat; n++) {
    let round: Round;
    if (images.erase !== null) {
      ctx.out.note(`Round ${n}/${plan.repeat}: erasing the data partitions and resetting…`);
      const done = await flashImage(ctx, lease.id, images.erase, plan.capture);
      round = {
        round: n,
        operation: "flash",
        operationId: done.operationId,
        logCursor: done.logCursor,
        capture: done.capture,
        warning: done.warning,
      };
    } else {
      ctx.out.note(`Round ${n}/${plan.repeat}: resetting…`);
      const done = await resetBoard(ctx, lease.id, plan.capture);
      round = {
        round: n,
        operation: "reset",
        operationId: done.operationId,
        logCursor: done.logCursor,
        capture: done.capture,
        warning: done.warning,
      };
    }
    noteWarning(ctx, round);
    result.rounds.push(round);
    await emitRound(ctx, plan, round);
    progress.completed = n;
  }
}

/**
 * How the last note of `by run` says the run ended, given the rounds that completed: `3 of 3 rounds completed`
 * (`the run completed` without --repeat), `round 2/3 failed: operation_failed` (`the run failed: …`), or
 * `interrupted by SIGINT in round 1/3` (`interrupted by SIGINT`).
 */
export function runOutcome(
  repeat: number,
  completed: number,
  failure: Interrupted | BoardyardError | undefined,
): string {
  const round = `${completed + 1}/${repeat}`;
  if (failure === undefined) return repeat > 1 ? `${completed} of ${repeat} rounds completed` : "the run completed";
  if (failure instanceof Interrupted) {
    return repeat > 1 ? `interrupted by ${failure.signal} in round ${round}` : `interrupted by ${failure.signal}`;
  }
  return repeat > 1 ? `round ${round} failed: ${failure.code}` : `the run failed: ${failure.code}`;
}

/** A failure as `by run` reports it: an Interrupted or a BoardyardError as they are, anything else as a bug. */
function asReported(error: unknown): Interrupted | BoardyardError {
  if (error instanceof Interrupted || error instanceof BoardyardError) return error;
  return new BoardyardError("internal_error", {
    message: `by run failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
    hint: "This is a bug in by; the lease was released.",
    retryable: false,
    cause: error,
  });
}

async function run(ctx: Context, plan: Plan, wish: ReturnType<typeof leaseWish>): Promise<number> {
  const images = await prepareImages(ctx, plan);
  if (plan.out !== undefined) {
    const dir = resolve(ctx.cwd, plan.out);
    try {
      await mkdir(dir, { recursive: true });
    } catch (error) {
      throw usage(`--out ${dir} cannot be used as a directory: ${(error as Error).message}`);
    }
  }
  const lease = await acquire(ctx, wish);
  ctx.out.note(describeLease(lease));
  const leasedAt = Date.now();
  const result: RunResult = {
    lease,
    boardId: lease.items[0]?.board.id ?? "",
    flash: { written: [], verified: false },
    repeat: plan.repeat,
    cold: plan.cold,
    rounds: [],
    released: false,
    error: null,
    interrupted: null,
  };
  let failure: Interrupted | BoardyardError | undefined;
  const progress = { completed: 0 };
  try {
    await runRounds(ctx, plan, images, lease, result, progress);
  } catch (error) {
    failure = asReported(error);
  }
  // Released on every way out, before the command ends: after an error, and after Ctrl+C, whose signal this does
  // not use. The last note names the board, the time held and how the run ended, as by exec's does.
  try {
    await releaseLease(ctx, lease.id);
    result.released = true;
    ctx.out.note(
      releasedNote(
        lease.id,
        result.boardId,
        Date.now() - leasedAt,
        runOutcome(plan.repeat, progress.completed, failure),
      ),
    );
  } catch (error) {
    // A lease that ended for another reason is reported by its own error, not as a failed release, as by exec does.
    if (!(error instanceof BoardyardError && error.code === "lease_ended")) {
      ctx.out.note(`Could not release lease ${lease.id}: ${(error as Error).message}`);
    }
    failure ??= asReported(error);
  }
  if (failure instanceof Interrupted) result.interrupted = failure.signal;
  else if (failure !== undefined) result.error = failure.toBody().error;
  ctx.out.result(result, () => "");
  if (failure !== undefined) throw failure;
  return 0;
}

export const runCommand: Command = {
  name: "run",
  summary: "Acquire, flash with a capture, and release in one; --repeat for several boots.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, RUN_OPTIONS);
    const [path, ...rest] = parsed.positionals;
    const parts = (parsed.values.part ?? []).map(parsePartSpec);
    if (path === undefined && parts.length === 0) {
      throw usage("by run needs an image: a build directory, a .bin, or --part OFFSET=FILE.");
    }
    if (rest.length > 0) throw usage(`by run takes one image, not also ${rest[0]}.`);
    const wish = leaseWish(parsed.values);
    const capture = captureRequest(parsed.values);
    const repeat = parsed.values.repeat === undefined ? 1 : integerFlag("--repeat", parsed.values.repeat);
    if (repeat < 1 || repeat > MAX_REPEAT) throw usage(`--repeat takes 1 to ${MAX_REPEAT}, not ${repeat}.`);
    if (repeat > 1 && capture.capture === undefined) throw usage("--repeat needs --capture: each round is a capture.");
    const plan: Plan = {
      path,
      offset: parsed.values.offset,
      parts,
      capture,
      repeat,
      cold: parsed.values.cold === true,
      ...(parsed.values.out === undefined ? {} : { out: parsed.values.out }),
    };
    return { globals: parsed.values, run: (ctx) => run(ctx, plan, wish) };
  },
};
