// The images `by flash` and `by run` upload (plan U17, R13): a single `.bin` with its offset, or an ESP-IDF build
// directory, of which only `flasher_args.json` and the files its `flash_files` names are sent, and the `.bin` files
// `--part OFFSET=FILE` adds, sent as one synthesized build directory. For `run --cold`, the
// partition table of the image says where the data partitions are, and an image of erased flash (0xFF, with what
// the agent's image itself writes there) puts them back as they were after the first flash. Documented in
// docs/features/cli-technical.md.

import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  BoardyardError,
  buildPathProblem,
  FLASH_FILES_FIELD,
  FLASH_IMAGE_FIELD,
  FLASH_SECTOR_BYTES,
  MAX_FLASH_IMAGE_BYTES,
  normalizeBuildPath,
  parseFlashOffset,
} from "@boardyard/shared";
import { usage } from "./args.ts";

export const FLASHER_ARGS = "flasher_args.json";

/** The offset of an application image when --offset is not given. */
export const DEFAULT_APP_OFFSET = 0x10000;

/** Where ESP-IDF puts the partition table unless configured otherwise. */
export const DEFAULT_PARTITION_TABLE_OFFSET = 0x8000;

/** The largest partition table: 0xC00 bytes, 32 per entry. */
const PARTITION_TABLE_BYTES = 0xc00;
const PARTITION_ENTRY_BYTES = 32;
const PARTITION_MAGIC = 0x50aa;
const MD5_MAGIC = 0xebeb;
const DATA_TYPE = 0x01;

/**
 * The data partition subtypes `--cold` erases: `phy` (0x01), `nvs` (0x02), and the file systems `fat` (0x81),
 * `spiffs` (0x82) and `littlefs` (0x83). OTA data, core dumps, NVS keys and eFuse emulation are left alone.
 */
export const COLD_SUBTYPES: ReadonlyMap<number, string> = new Map([
  [0x01, "phy"],
  [0x02, "nvs"],
  [0x81, "fat"],
  [0x82, "spiffs"],
  [0x83, "littlefs"],
]);

/** One region the image writes. */
export type ImagePart = { offset: number; name: string; data: Uint8Array<ArrayBuffer> };

/** An image to upload: a single `.bin` at an offset, or a build directory (synthesized ones included). */
export type LocalImage =
  | { kind: "bin"; name: string; offset: number; data: Uint8Array<ArrayBuffer> }
  | {
      kind: "build";
      /** Every file to upload, by its path inside the build directory, `flasher_args.json` among them. */
      files: Map<string, Uint8Array<ArrayBuffer>>;
      /** What `flash_files` writes where, ordered by offset. */
      parts: ImagePart[];
      /** `extra_esptool_args.chip`, when the build names it. */
      chip: string | null;
      /** The partition table's offset and file, from the build's `partition-table` entry or its `flash_files`. */
      partitionTable: { offset: number; file: string } | null;
      /** What progress notes call the image, for one put together from `--part`; else `N files of flasher_args.json`. */
      label?: string;
    };

export type Partition = { label: string; type: number; subtype: number; offset: number; size: number };

const hex = (value: number) => `0x${value.toString(16)}`;

/** An app image (esp_app_desc_t's magic word follows the image and segment headers), at byte 32. */
function isAppImage(data: Uint8Array): boolean {
  return data[0] === 0xe9 && data.length >= 36 && Buffer.from(data).readUInt32LE(32) === 0xabcd5432;
}

/** True when `data` holds a partition table entry at 0x8000, as a merged image written at 0x0 does. */
function hasPartitionTableAt0x8000(data: Uint8Array): boolean {
  return (
    data.length >= DEFAULT_PARTITION_TABLE_OFFSET + PARTITION_ENTRY_BYTES &&
    Buffer.from(data.buffer, data.byteOffset, data.length).readUInt16LE(DEFAULT_PARTITION_TABLE_OFFSET) ===
      PARTITION_MAGIC
  );
}

/**
 * Where a `.bin` goes when --offset is not given: 0x10000 for an application image, 0x0 for a merged image (one
 * with the bootloader's 0xE9 at 0x0 or at 0x1000, as on the ESP32, and a partition table at 0x8000). Null for
 * anything else, a bootloader alone included, so the caller asks for --offset.
 */
export function defaultOffset(data: Uint8Array): number | null {
  if (isAppImage(data)) return DEFAULT_APP_OFFSET;
  const bootloader = data[0] === 0xe9 || data[0x1000] === 0xe9;
  if (bootloader && hasPartitionTableAt0x8000(data)) return 0;
  return null;
}

/** Throws `payload_too_large` (exit 2) with the server's own message for an image of more bytes than it accepts. */
function checkBytes(size: number): void {
  if (size <= MAX_FLASH_IMAGE_BYTES) return;
  throw new BoardyardError("payload_too_large", {
    message: `The image is ${size} bytes, more than the ${MAX_FLASH_IMAGE_BYTES} bytes the server accepts.`,
    details: { limit: MAX_FLASH_IMAGE_BYTES, size },
  });
}

/**
 * The bytes of the files at `paths` together, without reading them; one that cannot be looked up counts as 0, and
 * reading it then says why.
 */
async function bytesOnDisk(paths: readonly string[]): Promise<number> {
  const sizes = await Promise.all(
    paths.map((path) =>
      stat(path).then(
        (file) => file.size,
        () => 0,
      ),
    ),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

/** How much of a pipe or device is read at a time. */
const PIPE_READ_BYTES = 64 * 1024;

/**
 * Reads one file of an image; `unreadable` makes the usage error of one that cannot be read. A pipe or a device has no
 * size before it is read and may never end, so reading it stops with `payload_too_large` once it alone is over
 * MAX_FLASH_IMAGE_BYTES, without the size, which is then not known.
 */
async function readImageFile(path: string, unreadable: (cause: Error) => string): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    if ((await stat(path)).isFile()) return await readFile(path);
    // Not a stream, which reads ahead: a read that waits for a silent pipe would keep `by` from exiting.
    const file = await open(path);
    const buffer = Buffer.alloc(PIPE_READ_BYTES);
    try {
      while (size <= MAX_FLASH_IMAGE_BYTES) {
        const { bytesRead } = await file.read(buffer, 0, PIPE_READ_BYTES, null);
        if (bytesRead === 0) break;
        // A copy: the next read overwrites the buffer, and a slow pipe gives far less than a full one at a time.
        chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
        size += bytesRead;
      }
    } finally {
      await file.close();
    }
  } catch (error) {
    throw usage(unreadable(error as Error));
  }
  if (size > MAX_FLASH_IMAGE_BYTES) {
    throw new BoardyardError("payload_too_large", {
      message: `The image is more than the ${MAX_FLASH_IMAGE_BYTES} bytes the server accepts.`,
      details: { limit: MAX_FLASH_IMAGE_BYTES },
    });
  }
  return Buffer.concat(chunks);
}

async function readBuild(dir: string, partBytes: number): Promise<LocalImage> {
  const argsPath = join(dir, FLASHER_ARGS);
  let text: string;
  try {
    text = await readFile(argsPath, "utf8");
  } catch {
    throw usage(`${dir} is a directory without ${FLASHER_ARGS}; give an ESP-IDF build directory or a .bin file.`);
  }
  let root: Record<string, unknown>;
  try {
    root = JSON.parse(text) as Record<string, unknown>;
  } catch (error) {
    throw usage(`${argsPath} is not valid JSON: ${(error as Error).message}`);
  }
  const flashFiles = root?.flash_files;
  if (typeof flashFiles !== "object" || flashFiles === null || Array.isArray(flashFiles)) {
    throw usage(`${argsPath} has no flash_files object.`);
  }
  const files = new Map<string, Uint8Array<ArrayBuffer>>([[FLASHER_ARGS, Buffer.from(text)]]);
  const entries: { key: string; offset: number; name: string }[] = [];
  for (const [key, value] of Object.entries(flashFiles)) {
    if (typeof value !== "string") throw usage(`${argsPath} lists no file name at ${key}.`);
    const name = normalizeBuildPath(value);
    const problem = buildPathProblem(name);
    if (problem !== null) {
      throw usage(
        `${argsPath} names ${JSON.stringify(value)} at ${key}, which ${problem}; files are named by their path inside the build directory.`,
      );
    }
    let offset: number;
    try {
      offset = parseFlashOffset(key.trim());
    } catch {
      throw usage(`${argsPath} lists ${name} at "${key}", which is not an offset.`);
    }
    entries.push({ key, offset, name });
  }
  checkBytes(partBytes + (await bytesOnDisk(entries.map((entry) => join(dir, entry.name)))));
  const parts: ImagePart[] = [];
  for (const { key, offset, name } of entries) {
    const data = await readImageFile(
      join(dir, name),
      () => `${argsPath} names ${name} at ${key}, which is not in ${dir}.`,
    );
    files.set(name, data);
    parts.push({ offset, name, data });
  }
  parts.sort((a, b) => a.offset - b.offset);
  const extra = root.extra_esptool_args as { chip?: unknown } | undefined;
  const chip = typeof extra?.chip === "string" && extra.chip.trim() !== "" ? extra.chip.trim() : null;
  const entry = root["partition-table"] as { offset?: unknown; file?: unknown } | undefined;
  let partitionTable: { offset: number; file: string } | null = null;
  if (typeof entry?.offset === "string" && typeof entry.file === "string") {
    try {
      partitionTable = { offset: parseFlashOffset(entry.offset.trim()), file: normalizeBuildPath(entry.file) };
    } catch {
      partitionTable = null;
    }
  }
  partitionTable ??= (() => {
    const part = parts.find((p) => basename(p.name) === "partition-table.bin");
    return part === undefined ? null : { offset: part.offset, file: part.name };
  })();
  return { kind: "build", files, parts, chip, partitionTable };
}

/**
 * Reads the image at `path`: a build directory (or its `flasher_args.json`), or a `.bin` written at `offset`, else at
 * `defaultOffset`. Throws a usage error (exit 2) when the path cannot be read, an offset is given for a build
 * directory, or a `.bin` needs one, and `payload_too_large` before reading an image that, with the `partBytes` of the
 * files flashed next to it, is larger than the server accepts.
 */
export async function loadImage(path: string, offset: string | undefined, partBytes = 0): Promise<LocalImage> {
  let isDirectory: boolean;
  let size: number;
  try {
    const found = await stat(path);
    isDirectory = found.isDirectory();
    size = found.size;
  } catch {
    throw usage(`No such image: ${path}.`);
  }
  if (isDirectory || basename(path) === FLASHER_ARGS) {
    if (offset !== undefined) throw usage(`--offset applies to a single .bin; ${FLASHER_ARGS} gives the offsets.`);
    return readBuild(isDirectory ? path : dirname(path), partBytes);
  }
  checkBytes(size + partBytes);
  const data = await readImageFile(path, (cause) => `${path} cannot be read: ${cause.message}`);
  if (data.length === 0) throw usage(`${path} is empty.`);
  let at: number | null;
  if (offset !== undefined) at = parseFlashOffset(offset);
  else at = defaultOffset(data);
  if (at === null) {
    throw usage(
      `${basename(path)} is neither an application image nor a merged image with a partition table, so by cannot tell its offset; pass --offset, e.g. --offset 0x10000 (0x1000 for an ESP32 bootloader).`,
    );
  }
  return { kind: "bin", name: basename(path), offset: at, data };
}

/** At most this many parts are named one by one in progress notes. */
const LABELLED_PARTS = 4;

/** One extra file of an image: where to write which file (`--part OFFSET=FILE`, or `parts` of the MCP tool flash). */
export type PartSpec = { offset: number; path: string };

/**
 * Reads `--part OFFSET=FILE`, e.g. `0x610000=data.bin`. A FILE that starts with `~/` is taken from the home directory,
 * since shells leave a `~` after `=` as it is. Throws a usage error (exit 2) for anything else.
 */
export function parsePartSpec(spec: string): PartSpec {
  const at = spec.indexOf("=");
  const offset = at < 0 ? "" : spec.slice(0, at).trim();
  const path = at < 0 ? "" : spec.slice(at + 1);
  if (offset === "" || path === "") {
    throw usage(`--part takes OFFSET=FILE, e.g. --part 0x610000=data.bin, not ${spec}.`);
  }
  return { offset: parseFlashOffset(offset), path: path.startsWith("~/") ? join(homedir(), path.slice(2)) : path };
}

/** A name for `wanted` that `taken` does not hold yet: the file name, else the file name after its offset. */
function freeName(wanted: string, offset: number, taken: ReadonlySet<string>): string {
  if (!taken.has(wanted)) return wanted;
  const named = `${hex(offset)}-${wanted}`;
  if (!taken.has(named)) return named;
  for (let n = 2; ; n++) if (!taken.has(`${named}-${n}`)) return `${named}-${n}`;
}

/** Throws a usage error (exit 2) when two parts share a flash erase sector, which the server would refuse. */
function checkOverlaps(parts: readonly ImagePart[], shown: ReadonlyMap<ImagePart, string>): void {
  const sorted = [...parts].sort((a, b) => a.offset - b.offset);
  sorted.forEach((part, index) => {
    const next = sorted[index + 1];
    if (next === undefined) return;
    const end = part.offset + part.data.length;
    if (next.offset < Math.ceil(end / FLASH_SECTOR_BYTES) * FLASH_SECTOR_BYTES) {
      throw usage(
        `${shown.get(part) ?? part.name} at ${hex(part.offset)} ends at ${hex(end)} and shares a 4 KB flash erase sector with ${shown.get(next) ?? next.name} at ${hex(next.offset)}; parts must not overlap.`,
      );
    }
  });
}

/**
 * Returns `image` once `checkBytes` accepts what was read: a pipe (`<(…)` in a shell) has no size before it is read.
 */
function checkSize(image: LocalImage): LocalImage {
  checkBytes(imageBytes(image));
  return image;
}

/**
 * The image `by flash` and `by run` upload: IMAGE (`path`, read by `loadImage` with `offset`), the files of
 * `--part` (`parts`), or both. One part alone is a `.bin` at its offset; anything else with a part is a synthesized build
 * directory that keeps the keys of IMAGE's `flasher_args.json` and its partition table entry. A part's file keeps its
 * base name unless another file of the upload has it (`freeName`). Throws a usage error (exit 2) without IMAGE or a part,
 * for an offset without IMAGE, for a file that cannot be read, and for parts that share an erase sector, and
 * `payload_too_large` for an image over MAX_FLASH_IMAGE_BYTES (`checkBytes`), before its files are read when their sizes
 * are known.
 */
export async function loadImageWithParts(
  cwd: string,
  path: string | undefined,
  offset: string | undefined,
  parsed: readonly PartSpec[],
): Promise<LocalImage> {
  if (path === undefined && parsed.length === 0) {
    throw usage(
      "Give an image: a build directory, a .bin, or .bin files each at its own offset (--part OFFSET=FILE in by, parts in by mcp).",
    );
  }
  if (path === undefined && offset !== undefined) {
    throw usage("The offset applies to a single .bin image; give each part its own offset instead.");
  }
  const partBytes = await bytesOnDisk(parsed.map((spec) => resolve(cwd, spec.path)));
  if (path === undefined) checkBytes(partBytes);
  const image = path === undefined ? null : await loadImage(resolve(cwd, path), offset, partBytes);
  if (parsed.length === 0 && image !== null) return checkSize(image);
  const base = image === null ? [] : imageParts(image);
  const taken = new Set(base.map((part) => part.name));
  taken.add(FLASHER_ARGS);
  const shown = new Map<ImagePart, string>();
  const added: ImagePart[] = [];
  for (const spec of parsed) {
    const file = resolve(cwd, spec.path);
    const data = await readImageFile(
      file,
      (cause) => `${spec.path}, the part at ${hex(spec.offset)}, cannot be read: ${cause.message}`,
    );
    if (data.length === 0) throw usage(`${spec.path}, the part at ${hex(spec.offset)}, is an empty file.`);
    const name = freeName(basename(file), spec.offset, taken);
    taken.add(name);
    const part = { offset: spec.offset, name, data };
    shown.set(part, spec.path);
    added.push(part);
  }
  const all = [...base, ...added];
  checkOverlaps(all, shown);
  const [only] = added;
  if (image === null && added.length === 1 && only !== undefined) {
    return checkSize({ kind: "bin", name: only.name, offset: only.offset, data: only.data });
  }
  const chip = image?.kind === "build" ? image.chip : null;
  const sorted = [...all].sort((a, b) => a.offset - b.offset);
  const label =
    sorted.length <= LABELLED_PARTS
      ? sorted.map((part) => `${shown.get(part) ?? part.name} at ${hex(part.offset)}`).join(", ")
      : `${sorted.length} files`;
  // The build's own files keep their names, so its partition table entry still names the right file.
  const partitionTable = image?.kind === "build" ? image.partitionTable : null;
  return checkSize({ ...syntheticBuild(all, chip, image === null ? {} : buildArgs(image)), partitionTable, label });
}

/** What the image writes, region by region. */
export function imageParts(image: LocalImage): ImagePart[] {
  return image.kind === "bin" ? [{ offset: image.offset, name: image.name, data: image.data }] : image.parts;
}

/**
 * The multipart body of `POST /leases/:id/flash` for `image`, with the text fields `fields` first: the server then
 * knows the board while the files still arrive, and can name it to an operation it refuses meanwhile.
 */
export function imageForm(image: LocalImage, fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  if (image.kind === "bin") {
    form.append(FLASH_IMAGE_FIELD, new Blob([image.data]), image.name);
    form.append("offset", hex(image.offset));
  } else {
    for (const [name, data] of image.files) form.append(FLASH_FILES_FIELD, new Blob([data]), name);
  }
  return form;
}

/** A short description of the image for progress notes, e.g. `app.bin at 0x10000` or `3 files of flasher_args.json`. */
export function describeImage(image: LocalImage): string {
  if (image.kind === "bin") return `${image.name} at ${hex(image.offset)}`;
  return image.label ?? `${image.parts.length} files of ${FLASHER_ARGS}`;
}

/** Reads an ESP-IDF partition table: its entries up to the MD5 entry or the first empty one. */
export function parsePartitionTable(data: Uint8Array): Partition[] {
  const buffer = Buffer.from(data.buffer, data.byteOffset, Math.min(data.length, PARTITION_TABLE_BYTES));
  const partitions: Partition[] = [];
  for (let at = 0; at + PARTITION_ENTRY_BYTES <= buffer.length; at += PARTITION_ENTRY_BYTES) {
    const magic = buffer.readUInt16LE(at);
    if (magic === MD5_MAGIC || magic === 0xffff) break;
    if (magic !== PARTITION_MAGIC) break;
    const label = buffer
      .subarray(at + 12, at + 28)
      .toString("latin1")
      .replace(/\0.*$/s, "");
    partitions.push({
      label,
      type: buffer.readUInt8(at + 2),
      subtype: buffer.readUInt8(at + 3),
      offset: buffer.readUInt32LE(at + 4),
      size: buffer.readUInt32LE(at + 8),
    });
  }
  return partitions;
}

/** The bytes a part writes from 0x8000 on, when it covers 0x8000. */
function bytesAt0x8000(part: ImagePart): Uint8Array<ArrayBuffer> | undefined {
  const start = DEFAULT_PARTITION_TABLE_OFFSET - part.offset;
  if (start < 0 || start + PARTITION_ENTRY_BYTES > part.data.length) return undefined;
  return part.data.subarray(start, start + PARTITION_TABLE_BYTES);
}

/** True when `data` starts with a partition table entry. */
const startsWithPartitionTable = (data: Uint8Array) =>
  data.length >= PARTITION_ENTRY_BYTES && data[0] === (PARTITION_MAGIC & 0xff) && data[1] === PARTITION_MAGIC >> 8;

/**
 * The partition table `image` writes and its offset, found as partitionTableOf says; undefined when it holds none. Cut
 * to the table: its file can go on, for example with everything from 0x8000 to the end of the flash.
 */
function tableBytes(image: LocalImage): { offset: number; data: Uint8Array<ArrayBuffer> } | undefined {
  if (image.kind === "build" && image.partitionTable !== null) {
    const data = image.files.get(image.partitionTable.file);
    return data === undefined
      ? undefined
      : { offset: image.partitionTable.offset, data: data.subarray(0, PARTITION_TABLE_BYTES) };
  }
  const parts = imageParts(image);
  const own = parts.find((part) => startsWithPartitionTable(part.data));
  if (own !== undefined) return { offset: own.offset, data: own.data.subarray(0, PARTITION_TABLE_BYTES) };
  const data = parts.map(bytesAt0x8000).find((found) => found !== undefined);
  return data === undefined ? undefined : { offset: DEFAULT_PARTITION_TABLE_OFFSET, data };
}

/**
 * The partition table `image` writes: the build's partition table file, else a part that starts with a partition
 * table entry (a table given with `--part`, at whatever offset), else the bytes at 0x8000 of a part that covers it
 * (a merged image). Null when the image holds none.
 */
export function partitionTableOf(image: LocalImage): Partition[] | null {
  const table = tableBytes(image);
  if (table === undefined) return null;
  const partitions = parsePartitionTable(table.data);
  return partitions.length === 0 ? null : partitions;
}

/** The partitions `--cold` erases, ordered by offset. */
export function coldPartitions(partitions: readonly Partition[]): Partition[] {
  return partitions
    .filter((p) => p.type === DATA_TYPE && COLD_SUBTYPES.has(p.subtype) && p.size > 0)
    .sort((a, b) => a.offset - b.offset);
}

/** The name of a data partition in notes, e.g. `nvs (nvs at 0x9000)`. */
export function describePartition(partition: Partition): string {
  return `${partition.label} (${COLD_SUBTYPES.get(partition.subtype) ?? hex(partition.subtype)} at ${hex(partition.offset)})`;
}

/** The contents of `partition` right after the first flash: 0xFF, except where `parts` write. */
function freshContents(partition: Partition, parts: readonly ImagePart[]): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(partition.size).fill(0xff);
  const end = partition.offset + partition.size;
  for (const part of parts) {
    const from = Math.max(part.offset, partition.offset);
    const to = Math.min(part.offset + part.data.length, end);
    if (from < to) data.set(part.data.subarray(from - part.offset, to - part.offset), from - partition.offset);
  }
  return data;
}

/**
 * A build directory that writes `entries`. `base`, the `flasher_args.json` of the agent's build, keeps every key but
 * `flash_files` (its `write_flash_args`, the `encrypted` flags of its entries), so the server's checks see the
 * build as it is.
 */
function syntheticBuild(
  entries: ImagePart[],
  chip: string | null,
  base: Record<string, unknown> = {},
): Extract<LocalImage, { kind: "build" }> {
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  const args = {
    ...base,
    flash_files: Object.fromEntries(sorted.map((entry) => [hex(entry.offset), entry.name])),
    ...(chip === null || base.extra_esptool_args !== undefined ? {} : { extra_esptool_args: { chip } }),
  };
  const files = new Map<string, Uint8Array<ArrayBuffer>>([[FLASHER_ARGS, Buffer.from(JSON.stringify(args, null, 2))]]);
  for (const entry of sorted) files.set(entry.name, entry.data);
  return { kind: "build", files, parts: sorted, chip, partitionTable: null };
}

const eraseName = (partition: Partition) =>
  `by-cold/${partition.label || hex(partition.offset)}-${hex(partition.offset)}.bin`;

/** The `flasher_args.json` of a build, for `syntheticBuild` to keep its keys. */
function buildArgs(image: LocalImage): Record<string, unknown> {
  const args = image.kind === "build" ? image.files.get(FLASHER_ARGS) : undefined;
  return args === undefined ? {} : (JSON.parse(Buffer.from(args).toString("utf8")) as Record<string, unknown>);
}

/** Each partition as it is right after the first flash of `parts`: 0xFF, with what `parts` write there. */
function freshPartitions(partitions: readonly Partition[], parts: readonly ImagePart[]): ImagePart[] {
  return partitions.map((partition) => ({
    offset: partition.offset,
    name: eraseName(partition),
    data: freshContents(partition, parts),
  }));
}

/**
 * The data partitions as they were after the first flash of `image`, for the rounds after the first: one file per
 * partition, 0xFF where the image writes nothing there. One upload, so the board resets once, into the next round.
 * When a partition starts with an ESP image, such as a coprocessor's firmware, the image's partition table goes with
 * it: the server takes firmware for another chip only in a data partition of the upload's own table.
 */
export function coldImage(image: LocalImage, partitions: readonly Partition[]): LocalImage {
  const files = freshPartitions(partitions, imageParts(image));
  const table = files.some((file) => file.data[0] === 0xe9) ? tableBytes(image) : undefined;
  if (table !== undefined) files.push({ ...table, name: "by-cold/partition-table.bin" });
  return syntheticBuild(files, image.kind === "build" ? image.chip : null, buildArgs(image));
}

/**
 * The first flash of a cold run: `image` with every data partition in the state `coldImage` writes, so a board whose
 * last cleanup left data behind (a reset-only cleanup) starts from the same state as every later round. The parts of
 * the image are cut around the partitions, which are sector-aligned, so no two parts share an erase sector.
 */
export function coldFirstImage(image: LocalImage, partitions: readonly Partition[]): LocalImage {
  if (partitions.length === 0) return image;
  const parts = imageParts(image);
  const pieces: ImagePart[] = [];
  for (const part of parts) {
    let from = part.offset;
    const end = part.offset + part.data.length;
    for (const partition of partitions) {
      const pStart = partition.offset;
      const pEnd = partition.offset + partition.size;
      if (pEnd <= from || pStart >= end) continue;
      if (pStart > from) pieces.push(piece(part, from, pStart));
      from = Math.max(from, pEnd);
    }
    if (from < end) pieces.push(piece(part, from, end));
  }
  return syntheticBuild(
    [...pieces, ...freshPartitions(partitions, parts)],
    image.kind === "build" ? image.chip : null,
    buildArgs(image),
  );
}

/** The bytes of `part` from flash address `from` to `to`; the whole part keeps its name. */
function piece(part: ImagePart, from: number, to: number): ImagePart {
  const whole = from === part.offset && to === part.offset + part.data.length;
  return {
    offset: from,
    name: whole ? part.name : `by-cold/${basename(part.name)}-${hex(from)}.bin`,
    data: part.data.subarray(from - part.offset, to - part.offset),
  };
}

/** Bytes an image uploads, all its parts together. */
export function imageBytes(image: LocalImage): number {
  return imageParts(image).reduce((sum, part) => sum + part.data.length, 0);
}
