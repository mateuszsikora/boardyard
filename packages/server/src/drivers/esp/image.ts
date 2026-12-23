// The images the esp driver flashes (plan U7, plan R13, plan R15): a single `.bin` with its offset, or the build
// directory of an ESP-IDF project, whose `flasher_args.json` lists the files and their offsets (esptool does not
// read that file, plan KTD6). Every upload is checked before it reaches a board: the chip it is built for, its size,
// its offsets against the board's flash, and, unless the board is `efuse_writable`, the signs that it would enable
// flash encryption or secure boot, which burn eFuses for good. Documented in docs/features/boards-technical.md.

import { crc32 } from "node:zlib";
import {
  BoardyardError,
  buildPathProblem,
  FLASH_SECTOR_BYTES,
  FlashOffsetSchema,
  MAX_FLASH_IMAGE_BYTES,
  MAX_FLASH_OFFSET,
  normalizeBuildPath,
} from "@boardyard/shared";
import {
  PARTITION_TABLE_LENGTH,
  PARTITION_TABLE_OFFSET,
  type Partition,
  readPartitionTable,
} from "../../cleanup/partition-table.ts";
import type { FlashImage } from "../contract.ts";

/** The most an image may hold, all parts together, unless the caller sets another limit: the API's limit. */
export const MAX_IMAGE_BYTES = MAX_FLASH_IMAGE_BYTES;

/** The file of an ESP-IDF build directory that lists what to flash where. */
export const FLASHER_ARGS = "flasher_args.json";

/** A Secure Boot v2 image ends in a 4 KB sector with room for three 1216-byte signature blocks (espsecure). */
export const SIGNATURE_SECTOR_BYTES = 4096;
const SIGNATURE_BLOCK_BYTES = 1216;
const SIGNATURE_BLOCK_MAGIC = 0xe7;
/** 2: RSA-PSS; 3: ECDSA. */
const SIGNATURE_BLOCK_VERSIONS = [0x02, 0x03];
/** The CRC32 of the block's first 1196 bytes follows them, little-endian. */
const SIGNATURE_CRC_OFFSET = 1196;

/** An ESP image, a bootloader or an application, starts with `esp_image_header_t` (ESP-IDF's esp_app_format.h). */
const ESP_IMAGE_MAGIC = 0xe9;
const ESP_IMAGE_HEADER_BYTES = 24;
const ESP_IMAGE_MAX_SEGMENTS = 16;
/** The header's `chip_id`, 16 bits, little-endian. */
const ESP_IMAGE_CHIP_ID_OFFSET = 12;
/** Where the chips' bootloaders lie in flash: 0x1000 on the ESP32 and -S2, 0x2000 on the -P4, -C5, -H4 and -S31. */
const BOOTLOADER_OFFSETS = [0x0, 0x1000, 0x2000];
/** The partition types whose contents the board's own chip runs or reads at boot: app, bootloader, partition table. */
const BOOT_PARTITION_TYPES = [0x00, 0x02, 0x03];
/** Where ESP-IDF puts the application by default. */
const DEFAULT_APP_OFFSET = 0x10000;
/** The chip each `chip_id` stands for, as `ImagePolicy.chip` names it: esptool's `IMAGE_CHIP_ID` of every target. */
const ESP_IMAGE_CHIPS: ReadonlyMap<number, string> = new Map([
  [0, "esp32"],
  [2, "esp32s2"],
  [5, "esp32c3"],
  [9, "esp32s3"],
  [12, "esp32c2"],
  [13, "esp32c6"],
  [16, "esp32h2"],
  [18, "esp32p4"],
  [20, "esp32c61"],
  [23, "esp32c5"],
  [25, "esp32h21"],
  [28, "esp32h4"],
  [31, "esp32e22"],
  [32, "esp32s31"],
]);

/** What the image is checked against. */
export type ImagePolicy = {
  /** The board's flash size in bytes, from its probe; null when unknown. The 32-bit address limit always applies. */
  flashSize: number | null;
  /** The board's chip (`esp32c6`); an image for another chip is refused. Null or absent: not checked. */
  chip?: string | null;
  /** The board may have its eFuses written (docs/spec.md, "Protection against permanent damage"). */
  efuseWritable: boolean;
  /** Default MAX_IMAGE_BYTES. */
  maxBytes?: number;
};

/** A checked image: what to write, and the chip a build directory names (null for a `.bin`). */
export type CheckedImage = FlashImage & { chip: string | null };

/** One file of `flasher_args.json`. */
export type FlasherFile = { offset: number; file: string; encrypted: boolean };

export type FlasherArgs = {
  /** `flash_files`, ordered by offset, each `encrypted` when an entry of the build marks it so. */
  files: FlasherFile[];
  /** `extra_esptool_args.chip`, e.g. `esp32c6`; null when missing. */
  chip: string | null;
  /** `write_flash_args` asks esptool to encrypt (`--encrypt`, `--encrypt-files`). */
  encrypt: boolean;
};

type Part = { name: string; offset: number; data: Uint8Array };

const invalid = (message: string, details?: Record<string, unknown>) =>
  new BoardyardError("invalid_request", details === undefined ? { message } : { message, details });

const hex = (value: number) => `0x${value.toString(16)}`;

function sizeText(bytes: number): string {
  const mb = 1024 * 1024;
  if (bytes % mb === 0) return `${bytes / mb} MB`;
  if (bytes % 1024 === 0) return `${bytes / 1024} KB`;
  return `${bytes} bytes`;
}

/**
 * An offset as `flasher_args.json` writes it (`"0x10000"`, read by the API's FlashOffsetSchema after trimming) or
 * as a number, from 0 to MAX_FLASH_OFFSET (flash addresses are 32 bits); null for anything else.
 */
export function parseOffset(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 && value <= MAX_FLASH_OFFSET ? value : null;
  }
  if (typeof value !== "string") return null;
  const parsed = FlashOffsetSchema.safeParse(value.trim());
  return parsed.success ? parsed.data : null;
}

const isTrue = (value: unknown) => value === true || (typeof value === "string" && value.toLowerCase() === "true");

/**
 * Parses an ESP-IDF `flasher_args.json`: `flash_files` (offset → file), the per-image entries (`"app": { "offset",
 * "file", "encrypted" }`) for their `encrypted` flag, `write_flash_args` for `--encrypt`, and
 * `extra_esptool_args.chip`. Throws an `invalid_request` BoardyardError when the file is not what ESP-IDF writes.
 */
export function parseFlasherArgs(text: string): FlasherArgs {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw invalid(`${FLASHER_ARGS} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw invalid(`${FLASHER_ARGS} is not a JSON object.`);
  }
  const root = json as Record<string, unknown>;
  const flashFiles = root.flash_files;
  if (typeof flashFiles !== "object" || flashFiles === null || Array.isArray(flashFiles)) {
    throw invalid(`${FLASHER_ARGS} has no flash_files object.`);
  }
  const encrypted = new Set<string>();
  for (const [key, entry] of Object.entries(root)) {
    if (key === "flash_files" || typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const { file, offset, encrypted: flag } = entry as Record<string, unknown>;
    if (typeof file === "string" && isTrue(flag)) encrypted.add(`${parseOffset(offset)}:${normalizeBuildPath(file)}`);
  }
  const files: FlasherFile[] = [];
  for (const [key, file] of Object.entries(flashFiles)) {
    const offset = parseOffset(key);
    if (offset === null) throw invalid(`${FLASHER_ARGS} lists a file at "${key}", which is not an offset.`);
    if (typeof file !== "string" || file.trim() === "") {
      throw invalid(`${FLASHER_ARGS} lists no file name at offset ${key}.`);
    }
    const path = normalizeBuildPath(file);
    const problem = buildPathProblem(path);
    if (problem !== null) {
      throw invalid(
        `${FLASHER_ARGS} names ${JSON.stringify(file)} at ${key}, which ${problem}; files are named by their path inside the build directory.`,
        { file, offset },
      );
    }
    files.push({ offset, file: path, encrypted: encrypted.has(`${offset}:${path}`) });
  }
  if (files.length === 0) throw invalid(`${FLASHER_ARGS} lists no files in flash_files.`);
  files.sort((a, b) => a.offset - b.offset);
  // An entry marked encrypted whose file flash_files leaves out still says the build encrypts.
  const listed = new Set(files.map((entry) => `${entry.offset}:${entry.file}`));
  const unlisted = [...encrypted].filter((key) => !listed.has(key));
  const args = Array.isArray(root.write_flash_args) ? root.write_flash_args : [];
  const encrypt =
    unlisted.length > 0 || args.some((arg) => typeof arg === "string" && /^--encrypt(?:$|[-_]files$)/.test(arg.trim()));
  const extra = root.extra_esptool_args;
  const chip =
    typeof extra === "object" && extra !== null && typeof (extra as { chip?: unknown }).chip === "string"
      ? (extra as { chip: string }).chip.trim() || null
      : null;
  return { files, chip, encrypt };
}

/** A complete Intel HEX record can contain up to 255 payload bytes and five framing bytes. */
function startsWithIntelHexRecord(data: Uint8Array): boolean {
  if (data[0] !== 0x3a) return false;
  const maxLineLength = 1 + 2 * (255 + 5);
  let end = 1;
  while (end < data.length && end <= maxLineLength && data[end] !== 0x0a && data[end] !== 0x0d) end++;
  if (end > maxLineLength) return false;
  const digits = Buffer.from(data.buffer, data.byteOffset + 1, end - 1).toString("latin1");
  if (!/^(?:[0-9a-fA-F]{2}){5,260}$/.test(digits)) return false;
  const record = Buffer.from(digits, "hex");
  return (
    record.length === 5 + record.readUInt8(0) &&
    record.readUInt8(3) <= 5 &&
    record.reduce((sum, byte) => sum + byte, 0) % 256 === 0
  );
}

/** espsecure puts the signature slots in the final 4096 bytes, including when it signs without padding. */
export function hasSecureBootV2Signature(data: Uint8Array): boolean {
  if (data.length < SIGNATURE_SECTOR_BYTES) return false;
  const sector = data.subarray(data.length - SIGNATURE_SECTOR_BYTES);
  for (let offset = 0; offset + SIGNATURE_BLOCK_BYTES <= sector.length; offset += SIGNATURE_BLOCK_BYTES) {
    const block = sector.subarray(offset, offset + SIGNATURE_BLOCK_BYTES);
    if (block[0] !== SIGNATURE_BLOCK_MAGIC || !SIGNATURE_BLOCK_VERSIONS.includes(block[1] ?? -1)) continue;
    const stored = new DataView(block.buffer, block.byteOffset + SIGNATURE_CRC_OFFSET, 4).getUint32(0, true);
    if (crc32(block.subarray(0, SIGNATURE_CRC_OFFSET)) === stored) return true;
  }
  return false;
}

/**
 * The chip an ESP image is built for, from its header at byte `at`; null for data that is not one (a file system, NVS
 * data) and for a chip ID esptool does not know. A real image has 1 to 16 segments, so other data that starts with
 * the magic byte rarely passes for one.
 */
export function imageChip(data: Uint8Array, at = 0): string | null {
  if (data.length < at + ESP_IMAGE_HEADER_BYTES || data[at] !== ESP_IMAGE_MAGIC) return null;
  const segments = data[at + 1] ?? 0;
  if (segments === 0 || segments > ESP_IMAGE_MAX_SEGMENTS) return null;
  const id = new DataView(data.buffer, data.byteOffset).getUint16(at + ESP_IMAGE_CHIP_ID_OFFSET, true);
  return ESP_IMAGE_CHIPS.get(id) ?? null;
}

/**
 * The chip a file to flash is built for, or null. A merged image written at 0x0 starts with 0xFF padding when its
 * chip's bootloader lies further on; its chip is that of the bootloader, the first thing after the padding.
 */
function partChip({ offset, data }: Part): string | null {
  const at = offset === 0 ? BOOTLOADER_OFFSETS.find((start) => data[start] !== 0xff) : 0;
  return at === undefined ? null : imageChip(data, at);
}

/**
 * The partition table an image writes, or null: at 0x8000, in a file of its own or inside a merged image, else in the
 * first file that starts with one, since a build can move it (CONFIG_PARTITION_TABLE_OFFSET).
 */
function partitionsOf(parts: Part[]): Partition[] | null {
  const starts = [...parts.map(({ offset }) => PARTITION_TABLE_OFFSET - offset), ...parts.map(() => 0)];
  for (const [index, at] of starts.entries()) {
    const data = parts[index % parts.length]?.data;
    if (data === undefined || at < 0 || at >= data.length) continue;
    const table = readPartitionTable(data.subarray(at, at + PARTITION_TABLE_LENGTH));
    if (table.ok) return table.partitions;
  }
  return null;
}

/** Added to the hint when the server cannot tell whether a file goes to a data partition. */
const STORED_FIRMWARE_HINT =
  "To store firmware for another chip in a data partition, flash the board's partition table with it, e.g. --part 0x8000=partition-table.bin (parts of the MCP tool flash).";

/** The part lies in a partition the board's chip does not boot from: a data one, or one of a type the project defines. */
const isStored = ({ offset, data }: Part, partitions: Partition[]) =>
  partitions.some(
    (partition) =>
      !BOOT_PARTITION_TYPES.includes(partition.type) &&
      offset >= partition.offset &&
      offset + data.length <= partition.offset + partition.size,
  );

/**
 * Refuses an image when `flasher_args.json` (`buildChip`) or the header of a file names another chip than the
 * board's. A file in a data partition of the image's own table is left out: it can be firmware the board passes on to
 * another chip, such as an ESP32-P4's ESP32-C6 coprocessor. When several chips are named the image fits no board, so
 * the message names the file and the hint no other board.
 */
function checkChip(parts: Part[], buildChip: string | null, boardChip: string): void {
  const partitions = partitionsOf(parts);
  const files = parts
    .filter((part) => partitions === null || !isStored(part, partitions))
    .map((part) => ({ name: part.name, offset: part.offset, chip: partChip(part) }));
  const chips = [...new Set([buildChip, ...files.map((file) => file.chip)])].filter((chip) => chip !== null);
  const other = chips.find((chip) => chip !== boardChip);
  if (other === undefined) return;
  const wrong = files.find((file) => file.chip !== null && file.chip !== boardChip);
  const mixed = chips.length > 1;
  const chip = wrong?.chip ?? other;
  const hint = mixed
    ? `The image mixes builds for ${chips.join(" and ")}: build all of it for ${boardChip} (idf.py set-target ${boardChip}).`
    : `Build for ${boardChip} (idf.py set-target ${boardChip}), or lease an ${chip} board for this build.`;
  // At the offset of a bootloader or the default one of the application, a file is that and not meant for storage.
  const maybeStored =
    partitions === null && wrong !== undefined && ![...BOOTLOADER_OFFSETS, DEFAULT_APP_OFFSET].includes(wrong.offset);
  throw new BoardyardError("invalid_request", {
    message:
      mixed && wrong !== undefined
        ? `${wrong.name} is built for ${chip}, and the board is an ${boardChip}.`
        : `The build is for ${chip}, and the board is an ${boardChip}.`,
    hint: maybeStored ? `${hint} ${STORED_FIRMWARE_HINT}` : hint,
    details: { buildChip: chip, boardChip, ...(wrong === undefined ? {} : { file: wrong.name }) },
  });
}

/**
 * A single `.bin` to write at `offset`; `name` (the uploaded file's name) is what messages call it. The file cannot
 * say whether it enables encryption; only a signature shows.
 */
export function imageFromBin(data: Uint8Array, offset: number, policy: ImagePolicy, name: string): CheckedImage {
  if (parseOffset(offset) === null) {
    throw invalid(`The offset ${offset} is not a flash offset.`, { offset });
  }
  return check([{ name, offset, data }], policy, { chip: null, encrypted: [] });
}

/**
 * The image of an ESP-IDF build directory: `files` holds the uploaded files by their path inside the directory
 * (`flasher_args.json`, `bootloader/bootloader.bin`, …), and its `flasher_args.json` says which to write where.
 */
export function imageFromBuild(files: ReadonlyMap<string, Uint8Array>, policy: ImagePolicy): CheckedImage {
  const byPath = new Map([...files].map(([path, data]) => [normalizeBuildPath(path), data]));
  const argsFile = byPath.get(FLASHER_ARGS);
  if (argsFile === undefined) throw invalid(`The upload has no ${FLASHER_ARGS}.`);
  const args = parseFlasherArgs(new TextDecoder().decode(argsFile));
  const parts: Part[] = [];
  for (const entry of args.files) {
    const data = byPath.get(entry.file);
    if (data === undefined) {
      throw invalid(`${FLASHER_ARGS} names ${entry.file} at ${hex(entry.offset)}, which the upload does not contain.`, {
        file: entry.file,
        offset: entry.offset,
      });
    }
    parts.push({ name: entry.file, offset: entry.offset, data });
  }
  const encrypted = args.files.filter((entry) => entry.encrypted).map((entry) => entry.file);
  if (args.encrypt && encrypted.length === 0) encrypted.push(FLASHER_ARGS);
  return check(parts, policy, { chip: args.chip, encrypted });
}

function check(parts: Part[], policy: ImagePolicy, build: { chip: string | null; encrypted: string[] }): CheckedImage {
  for (const part of parts) {
    if (part.data.length === 0) throw invalid(`${part.name} is empty.`, { file: part.name });
  }
  if (policy.chip != null) checkChip(parts, build.chip, policy.chip);
  const limit = policy.maxBytes ?? MAX_IMAGE_BYTES;
  const total = parts.reduce((sum, part) => sum + part.data.length, 0);
  if (total > limit) {
    throw new BoardyardError("payload_too_large", {
      message: `The image is ${total} bytes, more than the ${limit} bytes the server accepts.`,
      details: { limit, size: total },
    });
  }
  const sorted = [...parts].sort((a, b) => a.offset - b.offset);
  sorted.forEach((part, index) => {
    if (startsWithIntelHexRecord(part.data)) {
      throw invalid(`${part.name} starts with an Intel HEX record. Supply a raw binary.`, {
        file: part.name,
      });
    }
    const end = part.offset + part.data.length;
    if (end > MAX_FLASH_OFFSET + 1) {
      throw invalid(`${part.name} at ${hex(part.offset)} exceeds the 32-bit flash address space.`, {
        file: part.name,
        offset: part.offset,
        end,
      });
    }
    if (policy.flashSize !== null && end > policy.flashSize) {
      throw invalid(
        `${part.name} at ${hex(part.offset)} ends at ${hex(end)}, past the end of the board's ${sizeText(policy.flashSize)} flash.`,
        { file: part.name, offset: part.offset, end, flashSize: policy.flashSize },
      );
    }
    const next = sorted[index + 1];
    if (next !== undefined && next.offset < Math.ceil(end / FLASH_SECTOR_BYTES) * FLASH_SECTOR_BYTES) {
      throw invalid(
        `${part.name} at ${hex(part.offset)} shares a flash erase sector with ${next.name} at ${hex(next.offset)}.`,
        {
          file: part.name,
          offset: part.offset,
          overlaps: next.name,
        },
      );
    }
  });
  if (!policy.efuseWritable) {
    const [encrypted] = build.encrypted;
    if (encrypted !== undefined) {
      throw new BoardyardError("image_rejected", {
        reason: "flash_encryption",
        message:
          encrypted === FLASHER_ARGS
            ? `${FLASHER_ARGS} asks esptool to encrypt: the build enables flash encryption, which burns eFuses.`
            : `${FLASHER_ARGS} marks ${encrypted} as encrypted: the build enables flash encryption, which burns eFuses.`,
        details: { file: encrypted },
      });
    }
    const signed = parts.find((part) => hasSecureBootV2Signature(part.data));
    if (signed !== undefined) {
      throw new BoardyardError("image_rejected", {
        reason: "secure_boot",
        message: `${signed.name} ends in a Secure Boot v2 signature block: the build enables secure boot, which burns eFuses.`,
        details: { file: signed.name },
      });
    }
  }
  return {
    parts: parts.map((part) => ({ offset: part.offset, data: part.data })),
    chip: build.chip,
  };
}
