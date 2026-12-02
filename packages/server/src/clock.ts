// The server's clock (plan KTD3): wall time for what is stored and shown, a monotonic clock for every timer,
// timeouts on that monotonic clock, and the kernel's boot ID and CLOCK_MONOTONIC, which outlive the process.
// Injected everywhere time matters, so tests run on FakeClock. Documented in docs/features/server-technical.md.

import { readFileSync } from "node:fs";

/** An armed timeout. Opaque: only the clock that returned it can clear it. */
export type TimeoutHandle = { readonly [timeoutBrand]: true };
declare const timeoutBrand: unique symbol;

export interface Clock {
  /** Wall time, UTC. Can jump either way when NTP syncs (the RPi has no RTC); never use it to measure time. */
  now(): Date;
  /** Milliseconds on a monotonic clock with an arbitrary origin: never goes back, does not jump with NTP. */
  monotonic(): number;
  /** Calls `callback` once, `ms` milliseconds of monotonic time from now (0 or less: as soon as possible). */
  setTimeout(callback: () => void, ms: number): TimeoutHandle;
  clearTimeout(handle: TimeoutHandle): void;
  /**
   * The kernel's boot ID, the same in every process (and container) of one boot and new with each boot; null
   * where it cannot be read. With `kernelMonotonic`, it lets a deadline outlive a container restart exactly.
   */
  bootId(): string | null;
  /**
   * Milliseconds on the kernel's CLOCK_MONOTONIC: counted from the boot, the same in every process of that boot,
   * does not jump with NTP. Compare two values only when `bootId()` was the same for both.
   */
  kernelMonotonic(): number;
}

/** Where Linux shows the boot ID; the container shares it with the host. */
export const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

/** The boot ID in `path`, or null when it cannot be read (not Linux) or is empty. */
export function readBootId(path = BOOT_ID_PATH): string | null {
  try {
    const id = readFileSync(path, "utf8").trim();
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

let systemBootId: string | null | undefined;

/** The longest delay Node's setTimeout takes (2^31 - 1 ms, about 24.8 days); longer ones fire at once. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * The real clock: `Date` for wall time, `performance.now()` for monotonic time, and Node timers, which run on
 * the monotonic clock. Timers are unref'd, so a pending timer never keeps the process alive on its own. A delay
 * beyond MAX_TIMEOUT_MS is split into several timeouts instead of firing at once. The boot ID is read from
 * BOOT_ID_PATH once; the kernel's monotonic clock is `process.hrtime`, which libuv reads from CLOCK_MONOTONIC on
 * Linux (`performance.now()` counts from the process start instead).
 */
export const systemClock: Clock = {
  now: () => new Date(),
  monotonic: () => performance.now(),
  setTimeout(callback, ms) {
    const due = performance.now() + Math.max(0, ms);
    const state: { timer: NodeJS.Timeout | undefined } = { timer: undefined };
    const arm = () => {
      const left = due - performance.now();
      state.timer = setTimeout(left > MAX_TIMEOUT_MS ? arm : callback, Math.min(Math.max(0, left), MAX_TIMEOUT_MS));
      state.timer.unref();
    };
    arm();
    return state as unknown as TimeoutHandle;
  },
  clearTimeout(handle) {
    const state = handle as unknown as { timer: NodeJS.Timeout | undefined };
    if (state.timer !== undefined) clearTimeout(state.timer);
  },
  bootId() {
    if (systemBootId === undefined) systemBootId = readBootId();
    return systemBootId;
  },
  kernelMonotonic: () => Number(process.hrtime.bigint()) / 1e6,
};

/** The kernel uptime of a FakeClock when it is created and after each `reboot`: a process starts after the boot. */
export const FAKE_UPTIME_MS = 45_000;

type FakeTimeout = { due: number; seq: number; callback: () => void };

/**
 * A clock for tests. Time moves only when the test calls `advance` (both clocks) or `setWall` (wall time only,
 * like an NTP step). `advance` runs every timeout that falls due within the step, earliest first (ties in the
 * order they were set), with both clocks set to that timeout's due time while it runs; a timeout set by a callback
 * runs in the same `advance` if it falls due within the step. One FakeClock is one boot of the machine: engines
 * started on it again are container restarts, and `reboot` starts a new boot (a power loss).
 */
export class FakeClock implements Clock {
  #wall: number;
  #mono = 0;
  #seq = 0;
  #boots = 1;
  /** The fake monotonic time of the boot, so that `kernelMonotonic()` is FAKE_UPTIME_MS at the start. */
  #bootedAt = -FAKE_UPTIME_MS;
  readonly #timeouts = new Set<FakeTimeout>();

  constructor(start: Date | string = "2026-11-27T10:00:00Z") {
    this.#wall = new Date(start).getTime();
  }

  now(): Date {
    return new Date(this.#wall);
  }

  monotonic(): number {
    return this.#mono;
  }

  setTimeout(callback: () => void, ms: number): TimeoutHandle {
    const timeout: FakeTimeout = { due: this.#mono + Math.max(0, ms), seq: this.#seq++, callback };
    this.#timeouts.add(timeout);
    return timeout as unknown as TimeoutHandle;
  }

  clearTimeout(handle: TimeoutHandle): void {
    this.#timeouts.delete(handle as unknown as FakeTimeout);
  }

  bootId(): string {
    return `fake-boot-${this.#boots}`;
  }

  kernelMonotonic(): number {
    return this.#mono - this.#bootedAt;
  }

  /**
   * A new boot: a new boot ID, and the kernel's monotonic clock starts again at FAKE_UPTIME_MS. Wall time,
   * `monotonic()` and pending timeouts are left as they are; stop the engines first, and set the wall time the
   * machine boots with by `setWall`.
   */
  reboot(): void {
    this.#boots++;
    this.#bootedAt = this.#mono - FAKE_UPTIME_MS;
  }

  /** Number of timeouts not yet run. */
  get pending(): number {
    return this.#timeouts.size;
  }

  /** Moves both clocks forward by `ms`, running the timeouts that fall due on the way. */
  advance(ms: number): void {
    if (ms < 0) throw new RangeError("FakeClock.advance: time cannot go back");
    const target = this.#mono + ms;
    for (;;) {
      let next: FakeTimeout | undefined;
      for (const timeout of this.#timeouts) {
        if (timeout.due > target) continue;
        if (next === undefined || timeout.due < next.due || (timeout.due === next.due && timeout.seq < next.seq)) {
          next = timeout;
        }
      }
      if (next === undefined) break;
      this.#timeouts.delete(next);
      this.#step(next.due);
      next.callback();
    }
    this.#step(target);
  }

  /** Sets wall time without moving the monotonic clock, as an NTP step does. Runs no timeout. */
  setWall(wall: Date | string): void {
    this.#wall = new Date(wall).getTime();
  }

  #step(mono: number): void {
    this.#wall += mono - this.#mono;
    this.#mono = mono;
  }
}
