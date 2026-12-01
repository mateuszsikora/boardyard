import { describe, expect, it } from "vitest";
import { addEraseCycles, maxCycles, mergeRanges, toSectors } from "../../src/cleanup/flash-ranges.ts";
import { erasePlan, PARTITION_TABLE_END, parsePartitionTable } from "../../src/cleanup/partition-table.ts";
import { IDLE_PARTITIONS, MB, partitionTable } from "./helpers.ts";

describe("parsePartitionTable", () => {
  it("reads the idle firmware's table with its MD5 entry", () => {
    const read = parsePartitionTable(partitionTable(IDLE_PARTITIONS), 4 * MB);
    expect(read).toEqual({
      ok: true,
      partitions: [
        { label: "nvs", type: 1, subtype: 2, offset: 0x9000, size: 0x6000, flags: 0 },
        { label: "factory", type: 0, subtype: 0, offset: 0x10000, size: 0x80000, flags: 0 },
        { label: "selftest", type: 1, subtype: 0xff, offset: 0x90000, size: 0x10000, flags: 0 },
      ],
    });
  });

  it("reads a table without an MD5 entry", () => {
    expect(parsePartitionTable(partitionTable(IDLE_PARTITIONS, { md5: false }), 4 * MB).ok).toBe(true);
  });

  it("refuses an erased sector, a broken magic, a wrong MD5, and an unknown flash size", () => {
    expect(parsePartitionTable(new Uint8Array(0xc00).fill(0xff), 4 * MB)).toEqual({
      ok: false,
      reason: "no partition table at 0x8000",
    });
    const broken = partitionTable(IDLE_PARTITIONS);
    broken[32] = 0x12;
    expect(parsePartitionTable(broken, 4 * MB)).toEqual({
      ok: false,
      reason: "entry 1 of the partition table has no magic",
    });
    const tampered = partitionTable(IDLE_PARTITIONS);
    tampered[8] = 0x01;
    expect(parsePartitionTable(tampered, 4 * MB)).toEqual({
      ok: false,
      reason: "the partition table's MD5 does not match",
    });
    expect(parsePartitionTable(partitionTable(IDLE_PARTITIONS), null).ok).toBe(false);
    expect(parsePartitionTable(new Uint8Array(8), 4 * MB).ok).toBe(false);
  });

  it("refuses a partition beyond the flash, one overlapping the table or another, and an empty one", () => {
    const beyond = [...IDLE_PARTITIONS, { label: "storage", type: 1, subtype: 0x82, offset: 0x100000, size: 4 * MB }];
    expect(parsePartitionTable(partitionTable(beyond), 4 * MB)).toEqual({
      ok: false,
      reason: 'partition "storage" extends beyond the 4 MB flash',
    });
    const inTable = [{ label: "nvs", type: 1, subtype: 2, offset: 0x8000, size: 0x1000 }];
    expect(parsePartitionTable(partitionTable(inTable), 4 * MB).ok).toBe(false);
    const overlap = [...IDLE_PARTITIONS, { label: "ota", type: 0, subtype: 0x10, offset: 0x80000, size: 0x20000 }];
    expect(parsePartitionTable(partitionTable(overlap), 4 * MB).ok).toBe(false);
    const empty = [{ label: "nvs", type: 1, subtype: 2, offset: 0x9000, size: 0 }];
    expect(parsePartitionTable(partitionTable(empty), 4 * MB).ok).toBe(false);
  });
});

describe("erasePlan", () => {
  const table = parsePartitionTable(partitionTable(IDLE_PARTITIONS), 16 * MB);

  it("erases 0x0 to the end of the table, every partition, and server writes, rounded to sectors", () => {
    const plan = erasePlan({
      tunnelFlashed: false,
      table,
      flashSize: 16 * MB,
      serverWrites: [{ offset: 0x200100, size: 0x10 }],
    });
    expect(plan).toEqual({
      kind: "partial",
      ranges: [
        { offset: 0, size: PARTITION_TABLE_END + 0x6000 },
        { offset: 0x10000, size: 0x90000 },
        { offset: 0x200000, size: 0x1000 },
      ],
    });
  });

  it("erases the whole flash after a tunnel flash or without a usable table", () => {
    expect(erasePlan({ tunnelFlashed: true, table, flashSize: 16 * MB, serverWrites: [] })).toEqual({
      kind: "full",
      reason: "the agent flashed through the tunnel",
    });
    expect(
      erasePlan({ tunnelFlashed: false, table: { ok: false, reason: "x" }, flashSize: 16 * MB, serverWrites: [] }),
    ).toEqual({ kind: "full", reason: "x" });
  });
});

describe("flash ranges", () => {
  it("rounds to sectors, clips, and merges touching ranges", () => {
    expect(toSectors({ offset: 0x1001, size: 2 })).toEqual({ offset: 0x1000, size: 0x1000 });
    expect(toSectors({ offset: 0x3000, size: 0x2000 }, 0x4000)).toEqual({ offset: 0x3000, size: 0x1000 });
    expect(toSectors({ offset: 0x5000, size: 0x1000 }, 0x4000)).toBeNull();
    expect(
      mergeRanges([
        { offset: 0x2000, size: 0x1000 },
        { offset: 0, size: 0x2000 },
        { offset: 0x8000, size: 0x1000 },
      ]),
    ).toEqual([
      { offset: 0, size: 0x3000 },
      { offset: 0x8000, size: 0x1000 },
    ]);
  });

  it("counts erase cycles per segment, splitting and joining segments", () => {
    let regions = addEraseCycles([], [{ offset: 0, size: 0x4000 }]);
    expect(regions).toEqual([{ offset: 0, size: 0x4000, cycles: 1 }]);
    regions = addEraseCycles(regions, [{ offset: 0x1000, size: 0x1000 }]);
    expect(regions).toEqual([
      { offset: 0, size: 0x1000, cycles: 1 },
      { offset: 0x1000, size: 0x1000, cycles: 2 },
      { offset: 0x2000, size: 0x2000, cycles: 1 },
    ]);
    regions = addEraseCycles(regions, [
      { offset: 0, size: 0x1000 },
      { offset: 0x2000, size: 0x2000 },
    ]);
    expect(regions).toEqual([{ offset: 0, size: 0x4000, cycles: 2 }]);
    expect(maxCycles(regions)).toBe(2);
    expect(maxCycles([])).toBe(0);
  });
});
