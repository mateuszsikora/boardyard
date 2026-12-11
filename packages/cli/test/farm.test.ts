import { farmIdOf as serverFarmIdOf } from "@boardyard/server/src/auth/farm-key.ts";
import { authServer, call } from "@boardyard/server/test/auth/helpers.ts";
import { VersionResponseSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { farmIdOf, newChallenge, ownFileToken, provenFarm } from "../src/farm.ts";

/** The farm's answer to a challenge, asked under `host`. */
async function answer(host?: string) {
  const { server } = await authServer();
  const challenge = newChallenge();
  const body = (
    await call(
      server,
      `/api/version?challenge=${challenge}`,
      host === undefined ? {} : { host: `${host}:${server.port}` },
    )
  ).body;
  return { server, challenge, version: VersionResponseSchema.parse(body) };
}

describe("provenFarm", () => {
  it("names the farm whose key signed the challenge for the address by used", async () => {
    const { server, challenge, version } = await answer();
    expect(provenFarm(version, challenge, new URL(`${server.url}/`))).toBe(version.farm?.id);
    expect(provenFarm(version, challenge, new URL(`http://LOCALHOST:${server.port}/`))).toBeNull();
    const local = await answer("localhost");
    expect(provenFarm(local.version, local.challenge, new URL(`http://localhost:${local.server.port}/`))).toBe(
      local.version.farm?.id,
    );
  });

  it("proves nothing with another challenge, a foreign ID, a changed signature, or no farm", async () => {
    const { server, challenge, version } = await answer();
    const url = new URL(`${server.url}/`);
    const farm = version.farm;
    if (farm?.proof === undefined) throw new Error("expected a proof");
    expect(provenFarm(version, newChallenge(), url)).toBeNull();
    expect(provenFarm({ ...version, farm: { ...farm, id: "farm_AAAAAAAAAAAAAAAAAAAAAA" } }, challenge, url)).toBeNull();
    // Flip one bit of R: changing the last characters can leave the signature as it was, since the last byte of S
    // (its most significant byte, S < L ≈ 2^252) is 0 in about 1 of 16 signatures.
    const bytes = Buffer.from(farm.proof.signature, "base64url");
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    const signature = bytes.toString("base64url");
    expect(
      provenFarm({ ...version, farm: { ...farm, proof: { ...farm.proof, signature } } }, challenge, url),
    ).toBeNull();
    const { proof: _proof, ...unproven } = farm;
    expect(provenFarm({ ...version, farm: unproven }, challenge, url)).toBeNull();
    const { farm: _farm, ...old } = version;
    expect(provenFarm(old, challenge, url)).toBeNull();
  });

  it("computes the farm ID as the server does", () => {
    const key = Buffer.alloc(32, 7);
    expect(farmIdOf(key)).toBe(serverFarmIdOf(key));
  });
});

describe("ownFileToken", () => {
  const farm = "farm_AAAAAAAAAAAAAAAAAAAAAA";
  const file = { server: "boardyard.local", token: "by_x", farm };

  it("gives the token to the file's address, and to another one only for the file's proven farm", () => {
    expect(ownFileToken(file, new URL("http://boardyard.local/"), null)).toBe("by_x");
    expect(ownFileToken(file, new URL("http://192.168.1.5/"), null)).toBeNull();
    expect(ownFileToken(file, new URL("http://192.168.1.5/"), farm)).toBe("by_x");
    expect(ownFileToken(file, new URL("http://192.168.1.5/"), "farm_BBBBBBBBBBBBBBBBBBBBBB")).toBeNull();
    expect(ownFileToken({ server: "ftp://x", token: "by_x" }, new URL("http://192.168.1.5/"), null)).toBeNull();
    expect(ownFileToken({ token: "by_x" }, new URL("http://boardyard.local/"), null)).toBe("by_x");
    expect(ownFileToken({ server: "boardyard.local" }, new URL("http://boardyard.local/"), null)).toBeNull();
    // From HTTPS to HTTP never, proven or not; from HTTP to HTTPS when proven.
    const tls = { server: "https://farm.example", token: "by_x", farm };
    expect(ownFileToken(tls, new URL("http://farm.example/"), farm)).toBeNull();
    expect(ownFileToken(tls, new URL("https://farm.example/"), null)).toBe("by_x");
    expect(ownFileToken({ ...file, server: "http://farm.example" }, new URL("https://farm.example/"), farm)).toBe(
      "by_x",
    );
  });
});
