// The disk guard (plan U8, KTD7): checks free space on the data directory's file system periodically, stops every
// session log's recording with a gap marker when it falls below the floor, so SQLite is never starved of space,
// and resumes recording with a second marker once space is back above the floor plus a margin. Documented in
// docs/features/serial-logs-technical.md.

import { statfs } from "node:fs/promises";
import type { Clock, TimeoutHandle } from "../clock.ts";
import type { Logger } from "../log.ts";

/** Recording stops below this much free space. */
export const DISK_FLOOR_BYTES = 256 * 1024 * 1024;
/** Recording resumes once free space is this much above the floor, so it does not flap around it. */
export const DISK_RESUME_MARGIN_BYTES = 64 * 1024 * 1024;
/** How often free space is checked. */
export const DISK_CHECK_INTERVAL_MS = 10_000;

/** Bytes available to the server on the file system of `path` (`statfs`: free blocks for unprivileged users). */
export async function freeBytesOf(path: string): Promise<number> {
  const stats = await statfs(path);
  return stats.bavail * stats.bsize;
}

/** What the guard stops and resumes: a `SessionLogWriter`. */
export interface Guarded {
  pause(detail: string): void;
  resume(detail: string): void;
}

export type DiskGuardOptions = {
  /** A path on the file system to watch: the data directory. */
  path: string;
  clock: Clock;
  floorBytes?: number;
  resumeMarginBytes?: number;
  intervalMs?: number;
  /** Measures free space; `freeBytesOf` by default. */
  freeBytes?: (path: string) => Promise<number>;
  onChecked?: (underPressure: boolean) => void;
  logger?: Logger;
};

const mib = (bytes: number) => `${Math.floor(bytes / (1024 * 1024))} MiB`;

export class DiskGuard {
  readonly #options: DiskGuardOptions;
  readonly #floor: number;
  readonly #resumeAt: number;
  readonly #guarded = new Set<Guarded>();
  #low = false;
  #free: number | null = null;
  #timer: TimeoutHandle | undefined;
  #run: symbol | undefined;

  constructor(options: DiskGuardOptions) {
    this.#options = options;
    this.#floor = options.floorBytes ?? DISK_FLOOR_BYTES;
    this.#resumeAt = this.#floor + (options.resumeMarginBytes ?? DISK_RESUME_MARGIN_BYTES);
  }

  /** True while free space is below the floor (until it is back above the floor plus the margin). */
  get low(): boolean {
    return this.#low;
  }

  /** Free bytes at the last check, or null before the first one. */
  get freeBytes(): number | null {
    return this.#free;
  }

  /** Guards `target` until the returned function is called; a target added while space is low is stopped at once. */
  add(target: Guarded): () => void {
    this.#guarded.add(target);
    if (this.#low) target.pause(this.#pauseDetail());
    return () => this.#guarded.delete(target);
  }

  /** Checks now, then every interval until `stop`. */
  start(): void {
    if (this.#run) return;
    this.#run = Symbol();
    void this.#tick(this.#run);
  }

  stop(): void {
    this.#run = undefined;
    if (this.#timer !== undefined) this.#options.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Measures free space once and stops or resumes recording. A failed measurement changes nothing. */
  async check(): Promise<void> {
    const run = this.#run;
    let free: number;
    try {
      free = await (this.#options.freeBytes ?? freeBytesOf)(this.#options.path);
    } catch (error) {
      this.#options.logger?.error(`disk guard: cannot read free space of ${this.#options.path}:`, error);
      return;
    }
    if (run !== this.#run) return;
    this.#free = free;
    if (!this.#low && free < this.#floor) {
      this.#low = true;
      this.#options.logger?.warn(`disk guard: ${mib(free)} free on ${this.#options.path}; session logs stop recording`);
      for (const target of this.#guarded) target.pause(this.#pauseDetail());
    } else if (this.#low && free >= this.#resumeAt) {
      this.#low = false;
      this.#options.logger?.info(`disk guard: ${mib(free)} free on ${this.#options.path}; session logs record again`);
      const detail = `free disk space is back: ${mib(free)} free; recording resumed`;
      for (const target of this.#guarded) target.resume(detail);
    }
    this.#options.onChecked?.(free < this.#resumeAt);
  }

  #pauseDetail(): string {
    return `free disk space below the floor: ${mib(this.#free ?? 0)} free, floor ${mib(this.#floor)}; recording stopped`;
  }

  async #tick(run: symbol): Promise<void> {
    await this.check();
    if (run !== this.#run) return;
    this.#timer = this.#options.clock.setTimeout(
      () => void this.#tick(run),
      this.#options.intervalMs ?? DISK_CHECK_INTERVAL_MS,
    );
  }
}
