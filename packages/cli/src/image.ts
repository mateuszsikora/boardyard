// The images `by flash` and `by run` upload (plan U17, R13): a single `.bin` with its offset, or an ESP-IDF build
// directory, of which only `flasher_args.json` and the files its `flash_files` names are sent. For `run --cold`, the
// partition table of the image says where the data partitions are, and an image of erased flash (0xFF, with what
// the agent's image itself writes there) puts them back as they were after the first flash. Documented in
// docs/features/cli-technical.md.

import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { FLASH_FILES_FIELD, FLASH_IMAGE_FIELD, parseFlashOffset } from "@boardyard/shared";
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
export type ImagePart = { offset: number; name: string; data: Uint8Array };

/** An image to upload: a single `.bin` at an offset, or a build directory (synthesized ones included). */
export type LocalImage =
  | { kind: "bin"; name: string; offset: number; data: Uint8Array }
  | {
      kind: "build";
      /** Every file to upload, by its path inside the build directory, `flasher_args.json` among them. */
      files: Map<string, Uint8Array>;
      /** What `flash_files` writes where, ordered by offset. */
      parts: ImagePart[];
      /** `extra_esptool_args.chip`, when the build names it. */
      chip: string | null;
      /** The partition table's offset and file, from the build's `partition-table` entry or its `flash_files`. */
      partitionTable: { offset: number; file: string } | null;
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

function relative(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

async function readBuild(dir: string): Promise<LocalImage> {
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
  const files = new Map<string, Uint8Array>([[FLASHER_ARGS, Buffer.from(text)]]);
  const parts: ImagePart[] = [];
  for (const [key, value] of Object.entries(flashFiles)) {
    if (typeof value !== "string") throw usage(`${argsPath} lists no file name at ${key}.`);
    const name = relative(value);
    let offset: number;
    try {
      offset = parseFlashOffset(key.trim());
    } catch {
      throw usage(`${argsPath} lists ${name} at "${key}", which is not an offset.`);
    }
    let data: Uint8Array;
    try {
      data = await readFile(join(dir, name));
    } catch {
      throw usage(`${argsPath} names ${name} at ${key}, which is not in ${dir}.`);
    }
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
      partitionTable = { offset: parseFlashOffset(entry.offset.trim()), file: relative(entry.file) };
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
 * directory, or a `.bin` needs one.
 */
export async function loadImage(path: string, offset: string | undefined): Promise<LocalImage> {
  let isDirectory: boolean;
  try {
    isDirectory = (await stat(path)).isDirectory();
  } catch {
    throw usage(`No such image: ${path}.`);
  }
  if (isDirectory || basename(path) === FLASHER_ARGS) {
    if (offset !== undefined) throw usage(`--offset applies to a single .bin; ${FLASHER_ARGS} gives the offsets.`);
    return readBuild(isDirectory ? path : dirname(path));
  }
  let data: Uint8Array;
  try {
    data = await readFile(path);
  } catch (error) {
    throw usage(`${path} cannot be read: ${(error as Error).message}`);
  }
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

/** What the image writes, region by region. */
export function imageParts(image: LocalImage): ImagePart[] {
  return image.kind === "bin" ? [{ offset: image.offset, name: image.name, data: image.data }] : image.parts;
}

/** The multipart body of `POST /leases/:id/flash` for `image`, with the text fields `fields`. */
export function imageForm(image: LocalImage, fields: Record<string, string>): FormData {
  const form = new FormData();
  if (image.kind === "bin") {
    form.append(FLASH_IMAGE_FIELD, new Blob([image.data]), image.name);
    form.append("offset", hex(image.offset));
  } else {
    for (const [name, data] of image.files) form.append(FLASH_FILES_FIELD, new Blob([data]), name);
  }
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  return form;
}

/** A short description of the image for progress notes, e.g. `app.bin at 0x10000` or `3 files of flasher_args.json`. */
export function describeImage(image: LocalImage): string {
  return image.kind === "bin"
    ? `${image.name} at ${hex(image.offset)}`
    : `${image.parts.length} files of ${FLASHER_ARGS}`;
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

/**
 * The partition table `image` writes: the build's partition table file, or, in a `.bin` that covers 0x8000, the
 * bytes there. Null when the image holds none.
 */
export function partitionTableOf(image: LocalImage): Partition[] | null {
  let bytes: Uint8Array | undefined;
  if (image.kind === "build") {
    if (image.partitionTable === null) return null;
    bytes = image.files.get(image.partitionTable.file);
  } else {
    const start = DEFAULT_PARTITION_TABLE_OFFSET - image.offset;
    if (start >= 0 && start + PARTITION_ENTRY_BYTES <= image.data.length) {
      bytes = image.data.subarray(start, start + PARTITION_TABLE_BYTES);
    }
  }
  if (bytes === undefined) return null;
  const partitions = parsePartitionTable(bytes);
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
function freshContents(partition: Partition, parts: readonly ImagePart[]): Uint8Array {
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
function syntheticBuild(entries: ImagePart[], chip: string | null, base: Record<string, unknown> = {}): LocalImage {
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  const args = {
    ...base,
    flash_files: Object.fromEntries(sorted.map((entry) => [hex(entry.offset), entry.name])),
    ...(chip === null || base.extra_esptool_args !== undefined ? {} : { extra_esptool_args: { chip } }),
  };
  const files = new Map<string, Uint8Array>([[FLASHER_ARGS, Buffer.from(JSON.stringify(args, null, 2))]]);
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
 */
export function coldImage(image: LocalImage, partitions: readonly Partition[]): LocalImage {
  return syntheticBuild(
    freshPartitions(partitions, imageParts(image)),
    image.kind === "build" ? image.chip : null,
    buildArgs(image),
  );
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
