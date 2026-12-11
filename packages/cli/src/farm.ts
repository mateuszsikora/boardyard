// Which farm a server is (docs/decisions/cli.md): `by` sends the configuration file's token only to the farm it
// belongs to, the file's address or a server that proves the file's farm ID. The proof is the farm's Ed25519
// signature of a fresh challenge with the `Host` `by` reached it by, in `GET /api/version` (the server's
// src/auth/farm-key.ts), so a server that only repeats the farm's ID proves nothing. Documented in
// docs/features/cli-technical.md.

import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { farmProofMessage, type VersionResponse } from "@boardyard/shared";
import { type FileValues, farmOfFile, sameFarm } from "./config.ts";

/** The DER prefix of an Ed25519 public key in SubjectPublicKeyInfo form; the 32 raw bytes follow it. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** A new challenge for `GET /api/version`: 32 random bytes in base64url. */
export function newChallenge(): string {
  return randomBytes(32).toString("base64url");
}

/** The farm's ID from its raw public key, as the server makes it: `farm_` and 16 bytes of its SHA-256. */
export function farmIdOf(publicKey: Buffer): string {
  return `farm_${createHash("sha256").update(publicKey).digest().subarray(0, 16).toString("base64url")}`;
}

/**
 * The farm ID that `version`, the answer to `GET /api/version?challenge=<challenge>` from `server`, proves; null
 * when it proves none: no `farm` (a server before 0.3.0), an ID that is not its key's, a proof for another `Host`
 * than `server`'s (a server passing the challenge on to the farm), or a signature that does not verify.
 */
export function provenFarm(version: VersionResponse, challenge: string, server: URL): string | null {
  const farm = version.farm;
  if (farm?.proof === undefined) return null;
  const raw = Buffer.from(farm.publicKey, "base64url");
  if (raw.length !== 32 || farmIdOf(raw) !== farm.id) return null;
  if (farm.proof.host !== server.host.toLowerCase()) return null;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
    const message = Buffer.from(farmProofMessage(challenge, farm.proof.host));
    return verify(null, message, key, Buffer.from(farm.proof.signature, "base64url")) ? farm.id : null;
  } catch {
    return null;
  }
}

/**
 * The file's token when it belongs to `server`: the file names `server`'s address, or `provenId`, the farm ID
 * `server` proved, is the file's `farm`. Null otherwise, also for a file whose `server` is not an address.
 */
export function ownFileToken(file: FileValues, server: URL, provenId: string | null): string | null {
  if (file.token === undefined) return null;
  const address = farmOfFile(file);
  if (address !== null && sameFarm(address, server)) return file.token;
  if (downgrades(file, server)) return null;
  return provenId !== null && file.farm === provenId ? file.token : null;
}

/**
 * True when sending the file's token to `server` would move it from HTTPS to plain HTTP: the proof names the host,
 * not the scheme, and a token saved for `https://farm.example` must never cross the network in the clear.
 */
export function downgrades(file: FileValues, server: URL): boolean {
  return farmOfFile(file)?.protocol === "https:" && server.protocol === "http:";
}
