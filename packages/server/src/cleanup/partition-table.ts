// The ESP-IDF partition table as cleanup reads it at 0x8000 (plan U15): the parser, and the erase plan that
// decides between the partial erase of the flash in use and a full `erase-flash`. The binary format is ESP-IDF's
// (`gen_esp32part.py`): 32-byte entries, an optional MD5 entry, and 0xFF after the last one. Documented in
// docs/features/cleanup-technical.md.

import { createHash } from "node:crypto";
import type { FlashRange } from "../db/schema.ts";
import { mergeRanges, SECTOR_SIZE, toSectors } from "./flash-ranges.ts";

/** Where ESP-IDF puts the partition table by default; a table elsewhere is not looked for (plan U15). */
export const PARTITION_TABLE_OFFSET = 0x8000;

/** The most a partition table takes: ESP-IDF's `MAX_PARTITION_LENGTH`. */
export const PARTITION_TABLE_LENGTH = 0xc00;

/** The end of the sector that holds the table: the partial erase covers everything from 0x0 up to it. */
export const PARTITION_TABLE_END = PARTITION_TABLE_OFFSET + SECTOR_SIZE;

const ENTRY = 32;
const MAGIC = [0xaa, 0x50] as const;
const MD5_MAGIC = [0xeb, 0xeb] as const;

/** One entry of the table. */
export type Partition = { label: string; type: number; subtype: number; offset: number; size: number; flags: number };

export type PartitionTableRead = { ok: true; partitions: Partition[] } | { ok: false; reason: string };

const isErased = (bytes: Uint8Array) => bytes.every((byte) => byte === 0xff);

/**
 * Reads the entries of a partition table (at least the first one; PARTITION_TABLE_LENGTH bytes for a whole table)
 * without judging where the partitions lie. Fails without a table (erased), on an entry without the magic, on an MD5
 * entry that does not match, and when no entry is a partition. The esp driver's image check reads an upload's table
 * with it too.
 */
export function readPartitionTable(bytes: Uint8Array): PartitionTableRead {
  if (bytes.length < ENTRY) return { ok: false, reason: "the partition table could not be read" };
  if (isErased(bytes.subarray(0, ENTRY))) return { ok: false, reason: "no partition table at 0x8000" };
  const partitions: Partition[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = false;
  for (let at = 0; at + ENTRY <= Math.min(bytes.length, PARTITION_TABLE_LENGTH); at += ENTRY) {
    const entry = bytes.subarray(at, at + ENTRY);
    if (isErased(entry)) {
      end = true;
      break;
    }
    if (entry[0] === MD5_MAGIC[0] && entry[1] === MD5_MAGIC[1]) {
      const expected = Buffer.from(entry.subarray(16, 32)).toString("hex");
      const actual = createHash("md5").update(bytes.subarray(0, at)).digest("hex");
      if (expected !== actual) return { ok: false, reason: "the partition table's MD5 does not match" };
      continue;
    }
    if (entry[0] !== MAGIC[0] || entry[1] !== MAGIC[1]) {
      return { ok: false, reason: `entry ${at / ENTRY} of the partition table has no magic` };
    }
    const label = Buffer.from(entry.subarray(12, 28)).toString("latin1").replace(/\0.*$/s, "");
    partitions.push({
      label,
      type: entry[2] as number,
      subtype: entry[3] as number,
      offset: view.getUint32(at + 4, true),
      size: view.getUint32(at + 8, true),
      flags: view.getUint32(at + 28, true),
    });
  }
  if (!end && bytes.length >= PARTITION_TABLE_LENGTH) {
    return { ok: false, reason: "the partition table has no end marker" };
  }
  if (partitions.length === 0) return { ok: false, reason: "the partition table lists no partition" };
  return { ok: true, partitions };
}

/**
 * Parses the bytes read at PARTITION_TABLE_OFFSET for the erase plan. Every reason a table cannot be used is a
 * failure: those of readPartitionTable, a partition that is empty, starts inside the table's sector, overlaps another
 * or ends beyond `flashSize`, or an unknown flash size.
 */
export function parsePartitionTable(bytes: Uint8Array, flashSize: number | null): PartitionTableRead {
  const table = readPartitionTable(bytes);
  if (!table.ok) return table;
  if (flashSize === null) return { ok: false, reason: "the flash size is unknown" };
  const sorted = [...table.partitions].sort((a, b) => a.offset - b.offset);
  let previousEnd = PARTITION_TABLE_END;
  for (const partition of sorted) {
    const name = partition.label === "" ? `at 0x${partition.offset.toString(16)}` : `"${partition.label}"`;
    if (partition.size === 0) return { ok: false, reason: `partition ${name} is empty` };
    if (partition.offset < previousEnd) {
      return { ok: false, reason: `partition ${name} overlaps the partition table or another partition` };
    }
    if (partition.offset + partition.size > flashSize) {
      return { ok: false, reason: `partition ${name} extends beyond the ${flashSize / 1024 / 1024} MB flash` };
    }
    previousEnd = partition.offset + partition.size;
  }
  return table;
}

/** What the erase step does: erase `ranges` (the flash in use), or the whole flash, with the reason. */
export type ErasePlan = { kind: "partial"; ranges: FlashRange[] } | { kind: "full"; reason: string };

/**
 * The erase step's plan (plan U15): a full `erase-flash` when the agent flashed through the tunnel or the table
 * cannot be used; otherwise one range from 0x0 to the end of the table's sector (the bootloader sits at 0x0 or
 * 0x1000 depending on the chip), every partition the table lists, and every range a server-side flash wrote during
 * the lease, rounded to erase sectors and merged. The flash beyond is left alone.
 */
export function erasePlan(options: {
  tunnelFlashed: boolean;
  table: PartitionTableRead;
  flashSize: number | null;
  serverWrites: readonly FlashRange[];
}): ErasePlan {
  if (options.tunnelFlashed) return { kind: "full", reason: "the agent flashed through the tunnel" };
  if (!options.table.ok) return { kind: "full", reason: options.table.reason };
  const limit = options.flashSize ?? Number.POSITIVE_INFINITY;
  const ranges = [
    { offset: 0, size: PARTITION_TABLE_END },
    ...options.table.partitions.map(({ offset, size }) => ({ offset, size })),
    ...options.serverWrites,
  ]
    .map((range) => toSectors(range, limit))
    .filter((range): range is FlashRange => range !== null);
  return { kind: "partial", ranges: mergeRanges(ranges) };
}
