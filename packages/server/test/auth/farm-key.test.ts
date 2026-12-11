import { createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { farmProofMessage, VersionResponseSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { ED25519_SPKI_PREFIX, farmIdOf, loadFarmKey, signableHost } from "../../src/auth/farm-key.ts";
import type { ClientInfo } from "../../src/auth/request-guard.ts";
import { tempDir } from "../db/helpers.ts";
import { authServer, call, errorOf } from "./helpers.ts";

const CHALLENGE = "A".repeat(43);

/** True when `signature` is the Ed25519 signature of `message` by the raw public key `publicKey` (base64url). */
function signedBy(publicKey: string, message: string, signature: string): boolean {
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, "base64url")]),
    format: "der",
    type: "spki",
  });
  return verify(null, Buffer.from(message), key, Buffer.from(signature, "base64url"));
}

describe("the farm's key", () => {
  it.runIf(process.platform !== "win32")("is made once with mode 0600, and names the farm by its public key", () => {
    const file = join(tempDir("farm-key-"), "farm-key");
    const first = loadFarmKey(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain("BEGIN PRIVATE KEY");
    expect(first.id).toMatch(/^farm_[A-Za-z0-9_-]{22}$/);
    expect(first.id).toBe(farmIdOf(Buffer.from(first.publicKey, "base64url")));
    expect(loadFarmKey(file).id).toBe(first.id);
    expect(loadFarmKey(join(tempDir("farm-key-"), "farm-key")).id).not.toBe(first.id);
  });

  it("refuses a file that holds no Ed25519 key", () => {
    const file = join(tempDir("farm-key-"), "farm-key");
    writeFileSync(file, "not a key\n", { mode: 0o600 });
    expect(() => loadFarmKey(file)).toThrow(/holds no usable farm key .*; delete it to have a new one made\./);
  });

  it("is named in GET /api/version, and signs a challenge with the Host it was reached by", async () => {
    const { server } = await authServer();
    const plain = VersionResponseSchema.parse((await call(server, "/api/version")).body);
    expect(plain.farm).toEqual({ id: expect.stringMatching(/^farm_/), publicKey: expect.any(String) });

    const answer = await call(server, `/api/version?challenge=${CHALLENGE}`, { host: `LOCALHOST:${server.port}` });
    expect(answer.status).toBe(200);
    expect(answer.headers["cache-control"]).toBe("no-store");
    const farm = VersionResponseSchema.parse(answer.body).farm;
    expect(farm?.id).toBe(plain.farm?.id);
    expect(farm?.proof?.host).toBe(`localhost:${server.port}`);
    const { publicKey, proof } = farm ?? {};
    expect(
      signedBy(publicKey ?? "", farmProofMessage(CHALLENGE, `localhost:${server.port}`), proof?.signature ?? ""),
    ).toBe(true);
    // Not a proof for another host, nor for another challenge.
    expect(signedBy(publicKey ?? "", farmProofMessage(CHALLENGE, "impostor.test"), proof?.signature ?? "")).toBe(false);
    expect(
      signedBy(publicKey ?? "", farmProofMessage("B".repeat(43), `localhost:${server.port}`), proof?.signature ?? ""),
    ).toBe(false);
  });

  it("signs for none but its own names: another Host is refused before the route", async () => {
    const { server } = await authServer();
    const relayed = await call(server, `/api/version?challenge=${CHALLENGE}`, { host: "impostor.test" });
    expect(relayed.status).toBe(403);
    expect(JSON.stringify(relayed.body)).not.toContain("signature");
    const malformed = await call(server, "/api/version?challenge=short");
    expect(malformed.status).toBe(400);
    expect(errorOf(malformed).code).toBe("invalid_request");
    // A parameter a newer client might add does not break the version check.
    expect((await call(server, "/api/version?colour=blue")).status).toBe(200);
  });

  it("keeps its ID across a restart on the same data directory", async () => {
    const first = await authServer();
    const id = VersionResponseSchema.parse((await call(first.server, "/api/version")).body).farm?.id;
    await first.server.close();
    const again = await authServer({ dataDir: first.dataDir });
    expect(VersionResponseSchema.parse((await call(again.server, "/api/version")).body).farm?.id).toBe(id);
  });

  it("signs a Host only for the port the request came to, and a loopback name only from the farm's own machine", () => {
    const direct = (socketIp: string, localPort = 80): ClientInfo => ({
      ip: socketIp,
      tls: false,
      headers: new Headers(),
      socketIp,
      localPort,
      fromProxy: false,
      forwardedPort: null,
    });
    const lan = direct("192.168.1.30");
    expect(signableHost("Boardyard.local", lan)).toBe("boardyard.local");
    expect(signableHost("192.168.1.10:80", lan)).toBe("192.168.1.10:80");
    expect(signableHost("boardyard.local:9999", lan)).toBeNull();
    expect(signableHost("boardyard.local:8080", direct("192.168.1.30", 8080))).toBe("boardyard.local:8080");
    // A relay on the agent's machine at localhost: the farm's own loopback is not the agent's.
    expect(signableHost("localhost", lan)).toBeNull();
    expect(signableHost("127.0.0.1", lan)).toBeNull();
    expect(signableHost("[::1]", lan)).toBeNull();
    expect(signableHost("localhost", direct("127.0.0.1"))).toBe("localhost");
    expect(signableHost("[::1]", direct("::1"))).toBe("[::1]");
    // Behind a trusted proxy: its forwarded port, else the protocol's, and never a loopback name.
    const proxied = (tls: boolean, forwardedPort: string | null): ClientInfo => ({
      ...direct("10.0.0.2", 8080),
      ip: "192.168.1.30",
      tls,
      fromProxy: true,
      forwardedPort,
    });
    expect(signableHost("farm.example", proxied(true, null))).toBe("farm.example");
    expect(signableHost("farm.example:443", proxied(true, null))).toBe("farm.example:443");
    expect(signableHost("farm.example:9999", proxied(true, null))).toBeNull();
    expect(signableHost("farm.example:8443", proxied(true, "8443"))).toBe("farm.example:8443");
    expect(signableHost("localhost", proxied(true, null))).toBeNull();
    // A trailing dot is still a loopback name, as the guard reads it.
    expect(signableHost("localhost.", lan)).toBeNull();
    expect(signableHost("LOCALHOST.:80", lan)).toBeNull();
    expect(signableHost("localhost.", direct("127.0.0.1"))).toBe("localhost.");
    // Without the guard's facts about the socket, nothing.
    expect(signableHost("boardyard.local", undefined)).toBeNull();
    expect(signableHost("boardyard.local", { ...lan, localPort: null })).toBeNull();
  });
});
