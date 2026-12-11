// The farm's own key (docs/decisions/auth.md): an Ed25519 key pair made on the first start and kept in
// `<dataDir>/farm-key`, whose public key names the farm (`farm_…`, in `GET /api/version`). Asked with a challenge, the
// farm signs it with the `Host` it was reached by, so `by` can tell that a server under another address is the farm
// its token belongs to before it sends the token there. Documented in docs/features/auth-technical.md.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type FarmIdentity, farmProofMessage } from "@boardyard/shared";
import { type ClientInfo, hostnameOf } from "./request-guard.ts";

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|::1)$/;

/**
 * The `Host` the farm signs a challenge for, or null when it signs none (docs/decisions/auth.md). The request guard
 * checked the host name only, so a relay could still set a port the farm does not serve, or a loopback name that, on
 * the client's machine, is the relay itself. So the port of `host` must be the one the request reached the farm on:
 * the socket's local port, or through a trusted proxy its `X-Forwarded-Port`, else 443 or 80 by the protocol it
 * reported. A loopback name is signed only for a client on the farm's own machine, with no proxy between; the name is
 * read as the guard reads it (`hostnameOf`: no brackets, no trailing dot), so `localhost.` is a loopback name too.
 * Without the guard's facts about the socket (an app built without the guard) nothing is signed.
 */
export function signableHost(host: string, client: ClientInfo | undefined): string | null {
  const lower = host.toLowerCase();
  if (client?.localPort === undefined || client.localPort === null) return null;
  let url: URL;
  try {
    url = new URL(`http://${lower}`);
  } catch {
    return null;
  }
  const name = hostnameOf(lower);
  if (name === null) return null;
  if (client.fromProxy === true) {
    const expected = client.forwardedPort ?? (client.tls ? "443" : "80");
    const port = url.port === "" ? (client.tls ? "443" : "80") : url.port;
    if (port !== expected || LOOPBACK.test(name)) return null;
    return lower;
  }
  const port = url.port === "" ? 80 : Number(url.port);
  if (port !== client.localPort) return null;
  if (LOOPBACK.test(name) && !(client.socketIp != null && LOOPBACK.test(client.socketIp))) return null;
  return lower;
}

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
  /** The identity in `GET /api/version`, with the proof of `challenge` for `host` (as `signableHost` gave it) when given. */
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
      const host = proof.host;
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
    // Written beside it and renamed, so a crash never leaves half a key that stops the next start.
    const { privateKey } = generateKeyPairSync("ed25519");
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    renameSync(temporary, file);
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
