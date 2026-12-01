// Flash ranges for cleanup and flash health (plan U15, KTD24): rounding to erase sectors, merging, and the erase
// counters of a board as non-overlapping segments with a cycle count each. Documented in
// docs/features/cleanup-technical.md.

import type { EraseRegion, FlashRange } from "../db/schema.ts";

/** Erase cycles a NOR flash sector is rated for (plan KTD24). */
export const RATED_ERASE_CYCLES = 100_000;

/** The erase sector of the SPI NOR flash on ESP boards: `erase-region` takes multiples of it. */
export const SECTOR_SIZE = 0x1000;

/** `range` grown to whole sectors and clipped to `limit` bytes; null when nothing of it is left. */
export function toSectors(range: FlashRange, limit = Number.POSITIVE_INFINITY): FlashRange | null {
  const start = Math.floor(range.offset / SECTOR_SIZE) * SECTOR_SIZE;
  const end = Math.min(Math.ceil((range.offset + range.size) / SECTOR_SIZE) * SECTOR_SIZE, limit);
  return end > start ? { offset: start, size: end - start } : null;
}

/** The ranges sorted, with overlapping and touching ones joined. */
export function mergeRanges(ranges: readonly FlashRange[]): FlashRange[] {
  const sorted = ranges.filter((range) => range.size > 0).sort((a, b) => a.offset - b.offset);
  const merged: FlashRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.offset <= last.offset + last.size) {
      last.size = Math.max(last.size, range.offset + range.size - last.offset);
    } else merged.push({ ...range });
  }
  return merged;
}

/** How many bytes the ranges cover. */
export const totalBytes = (ranges: readonly FlashRange[]) => ranges.reduce((sum, range) => sum + range.size, 0);

/**
 * Adds one erase cycle to every sector `ranges` cover: `regions` are the board's counters, non-overlapping and
 * sorted, each range with one count. A segment that a range covers in part is split, and neighbours that end with
 * the same count are joined again, so the list stays as short as the history allows.
 */
export function addEraseCycles(regions: readonly EraseRegion[], ranges: readonly FlashRange[]): EraseRegion[] {
  const points = new Set<number>();
  for (const each of [...regions, ...ranges]) {
    points.add(each.offset);
    points.add(each.offset + each.size);
  }
  const sorted = [...points].sort((a, b) => a - b);
  const result: EraseRegion[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const start = sorted[i] as number;
    const end = sorted[i + 1] as number;
    const inside = (range: FlashRange) => range.offset <= start && range.offset + range.size >= end;
    const before = regions.find(inside)?.cycles ?? 0;
    const cycles = before + (ranges.some(inside) ? 1 : 0);
    if (cycles === 0) continue;
    const last = result.at(-1);
    if (last !== undefined && last.offset + last.size === start && last.cycles === cycles) last.size += end - start;
    else result.push({ offset: start, size: end - start, cycles });
  }
  return result;
}

/** The highest erase count of any sector. */
export const maxCycles = (regions: readonly EraseRegion[]) => Math.max(0, ...regions.map((region) => region.cycles));
