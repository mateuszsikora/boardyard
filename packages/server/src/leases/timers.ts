// Named deadlines on the monotonic clock (plan KTD3): lease idle and maxDuration deadlines, ticket heartbeats,
// unsatisfiable tickets, maintenance. One clock timeout is armed for the earliest deadline. Documented in
// docs/features/leases-technical.md.

import type { Clock, TimeoutHandle } from "../clock.ts";

type Entry = { at: number; seq: number; callback: () => void };

/**
 * A set of deadlines keyed by name, each run once at its monotonic time. Setting a key again replaces its
 * deadline. Due deadlines run one at a time, earliest first (ties in the order they were set), so a clock that
 * jumps several deadlines ahead processes them in order. A callback that throws is reported to `onError` and does
 * not stop the others.
 */
export class Timers {
  readonly #clock: Clock;
  readonly #onError: (error: unknown, key: string) => void;
  readonly #entries = new Map<string, Entry>();
  #seq = 0;
  #armed: { at: number; handle: TimeoutHandle } | undefined;
  #running = false;

  constructor(clock: Clock, onError: (error: unknown, key: string) => void) {
    this.#clock = clock;
    this.#onError = onError;
  }

  /** Runs `callback` at monotonic time `at` (in the past: as soon as possible), replacing any deadline of `key`. */
  set(key: string, at: number, callback: () => void): void {
    this.#entries.set(key, { at, seq: this.#seq++, callback });
    this.#arm();
  }

  /** The monotonic time of `key`'s deadline, or undefined. */
  get(key: string): number | undefined {
    return this.#entries.get(key)?.at;
  }

  clear(key: string): void {
    if (this.#entries.delete(key)) this.#arm();
  }

  /** Clears every deadline, e.g. when the engine stops. */
  clearAll(): void {
    this.#entries.clear();
    this.#arm();
  }

  get size(): number {
    return this.#entries.size;
  }

  #earliest(): [string, Entry] | undefined {
    let best: [string, Entry] | undefined;
    for (const pair of this.#entries) {
      const [, entry] = pair;
      if (best === undefined || entry.at < best[1].at || (entry.at === best[1].at && entry.seq < best[1].seq)) {
        best = pair;
      }
    }
    return best;
  }

  #arm(): void {
    if (this.#running) return; // #fire re-arms once it is done
    const earliest = this.#earliest();
    if (earliest !== undefined && this.#armed?.at === earliest[1].at) return;
    if (this.#armed !== undefined) {
      this.#clock.clearTimeout(this.#armed.handle);
      this.#armed = undefined;
    }
    if (earliest === undefined) return;
    const at = earliest[1].at;
    this.#armed = { at, handle: this.#clock.setTimeout(() => this.#fire(), at - this.#clock.monotonic()) };
  }

  #fire(): void {
    this.#armed = undefined;
    this.#running = true;
    try {
      for (;;) {
        const earliest = this.#earliest();
        if (earliest === undefined || earliest[1].at > this.#clock.monotonic()) break;
        const [key, entry] = earliest;
        this.#entries.delete(key);
        try {
          entry.callback();
        } catch (error) {
          this.#onError(error, key);
        }
      }
    } finally {
      this.#running = false;
      this.#arm();
    }
  }
}
