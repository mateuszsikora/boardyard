import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunningServer } from "@boardyard/server/src/main.ts";
import { authServer, call, createToken, firstRun } from "@boardyard/server/test/auth/helpers.ts";
import { insertBoard } from "@boardyard/server/test/helpers.ts";
import { ErrorBodySchema, LeaseRequestResultSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { CONFIG_PATH } from "../../src/config.ts";
import { type ByOptions, by, tempDir } from "../helpers.ts";

/** A farm with an owner account and the token `by-laptop`. */
async function farm() {
  const { server } = await authServer();
  const cookie = await firstRun(server);
  const key = await createToken(server, cookie, "by-laptop");
  return { server, cookie, key, address: `${server.url}/` };
}

/** A home directory whose config.toml (mode 0600) holds `text`. */
function home(text: string): string {
  const dir = tempDir("by-home-");
  const path = join(dir, CONFIG_PATH);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o600);
  return dir;
}

const fileText = (dir: string) => readFileSync(join(dir, CONFIG_PATH), "utf8");

/** Runs `by logout args` with no BOARDYARD_TOKEN or BOARDYARD_SERVER unless `options.env` sets them. */
const logout = (server: RunningServer, args: string[], options: ByOptions = {}) =>
  by({ server }, ["logout", ...args], {
    ...options,
    env: { BOARDYARD_TOKEN: "", BOARDYARD_SERVER: "", ...options.env },
  });

/** Leases the ESP32-C6 with token `key`. */
async function lease(server: RunningServer, key: string): Promise<string> {
  const answer = await call(server, "/api/v1/leases", {
    method: "POST",
    token: key,
    body: { selector: { chip: "esp32c6" } },
  });
  const parsed = LeaseRequestResultSchema.parse(answer.body);
  if (parsed.kind !== "lease") throw new Error("expected a lease");
  return parsed.lease.id;
}

describe("by logout", () => {
  it("revokes the file's token and removes it from the file, keeping the server", async () => {
    const { server, key, address } = await farm();
    const dir = home(`server = "${server.url}"\ntoken = "${key}"\n`);
    const result = await logout(server, [], { home: dir });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      `Signed out of ${address}: revoked the token by-laptop and removed it from ~/.config/boardyard/config.toml.\n`,
    );
    expect(fileText(dir)).toBe(`server = "${server.url}"\n`);
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(401);
  });

  it("revokes a token from BOARDYARD_TOKEN and leaves the file as it is", async () => {
    const { server, cookie, key, address } = await farm();
    const text = `server = "${server.url}"\ntoken = "another"\n`;
    const dir = home(text);
    const result = await logout(server, ["--json"], { home: dir, env: { BOARDYARD_TOKEN: key } });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      server: address,
      name: "by-laptop",
      endedLeases: [],
      cancelledTickets: [],
      file: "untouched",
    });
    expect(fileText(dir)).toBe(text);
    const human = await logout(server, [], {
      home: dir,
      env: { BOARDYARD_TOKEN: await createToken(server, cookie, "by-laptop-2") },
    });
    expect(human.stdout).toBe(
      `Revoked the token by-laptop-2 on ${address}. ~/.config/boardyard/config.toml was left as it is; unset BOARDYARD_TOKEN.\n`,
    );
  });

  it("refuses a token with a lease, and --force ends it", async () => {
    const { server, key, address } = await farm();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const leaseId = await lease(server, key);
    const text = `server = "${server.url}"\ntoken = "${key}"\n`;
    const dir = home(text);

    const refused = await logout(server, [], { home: dir });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toBe(
      `by: The token by-laptop holds 1 active lease (${leaseId}).\nhint: Release them first, or run by logout --force to end them.\n`,
    );
    expect(fileText(dir)).toBe(text);

    const forced = await logout(server, ["--force"], { home: dir });
    expect(forced.code, forced.stderr).toBe(0);
    expect(forced.stdout).toBe(
      `Signed out of ${address}: revoked the token by-laptop and removed it from ~/.config/boardyard/config.toml.\nEnded 1 lease (${leaseId}) and cancelled 0 tickets.\n`,
    );
    expect(fileText(dir)).toBe(`server = "${server.url}"\n`);
  });

  it("reports --force's ends with --json", async () => {
    const { server, key, address } = await farm();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const leaseId = await lease(server, key);
    const env = { BOARDYARD_TOKEN: key, BOARDYARD_SERVER: server.url };
    const refused = await logout(server, ["--json"], { env, home: tempDir() });
    expect(ErrorBodySchema.parse(JSON.parse(refused.stdout)).error).toMatchObject({
      code: "token_in_use",
      details: { leases: [leaseId], tickets: [] },
    });
    const forced = await logout(server, ["--force", "--json"], { env, home: tempDir() });
    expect(JSON.parse(forced.stdout)).toEqual({
      server: address,
      name: "by-laptop",
      endedLeases: [leaseId],
      cancelledTickets: [],
      file: "untouched",
    });
  });

  it("removes a file token the farm no longer accepts, and exits 0", async () => {
    const { server, address } = await farm();
    const dir = home(`server = "${server.url}"\ntoken = "revoked-long-ago"\n`);
    const result = await logout(server, ["--json"], { home: dir });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      server: address,
      name: null,
      endedLeases: [],
      cancelledTickets: [],
      file: "removed",
    });
    expect(fileText(dir)).toBe(`server = "${server.url}"\n`);
    const again = home(`server = "${server.url}"\ntoken = "revoked-long-ago"\n`);
    expect((await logout(server, [], { home: again })).stdout).toBe(
      `The token in ~/.config/boardyard/config.toml was no longer valid on ${address}; removed it from the file.\n`,
    );
  });

  it("exits 1 for a token from BOARDYARD_TOKEN or --token that is not valid, and leaves the file", async () => {
    const { server, key, address } = await farm();
    const text = `server = "${server.url}"\ntoken = "${key}"\n`;
    const dir = home(text);
    const env = await logout(server, [], { home: dir, env: { BOARDYARD_TOKEN: "nope" } });
    expect(env.code).toBe(1);
    expect(env.stderr).toBe(`by: The token from BOARDYARD_TOKEN is not valid on ${address}; nothing was revoked.\n`);
    const flag = await logout(server, ["--token", "nope"], { home: dir });
    expect(flag.stderr).toBe(`by: The token from --token is not valid on ${address}; nothing was revoked.\n`);
    expect(fileText(dir)).toBe(text);
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(200);
  });

  it("says that a lost answer may have revoked the token when the resend is refused", async () => {
    const { server, cookie, key, address } = await farm();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    await lease(server, key);
    // The first try reaches the farm and revokes the token; its answer is lost, so the client sends it again.
    let lost = false;
    const loseFirst: ByOptions["intercept"] = async (request) => {
      if (lost || request.method !== "DELETE" || !request.path.startsWith("/api/v1/token")) return undefined;
      lost = true;
      await fetch(`${server.url}${request.path}`, { method: "DELETE", headers: request.headers });
      throw new TypeError("fetch failed", { cause: new Error("socket hang up") });
    };
    const dir = home(`server = "${server.url}"\ntoken = "${key}"\n`);
    const fromFile = await logout(server, ["--force"], { home: dir, intercept: loseFirst });
    expect(fromFile.code, fromFile.stderr).toBe(0);
    expect(fromFile.stdout).toBe(
      `The token in ~/.config/boardyard/config.toml is no longer valid on ${address}; an earlier try whose answer was lost may have revoked it, and by cannot list what that ended. Removed it from the file.\n`,
    );
    expect(fileText(dir)).toBe(`server = "${server.url}"\n`);

    lost = false;
    const other = await createToken(server, cookie, "by-other");
    const fromEnv = await logout(server, [], {
      home: tempDir(),
      env: { BOARDYARD_TOKEN: other, BOARDYARD_SERVER: server.url },
      intercept: loseFirst,
    });
    expect(fromEnv.code).toBe(1);
    expect(fromEnv.stderr).toBe(
      `The server at ${new URL(address).origin} could not be reached: socket hang up; trying again (2 of 3).\nby: The token from BOARDYARD_TOKEN is not valid on ${address}; an earlier try whose answer was lost may have revoked it.\n`,
    );
    expect((await call(server, "/api/v1/boards", { token: other })).status).toBe(401);
  });

  it("sends the file's token to no other server, and exits 2", async () => {
    const { server, key, address } = await farm();
    const text = `server = "${server.url}"\ntoken = "${key}"\n`;
    const dir = home(text);
    const result = await logout(server, ["--server", "192.168.1.5"], { home: dir });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      `by: ~/.config/boardyard/config.toml holds a token for ${address}, not http://192.168.1.5/; run by logout without --server, or with --server ${address}.\n`,
    );
    expect(result.requests).toEqual([]);
    const env = await logout(server, [], { home: dir, env: { BOARDYARD_SERVER: "192.168.1.5" } });
    expect(env.code).toBe(2);
    expect(env.stderr).toContain("run by logout without BOARDYARD_SERVER");
    expect(fileText(dir)).toBe(text);
  });

  it("has nothing to do without a token", async () => {
    const { server, address } = await farm();
    const result = await logout(server, ["--json"], { home: home(`server = "${server.url}"\n`) });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      server: address,
      name: null,
      endedLeases: [],
      cancelledTickets: [],
      file: "untouched",
    });
    expect(result.requests).toEqual([]);
    const human = await logout(server, [], { home: home(`server = "${server.url}"\n`) });
    expect(human.stdout).toBe(`by has no token for ${address}; nothing to sign out.\n`);
  });

  it("takes no arguments", async () => {
    const { server } = await farm();
    expect((await logout(server, ["now"], { home: tempDir() })).code).toBe(2);
  });
});
