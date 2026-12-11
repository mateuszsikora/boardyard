// API version and the client version range (docs/spec.md, "Versioning"; plan R21, R23).

import { z } from "zod";
import { compareCodeUnits } from "./common.ts";

export const API_VERSION = "v1";
export const API_BASE_PATH = `/api/${API_VERSION}` as const;

/**
 * The oldest client release this server still serves. Raised by hand when a server change breaks older
 * clients; the repository has one version for every package (plan KTD21), so a client and a server built from
 * the same commit always agree.
 */
export const MIN_CLIENT_VERSION = "0.0.0";

/** The regular expression of Semantic Versioning 2.0.0 (semver.org): no leading zeros, no empty identifiers. */
const IDENT = String.raw`(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)`;
const SEMVER = new RegExp(
  String.raw`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)` +
    String.raw`(?:-(${IDENT}(?:\.${IDENT})*))?` +
    String.raw`(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$`,
);

export const SemverSchema = z.string().regex(SEMVER).describe("Semantic version, e.g. 0.3.1 or 1.0.0-rc.1.");

export const ClientRangeSchema = z
  .object({
    min: SemverSchema.describe("Oldest supported client version, inclusive."),
    below: SemverSchema.describe(
      "First unsupported client version: the lowest prerelease of the minor after the server's (0.4.0-0 for 0.3.2), or the server's own release for a prerelease server (0.4.0 for 0.4.0-rc.1).",
    ),
  })
  .meta({ id: "ClientRange" });
export type ClientRange = z.infer<typeof ClientRangeSchema>;

/** What a farm signs to prove who it is (`farmProofMessage`); a new meaning gets a new context. */
export const FARM_PROOF_CONTEXT = "boardyard farm proof v1";

/** The message a farm signs for a challenge, with the `Host` it was reached by in lower case. */
export function farmProofMessage(challenge: string, host: string): string {
  return `${FARM_PROOF_CONTEXT}\n${challenge}\n${host}`;
}

/** A client's challenge: 32 random bytes in base64url. */
export const FarmChallengeSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .describe("32 random bytes in base64url, for the farm to sign.");

/** Query of `GET /api/version`. Not strict: the version check must never fail on a parameter a newer client adds. */
export const VersionQuerySchema = z.object({ challenge: FarmChallengeSchema.optional() }).meta({ id: "VersionQuery" });

/** Who the farm is: its ID, its public key, and the proof of a challenge when the request carried one. */
export const FarmIdentitySchema = z
  .object({
    id: z
      .string()
      .regex(/^farm_[A-Za-z0-9_-]{22}$/)
      .describe("farm_ and the first 16 bytes of the SHA-256 of publicKey, in base64url."),
    publicKey: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .describe("The farm's Ed25519 public key, its 32 raw bytes in base64url."),
    proof: z
      .object({
        host: z.string().describe("The Host header the request reached the farm with, in lower case."),
        signature: z
          .string()
          .describe("Ed25519 signature, base64url, of farmProofMessage(challenge, host) with the farm's key."),
      })
      .optional()
      .describe("Present when the request carried a challenge."),
  })
  .meta({ id: "FarmIdentity" });
export type FarmIdentity = z.infer<typeof FarmIdentitySchema>;

/** Response of `GET /api/version`. */
export const VersionResponseSchema = z
  .object({
    server: SemverSchema,
    apis: z
      .array(z.string().regex(/^v\d+$/))
      .min(1)
      .describe('API versions the server serves, e.g. ["v1"]; a client checks that its own is listed.'),
    clients: ClientRangeSchema,
    farm: FarmIdentitySchema.optional().describe("Who the farm is; absent from servers before 0.3.0."),
  })
  .meta({ id: "VersionResponse" });
export type VersionResponse = z.infer<typeof VersionResponseSchema>;

interface ParsedVersion {
  /** Kept as digit strings, so numbers above 2^53 compare exactly. */
  core: [string, string, string];
  prerelease: string[];
}

function parse(version: string): ParsedVersion {
  const match = SEMVER.exec(version);
  if (match === null) throw new TypeError(`Not a semantic version: ${version}`);
  return {
    core: [match[1] ?? "0", match[2] ?? "0", match[3] ?? "0"],
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

/** Compares two digit strings without leading zeros (the grammar forbids them) by length, then by digits. */
function compareNumeric(a: string, b: string): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return compareCodeUnits(a, b);
}

function compareIdentifiers(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return compareNumeric(a, b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return compareCodeUnits(a, b);
}

/** Semantic Versioning 2.0.0 precedence: -1, 0, or 1. Build metadata is ignored. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const left = parse(a);
  const right = parse(b);
  for (const [i, part] of left.core.entries()) {
    const diff = compareNumeric(part, right.core[i as 0 | 1 | 2]);
    if (diff !== 0) return diff as -1 | 1;
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return Math.sign(right.prerelease.length - left.prerelease.length) as -1 | 0 | 1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < length; i++) {
    const l = left.prerelease[i];
    const r = right.prerelease[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const diff = compareIdentifiers(l, r);
    if (diff !== 0) return diff as -1 | 1;
  }
  return 0;
}

/** True when `version` is a semantic version. */
export function isSemver(version: string): boolean {
  return SEMVER.test(version);
}

/**
 * The range a server of `serverVersion` reports: from MIN_CLIENT_VERSION up to the server's own minor. A
 * client of a later minor may send request fields this server does not know, which its strict request schemas
 * would refuse as `invalid_request`, so it is refused with `client_outdated` instead. `below` is the lowest
 * prerelease of the next minor (`0.4.0-0` for `0.3.2`), so release candidates of that minor are outside too.
 * A prerelease server (`0.4.0-rc.1`) stops at its own release (`below: "0.4.0"`): the final `0.4.0` client may
 * carry fields added after the candidate. Later candidates of the same release still pass; that is accepted.
 * Throws TypeError when `serverVersion` or `min` is not a semantic version, or when `min` is above
 * `serverVersion`, since such a range would refuse the client built from the server's own commit.
 */
export function supportedClientRange(serverVersion: string, min: string = MIN_CLIENT_VERSION): ClientRange {
  parse(min);
  const { core, prerelease } = parse(serverVersion);
  const [major, minor, patch] = core;
  const below = prerelease.length > 0 ? `${major}.${minor}.${patch}` : `${major}.${BigInt(minor) + 1n}.0-0`;
  if (compareVersions(min, serverVersion) > 0) {
    throw new TypeError(
      `Client range refuses this release: min ${min} is above the server version ${serverVersion}; check MIN_CLIENT_VERSION.`,
    );
  }
  return { min, below };
}

/**
 * True when a server's `GET /api/version` answer lets this client work: it serves this client's API version
 * (`API_VERSION`) and `clientVersion` is inside its client range. Otherwise the client fails with
 * `client_outdated`. Never throws.
 */
export function isServerCompatible(response: VersionResponse, clientVersion: string): boolean {
  return response.apis.includes(API_VERSION) && isClientSupported(clientVersion, response.clients);
}

/**
 * True when a client of `clientVersion` may talk to a server reporting `range`; otherwise the client fails with
 * `client_outdated`. A `clientVersion` that is not a semantic version (e.g. `dev`) is never supported; this
 * function returns false for it instead of throwing.
 */
export function isClientSupported(clientVersion: string, range: ClientRange): boolean {
  if (!isSemver(clientVersion) || !isSemver(range.min) || !isSemver(range.below)) return false;
  return compareVersions(clientVersion, range.min) >= 0 && compareVersions(clientVersion, range.below) < 0;
}
