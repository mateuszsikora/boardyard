// Lease parameters read from the `setting` table, with the spec's defaults (docs/spec.md, "Default parameters";
// plan U4, U9). Documented in docs/features/leases-technical.md.

import type { Queryable, Repository } from "../db/repository.ts";

/** Setting keys and defaults. Values are whole seconds, or a count for `leaseLimitPerToken`. */
export const LEASE_SETTINGS = {
  /** Hard limit of a normal lease, counted from the grant: 2 h. */
  maxDuration: { key: "maxDuration", default: 7200 },
  /** A ticket without a heartbeat for this long leaves the queue: 60 s. */
  ticketTtl: { key: "ticketTtl", default: 60 },
  /** Leases plus waiting tickets one token may hold at once: 4. */
  leaseLimitPerToken: { key: "leaseLimitPerToken", default: 4 },
  /** A multi-item ticket waiting this long starts starving, and free boards it can use are reserved for it: 5 min. */
  starvationTimeout: { key: "starvationTimeout", default: 300 },
} as const;

export type LeaseSettings = { [K in keyof typeof LEASE_SETTINGS]: number };

/**
 * The current lease settings. A stored value that is not a positive whole number is ignored in favour of the
 * default, and `onInvalid` hears about it, so a bad value set by hand cannot make every lease expire at once.
 */
export function readLeaseSettings(
  repo: Repository,
  q: Queryable = repo.db,
  onInvalid: (key: string, value: unknown) => void = () => {},
): LeaseSettings {
  const read = (spec: { key: string; default: number }): number => {
    const value = repo.getSetting(spec.key, q);
    if (value === undefined) return spec.default;
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
    onInvalid(spec.key, value);
    return spec.default;
  };
  return {
    maxDuration: read(LEASE_SETTINGS.maxDuration),
    ticketTtl: read(LEASE_SETTINGS.ticketTtl),
    leaseLimitPerToken: read(LEASE_SETTINGS.leaseLimitPerToken),
    starvationTimeout: read(LEASE_SETTINGS.starvationTimeout),
  };
}
