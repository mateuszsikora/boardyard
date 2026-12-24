// Lease parameters read from the `setting` table, with the spec's defaults (docs/spec.md, "Default parameters";
// plan U4, U9, U27). Documented in docs/features/leases-technical.md.

import type { Queryable, Repository } from "../db/repository.ts";

/** Setting keys and defaults. Values are whole seconds, or a count for `leaseLimitPerToken`. */
export const LEASE_SETTINGS = {
  /** Hard limit of a normal lease, counted from the grant: 2 h. */
  maxDuration: { key: "maxDuration", default: 7200 },
  /** A ticket without a heartbeat for this long leaves the queue: 60 s. */
  ticketTtl: { key: "ticketTtl", default: 60 },
  /** Leases plus waiting tickets one token may hold at once: 16, above the boards of a farm of 5 to 8 (docs/decisions/leases.md). */
  leaseLimitPerToken: { key: "leaseLimitPerToken", default: 16 },
  /** A multi-item ticket waiting this long starts starving, and free boards it can use are reserved for it: 5 min. */
  starvationTimeout: { key: "starvationTimeout", default: 300 },
  /** A long lease's `until` is at most this long after its grant: 7 days (docs/spec.md, "Long lease"; plan U27). */
  longLeaseMaxDuration: { key: "longLeaseMaxDuration", default: 604_800 },
} as const;

/** The key of the optional cap on boards per chip that long leases hold at once (plan R10); absent or null: none. */
export const LONG_LEASE_LIMIT_KEY = "longLeaseLimitPerChip";

export type LeaseSettings = { [K in keyof typeof LEASE_SETTINGS]: number } & {
  /** Most boards of one chip that long leases may hold at once; null for no cap, the default. */
  longLeaseLimitPerChip: number | null;
};

/**
 * The current lease settings. A stored value that is not a positive whole number is ignored in favour of the
 * default, and `onInvalid` hears about it, so a bad value set by hand cannot make every lease expire at once.
 */
export function readLeaseSettings(
  repo: Repository,
  q: Queryable = repo.db,
  onInvalid: (key: string, value: unknown) => void = () => {},
): LeaseSettings {
  const isPositive = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value > 0;
  const read = (spec: { key: string; default: number }): number => {
    const value = repo.getSetting(spec.key, q);
    if (value === undefined) return spec.default;
    if (isPositive(value)) return value;
    onInvalid(spec.key, value);
    return spec.default;
  };
  const cap = repo.getSetting(LONG_LEASE_LIMIT_KEY, q);
  if (cap !== undefined && cap !== null && !isPositive(cap)) onInvalid(LONG_LEASE_LIMIT_KEY, cap);
  return {
    maxDuration: read(LEASE_SETTINGS.maxDuration),
    ticketTtl: read(LEASE_SETTINGS.ticketTtl),
    leaseLimitPerToken: read(LEASE_SETTINGS.leaseLimitPerToken),
    starvationTimeout: read(LEASE_SETTINGS.starvationTimeout),
    longLeaseMaxDuration: read(LEASE_SETTINGS.longLeaseMaxDuration),
    longLeaseLimitPerChip: isPositive(cap) ? cap : null,
  };
}
