// The sign-in limit (docs/spec.md, "Security"; plan U22): at most LOGIN_LIMIT.attempts sign-in attempts per client
// address in a sliding minute, counting attempts still running and failed ones (a success frees its slot), and a
// delay before every failure is answered. The address is the socket's (src/auth/request-guard.ts), so a forged
// `X-Forwarded-For` does not reset the count. Documented in docs/features/auth-technical.md.

import { isIP } from "node:net";
import { BoardyardError } from "@boardyard/shared";
import type { Clock } from "../clock.ts";
import { normalizeAddress } from "./request-guard.ts";

export const LOGIN_LIMIT = {
  /** Attempts per address and window. */
  attempts: 5,
  windowMs: 60_000,
  /** How long a failed attempt waits before it is answered. */
  failureDelayMs: 1000,
} as const;

/**
 * What the limit counts by: an IPv4 address as it is, an IPv6 address by its /64 prefix (`2001:db8:1:2::/64`),
 * because a client may change its address within its own /64 at will (privacy extensions do), and `unknown` when the
 * address is not known.
 */
export function limitKey(raw: string | null): string {
  // An IPv4-mapped address (`::ffff:192.0.2.1`) counts as its IPv4 address, not as the /64 of every such address.
  const address = raw === null ? null : normalizeAddress(raw);
  if (address === null || isIP(address) === 0) return "unknown";
  if (isIP(address) === 4) return address;
  const hextets = (part: string) => (part === "" ? [] : part.split(":"));
  const halves = address.toLowerCase().split("::");
  const head = hextets(halves[0] ?? "");
  const tail = hextets(halves[1] ?? "");
  // An embedded IPv4 address (`64:ff9b::192.0.2.1`) fills the last two hextets.
  const last = tail.at(-1) ?? head.at(-1);
  const groups = head.length + tail.length + (last?.includes(".") ? 1 : 0);
  const parts = halves.length === 2 ? [...head, ...Array<string>(8 - groups).fill("0"), ...tail] : head;
  return `${parts
    .slice(0, 4)
    .map((part) => Number.parseInt(part, 16).toString(16))
    .join(":")}::/64`;
}

export type LoginLimitOptions = {
  attempts: number;
  windowMs: number;
  failureDelayMs: number;
  /** What the refusal says was tried too often; `sign-in attempts` by default. */
  what?: string;
};

/** One attempt that holds a slot until it ends. */
export type LoginAttempt = {
  /** The attempt succeeded: its slot is freed. */
  succeeded(): void;
  /** The attempt failed: its slot stays for the window; resolves after the failure delay. */
  failed(): Promise<void>;
};

export class LoginLimiter {
  readonly #clock: Clock;
  readonly #options: LoginLimitOptions;
  /** Per address, the monotonic times of the attempts that count. */
  readonly #attempts = new Map<string, number[]>();

  constructor(clock: Clock, options: Partial<LoginLimitOptions> = {}) {
    this.#clock = clock;
    this.#options = { ...LOGIN_LIMIT, ...options };
  }

  #recent(address: string, now: number): number[] {
    const kept = (this.#attempts.get(address) ?? []).filter((at) => now - at < this.#options.windowMs);
    if (kept.length === 0) this.#attempts.delete(address);
    else this.#attempts.set(address, kept);
    return kept;
  }

  /**
   * Starts an attempt from `address` (counted by `limitKey`: an IPv6 address by its /64). Throws
   * `rate_limited`, with `details.retryAfter` in seconds, when the address has used its attempts in this window.
   */
  begin(address: string | null): LoginAttempt {
    const key = limitKey(address);
    const now = this.#clock.monotonic();
    const recent = this.#recent(key, now);
    if (recent.length >= this.#options.attempts) {
      const oldest = recent[0] ?? now;
      const retryAfter = Math.max(1, Math.ceil((oldest + this.#options.windowMs - now) / 1000));
      throw new BoardyardError("rate_limited", {
        message: `Too many ${this.#options.what ?? "sign-in attempts"} from ${key}; try again in ${retryAfter} s.`,
        details: { retryAfter },
      });
    }
    this.#attempts.set(key, [...recent, now]);
    if (this.#attempts.size > 10_000) this.#prune(now);
    return {
      succeeded: () => {
        const list = this.#attempts.get(key);
        const index = list?.indexOf(now) ?? -1;
        if (list !== undefined && index >= 0) {
          list.splice(index, 1);
          if (list.length === 0) this.#attempts.delete(key);
        }
      },
      failed: () =>
        new Promise<void>((resolve) => {
          this.#clock.setTimeout(resolve, this.#options.failureDelayMs);
        }),
    };
  }

  /** Forgets every address whose attempts are all older than the window. */
  #prune(now: number): void {
    for (const address of [...this.#attempts.keys()]) this.#recent(address, now);
  }
}

/**
 * A plain limit of `limit` uses per client address (counted by `limitKey`) in a sliding window of `windowMs`, for
 * routes whose every use counts, such as starting a sign-in of `by` (src/auth/device-auth.ts). Unlike LoginLimiter
 * it frees no slot on success and delays nothing.
 */
export class WindowLimiter {
  readonly #clock: Clock;
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #what: string;
  readonly #uses = new Map<string, number[]>();

  /** `what` names the action in the refusal, e.g. `sign-in requests`. */
  constructor(clock: Clock, options: { limit: number; windowMs: number; what: string }) {
    this.#clock = clock;
    this.#limit = options.limit;
    this.#windowMs = options.windowMs;
    this.#what = options.what;
  }

  /** Counts one use by `address`; throws `rate_limited`, with `details.retryAfter` in seconds, over the limit. */
  take(address: string | null): void {
    const key = limitKey(address);
    const now = this.#clock.monotonic();
    const recent = (this.#uses.get(key) ?? []).filter((at) => now - at < this.#windowMs);
    if (recent.length >= this.#limit) {
      const retryAfter = Math.max(1, Math.ceil(((recent[0] ?? now) + this.#windowMs - now) / 1000));
      this.#uses.set(key, recent);
      throw new BoardyardError("rate_limited", {
        message: `Too many ${this.#what} from ${key}; try again in ${retryAfter} s.`,
        details: { retryAfter },
      });
    }
    this.#uses.set(key, [...recent, now]);
    if (this.#uses.size > 10_000) {
      for (const [each, times] of [...this.#uses]) {
        if (times.every((at) => now - at >= this.#windowMs)) this.#uses.delete(each);
      }
    }
  }
}
