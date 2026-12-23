// `POST /leases/:id/flash` (plan U13, R13, R15): a multipart upload of one `.bin` with its offset, or of an ESP-IDF
// build directory with its `flasher_args.json`, streamed part by part into a temporary directory of the upload
// under names the server picks, checked (size, offsets, eFuse-burning builds), and flashed by the driver as a
// lease operation, optionally with a capture. A body over the limit is refused with 413 while it arrives, never
// buffered whole. Documented in docs/features/api-technical.md.

import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  BoardyardError,
  buildPathProblem,
  type Capabilities,
  captureSettings,
  FLASH_FILE_FIELDS,
  FLASH_FILES_FIELD,
  FLASH_IMAGE_FIELD,
  type FlashOptions,
  FlashOptionsSchema,
  FlashResultSchema,
  LeaseIdSchema,
  multipartTextFields,
  normalizeBuildPath,
} from "@boardyard/shared";
import { Busboy } from "@fastify/busboy";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { board, boardSettings } from "../db/schema.ts";
import type { FlashImage } from "../drivers/contract.ts";
import { imageFromBin, imageFromBuild, MAX_IMAGE_BYTES } from "../drivers/esp/image.ts";
import { busyError } from "../leases/occupation.ts";
import { capabilitiesOf } from "./boards.ts";
import { FORM_BODY_HINT, invalidRequest } from "./errors.ts";
import { boardOf, callerOf, defineRoute, json } from "./route.ts";

/**
 * Room for the multipart framing and the text fields on top of the image limit, so an image of exactly
 * MAX_IMAGE_BYTES (a merged 16 MB flash image) still fits; the parts themselves are held to MAX_IMAGE_BYTES.
 */
export const UPLOAD_OVERHEAD_BYTES = 64 * 1024;

/** The largest request body `POST /leases/:id/flash` reads. */
export const MAX_UPLOAD_BYTES = MAX_IMAGE_BYTES + UPLOAD_OVERHEAD_BYTES;

/** Most parts of one upload: files of a build directory and text fields together. */
export const MAX_UPLOAD_PARTS = 256;

/** Longest text field. */
const MAX_FIELD_BYTES = 4096;

/** Where uploads wait while they are checked and flashed: `<dataDir>/uploads/<random>/`. */
export const UPLOADS_DIR = "uploads";

/** One uploaded file: the part it came in, its name in the upload, and where the server stored it. */
export type UploadedFile = { field: (typeof FLASH_FILE_FIELDS)[number]; name: string; path: string };

/** A received upload: the text fields (a repeated field as an array) and the files. */
export type Upload = { fields: Record<string, string | string[]>; files: UploadedFile[] };

const invalid = (message: string) =>
  new BoardyardError("invalid_request", { message, hint: FORM_BODY_HINT, details: { target: "form", issues: [] } });

const tooLarge = (limit: number) =>
  new BoardyardError("payload_too_large", {
    message: `The upload is larger than the ${limit} bytes the server reads.`,
    details: { limit },
  });

/**
 * Reads a multipart body into `dir`, a part at a time: each file goes to `part-<n>` (the client's file name is
 * only a key, never a path on disk), and text fields are kept. Refuses a `Content-Length` over `limit` before
 * reading anything, and any body once more than `limit` bytes of it have arrived. A file of the `files` parts
 * must have a relative path inside the build directory as its name (`buildPathProblem`). A file that cannot be
 * written (a full disk) ends the upload with the system error, which the route answers as `internal_error`.
 * `onField` is called with each text field as it arrives.
 */
export async function receiveUpload(
  request: Request,
  dir: string,
  limit: number,
  onField: (name: string, value: string) => void = () => {},
): Promise<Upload> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(type)) {
    throw invalid("The flash upload needs a multipart/form-data body.");
  }
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > limit) throw tooLarge(limit);
  if (request.body === null) throw invalid("The flash upload has no body.");

  const fields: Record<string, string | string[]> = {};
  const files: UploadedFile[] = [];
  const writes: Promise<void>[] = [];
  // Stops reading the body and writing the files. Destroying single streams is not enough (#216): a file stream that
  // has all its data but has not emitted `end` yet counts as finished for `pipeline`, which then waits forever for a
  // write stream that nothing ends, and a counter that has passed on the whole body no longer stops the parser.
  const stop = new AbortController();
  let failure: unknown;
  let received = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      if (received > limit) done(tooLarge(limit));
      else done(null, chunk);
    },
  });
  const fail = (error: unknown) => {
    failure ??= error;
    stop.abort();
  };
  const fileFields: readonly string[] = FLASH_FILE_FIELDS;
  const parser = Busboy({
    headers: { "content-type": type },
    preservePath: true,
    isPartAFile: (name) => name !== undefined && fileFields.includes(name),
    limits: { parts: MAX_UPLOAD_PARTS, fieldSize: MAX_FIELD_BYTES },
  });
  parser.on("field", (name, value, _nameTruncated, valueTruncated) => {
    if (valueTruncated) return fail(invalid(`The field ${name} is longer than ${MAX_FIELD_BYTES} bytes.`));
    const previous = fields[name];
    fields[name] = previous === undefined ? value : [previous, value].flat();
    onField(name, value);
  });
  parser.on("file", (field, stream, sent: string | undefined) => {
    // A part without a filename parameter has none; the build directory check then refuses it.
    const filename = sent ?? "";
    if (failure !== undefined) {
      stream.resume();
      return;
    }
    const name = field === FLASH_FILES_FIELD ? normalizeBuildPath(filename) : filename;
    const problem = field === FLASH_FILES_FIELD ? buildPathProblem(name) : null;
    if (problem !== null) {
      stream.resume();
      return fail(
        invalid(
          `The file ${JSON.stringify(filename)} of the build directory ${problem}; name each file by its path inside the directory.`,
        ),
      );
    }
    if (field === FLASH_FILES_FIELD && files.some((file) => file.field === field && file.name === name)) {
      stream.resume();
      return fail(invalid(`The build directory has ${name} twice.`));
    }
    const path = join(dir, `part-${files.length}`);
    files.push({ field: field as UploadedFile["field"], name, path });
    const write = pipeline(stream, createWriteStream(path, { flags: "wx" }), { signal: stop.signal });
    // Handled as it happens: nothing reads the file any more, so the parser would wait forever, and a rejection without
    // a handler ends the process. Other errors, a body cut off or the abort itself, come from the body's pipeline.
    write.catch((error: NodeJS.ErrnoException) => {
      if (error.syscall !== undefined) fail(error);
    });
    writes.push(write);
  });
  parser.on("partsLimit", () => fail(invalid(`The upload has more than ${MAX_UPLOAD_PARTS} parts.`)));
  try {
    const body = Readable.fromWeb(request.body as unknown as WebReadableStream<Uint8Array>);
    await pipeline(body, counter, parser, { signal: stop.signal });
    await Promise.all(writes);
  } catch (error) {
    stop.abort();
    await Promise.allSettled(writes);
    if (failure !== undefined) throw failure;
    if (error instanceof BoardyardError) throw error;
    throw invalid(`Malformed FormData request. ${error instanceof Error ? error.message : String(error)}`);
  }
  if (failure !== undefined) throw failure;
  return { fields, files };
}

/** What the board can do, as `GET /boards` reports it. */
export function boardCapabilities(services: Services, boardId: string): Capabilities {
  const row = services.repo.db
    .select({ family: board.family, efuseProtection: boardSettings.efuseProtection })
    .from(board)
    .leftJoin(boardSettings, eq(boardSettings.boardId, board.id))
    .where(eq(board.id, boardId))
    .get();
  if (!row) throw new BoardyardError("board_unavailable");
  return capabilitiesOf(row.family, row.efuseProtection ?? true, services.presence?.capabilities(row.family));
}

/**
 * The image of an upload, checked against the board: one `image` part with `offset`, or the `files` parts of a
 * build directory, whose `flasher_args.json` names the files to write; never both.
 */
export async function uploadedImage(
  upload: Upload,
  options: FlashOptions,
  policy: { flashSize: number | null; chip: string | null; efuseWritable: boolean },
): Promise<FlashImage> {
  const images = upload.files.filter((file) => file.field === FLASH_IMAGE_FIELD);
  const build = upload.files.filter((file) => file.field === FLASH_FILES_FIELD);
  if (images.length > 1) throw invalid(`Send one file in the part ${FLASH_IMAGE_FIELD}.`);
  const [image] = images;
  if (image !== undefined && build.length > 0) {
    throw invalid(`Send a single .bin in ${FLASH_IMAGE_FIELD} or a build directory in ${FLASH_FILES_FIELD}, not both.`);
  }
  if (image !== undefined) {
    if (options.offset === undefined) throw invalid("A single .bin needs offset, e.g. 0x10000.");
    return imageFromBin(await readFile(image.path), options.offset, policy, image.name || FLASH_IMAGE_FIELD);
  }
  if (build.length === 0) {
    throw invalid(
      `The upload has no image: send a .bin in the part ${FLASH_IMAGE_FIELD} with offset, or a build directory in parts ${FLASH_FILES_FIELD}.`,
    );
  }
  if (options.offset !== undefined)
    throw invalid("offset applies to a single .bin; flasher_args.json gives the offsets.");
  const files = new Map<string, Uint8Array>();
  for (const file of build) files.set(file.name, await readFile(file.path));
  return imageFromBuild(files, policy);
}

/** The multipart body in the OpenAPI document: the two file parts and FlashOptions' text fields. */
function uploadSchema() {
  const options = z.toJSONSchema(FlashOptionsSchema, { io: "input", target: "openapi-3.0", unrepresentable: "any" });
  const definitions = (options as { definitions?: Record<string, { properties?: object }> }).definitions;
  return {
    type: "object" as const,
    description:
      "One .bin in image with offset, or an ESP-IDF build directory in files (one part per file, its path inside the directory as the filename, flasher_args.json among them).",
    properties: {
      [FLASH_IMAGE_FIELD]: { type: "string" as const, format: "binary", description: "A single .bin; needs offset." },
      [FLASH_FILES_FIELD]: {
        type: "array" as const,
        items: { type: "string" as const, format: "binary" },
        description: "The files of a build directory, each named by its relative path, e.g. bootloader/bootloader.bin.",
      },
      ...(definitions?.FlashOptions?.properties ?? {}),
    },
  };
}

const route = defineRoute("flashBoard", {
  request: {
    params: z.object({ id: LeaseIdSchema }),
    // Not a zod schema, so @hono/zod-openapi adds no validator that would buffer the whole form in memory.
    body: { required: true, content: { "multipart/form-data": { schema: uploadSchema() } } },
  },
  responses: {
    200: json(
      FlashResultSchema,
      "Flashed and reset: the regions written, the log cursor at the reset, and the capture.",
    ),
  },
});

/** Removes uploads a previous run left behind (a crash during a flash). */
export async function clearUploads(dataDir: string): Promise<void> {
  await rm(join(dataDir, UPLOADS_DIR), { recursive: true, force: true });
}

/**
 * The leases with an upload being received or flashed, per lease engine (the TCP app and the admin socket's share
 * it): one upload per lease at a time, so a lease cannot fill the data directory, which the session logs share, with
 * uploads in parallel that would only be refused once received. The value is the board the upload is for, null while
 * a lease of several boards has not received the `board` field.
 */
const uploading = new WeakMap<object, Map<string, string | null>>();

export function registerFlashRoute(app: OpenAPIHono<AppEnv>, services: () => Services) {
  app.openapi(route, async (c) => {
    const { dataDir, engine, operations, repo } = services();
    const leaseId = c.req.valid("param").id;
    // Ownership, the lease's state and a running upload are checked before a byte of the body is read: an
    // operation on the lease (one runs at a time per lease) would refuse this flash anyway once it was received.
    const { state, items } = engine.useLease(callerOf(c).owner, leaseId);
    if (state !== "active") throw engine.busyError(leaseId);
    const leases = uploading.get(engine) ?? new Map<string, string | null>();
    uploading.set(engine, leases);
    const flashing = leases.get(leaseId);
    if (flashing !== undefined) throw busyError({ kind: "flash", boardId: flashing });
    leases.set(leaseId, items.length === 1 ? (items[0]?.boardId ?? null) : null);
    let dir: string | undefined;
    try {
      await mkdir(join(dataDir, UPLOADS_DIR), { recursive: true });
      dir = await mkdtemp(join(dataDir, UPLOADS_DIR, "flash-"));
      const upload = await receiveUpload(c.req.raw, dir, MAX_UPLOAD_BYTES, (name, value) => {
        // `by` sends the fields before the files, so a flash refused meanwhile can name the board of this one.
        if (name === "board" && items.some((item) => item.boardId === value)) leases.set(leaseId, value);
      });
      const parsed = FlashOptionsSchema.safeParse(multipartTextFields(upload.fields));
      if (!parsed.success) throw invalidRequest("form", parsed.error);
      const options = parsed.data;
      const lease = engine.useLease(callerOf(c).owner, leaseId);
      const boardId = boardOf(lease, options.board);
      const capabilities = boardCapabilities(services(), boardId);
      if (!capabilities.flash) throw new BoardyardError("capability_missing", { details: { capability: "flash" } });
      const target = repo.db
        .select({ chip: board.chip, flashSize: board.flashSize })
        .from(board)
        .where(eq(board.id, boardId))
        .get();
      const image = await uploadedImage(upload, options, {
        flashSize: target?.flashSize ?? null,
        chip: target?.chip ?? null,
        efuseWritable: capabilities.efuse_writable,
      });
      // The lease stays marked until the flash ends, so no second upload slips in before the lease is `busy`.
      if (!operations) throw new BoardyardError("board_unavailable");
      return c.json(await operations.flash(leaseId, boardId, image, captureSettings(options)), 200);
    } finally {
      leases.delete(leaseId);
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    }
  });
}
