// The farm's own key (docs/decisions/auth.md): an Ed25519 key pair made on the first start and kept in
// `<dataDir>/farm-key`, whose public key names the farm (`farm_…`, in `GET /api/version`). Asked with a challenge, the
// farm signs it with the `Host` it was reached by, so `by` can tell that a server under another address is the farm
// its token belongs to before it sends the token there. Documented in docs/features/auth-technical.md.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { type FarmIdentity, farmProofMessage } from "@boardyard/shared";

/** The DER prefix of an Ed25519 public key in SubjectPublicKeyInfo form; the 32 raw bytes follow it. */
export const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The farm's ID from its raw public key: `farm_` and the first 16 bytes of its SHA-256 in base64url. */
export function farmIdOf(publicKey: Buffer): string {
  return `farm_${createHash("sha256").update(publicKey).digest().subarray(0, 16).toString("base64url")}`;
}

export type FarmKey = {
  /** `farm_` and 22 base64url characters. */
  readonly id: string;
  /** The raw Ed25519 public key, base64url. */
  readonly publicKey: string;
  /** The identity in `GET /api/version`, with the proof of `challenge` for `host` when given. */
  identity: (proof?: { challenge: string; host: string }) => FarmIdentity;
};

function farmKey(privateKey: KeyObject): FarmKey {
  const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  const raw = spki.subarray(ED25519_SPKI_PREFIX.length);
  const id = farmIdOf(raw);
  const publicKey = raw.toString("base64url");
  return {
    id,
    publicKey,
    identity: (proof) => {
      if (proof === undefined) return { id, publicKey };
      const host = proof.host.toLowerCase();
      const signature = sign(null, Buffer.from(farmProofMessage(proof.challenge, host)), privateKey);
      return { id, publicKey, proof: { host, signature: signature.toString("base64url") } };
    },
  };
}

/**
 * The farm's key from `file` (`<dataDir>/farm-key`), created as a PKCS #8 PEM file of mode 0600 on the first start.
 * A new key names a new farm: `by` then sends its saved token only to the address it was saved with, until a new
 * `by login`.
 */
export function loadFarmKey(file: string): FarmKey {
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  }
  chmodSync(file, 0o600);
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `${file} holds no usable farm key (${(error as Error).message}); delete it to have a new one made.`,
    );
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `${file} holds a ${privateKey.asymmetricKeyType} key, not Ed25519; delete it to have a new one made.`,
    );
  }
  return farmKey(privateKey);
}
