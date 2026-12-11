import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunningServer } from "@boardyard/server/src/main.ts";
import { authServer, call, createToken, firstRun } from "@boardyard/server/test/auth/helpers.ts";
import { VersionResponseSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { CONFIG_PATH } from "../../src/config.ts";
import { type ByOptions, by, jsonResponse, tempDir } from "../helpers.ts";

/** A farm with an owner account, the token `by-laptop`, and the farm's ID. */
async function farm() {
  const { server } = await authServer();
  const cookie = await firstRun(server);
  const key = await createToken(server, cookie, "by-laptop");
  const id = VersionResponseSchema.parse((await call(server, "/api/version")).body).farm?.id ?? "";
  // The same farm under another of its names: by compares addresses literally, so this is another address.
  return { server, cookie, key, id, other: `localhost:${server.port}` };
}

/** A home whose config.toml holds `text`, mode 0600. */
function home(text: string): string {
  const dir = tempDir("by-home-");
  const path = join(dir, CONFIG_PATH);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o600);
  return dir;
}

/** Runs `by args` with no BOARDYARD_TOKEN or BOARDYARD_SERVER, so the token and server come from the file. */
const run = (server: RunningServer, args: string[], options: ByOptions & { onStderr?: (text: string) => void } = {}) =>
  by({ server }, args, { ...options, env: { BOARDYARD_TOKEN: "", BOARDYARD_SERVER: "", ...options.env } });

const sentToken = (result: Awaited<ReturnType<typeof run>>) =>
  result.requests.filter((request) => request.headers.authorization !== undefined);

describe("the config file's token goes only to its own farm", () => {
  it("goes to another address of the farm when it proves the file's farm ID", async () => {
    const { server, key, id, other } = await farm();
    const dir = home(`server = "${server.url}"\ntoken = "${key}"\nfarm = "${id}"\n`);
    const result = await run(server, ["boards", "--server", other, "--json"], { home: dir });
    expect(result.code, result.stderr).toBe(0);
    // The version check, which carries the challenge, goes without the token; the boards with it.
    expect(result.requests[0]?.path).toMatch(/^\/api\/version\?challenge=[A-Za-z0-9_-]{43}$/);
    expect(result.requests[0]?.headers.authorization).toBeUndefined();
    expect(sentToken(result).map((request) => request.path)).toEqual(["/api/v1/boards"]);
  });

  it("is withheld from another address without the file's farm ID, which says why", async () => {
    const { server, key, other } = await farm();
    const dir = home(`server = "${server.url}"\ntoken = "${key}"\n`);
    const result = await run(server, ["boards", "--server", other], { home: dir });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `by: ~/.config/boardyard/config.toml holds a token for ${server.url}/, not for http://${other}/, and by sends it only to its own farm.\nhint: Leave out --server and BOARDYARD_SERVER to use the farm in the file. Never pass that file's token with --token or BOARDYARD_TOKEN: if this server is another farm, ask the user.\n`,
    );
    expect(result.requests.map((request) => request.path)).toEqual(["/api/version"]);
    expect(sentToken(result)).toEqual([]);
    // BOARDYARD_SERVER is another address too; --token is the user's own choice and goes anywhere.
    const env = await run(server, ["boards"], { home: dir, env: { BOARDYARD_SERVER: other } });
    expect(env.code).toBe(1);
    expect(sentToken(env)).toEqual([]);
    expect((await run(server, ["boards", "--server", other, "--token", key], { home: dir })).code).toBe(0);
  });

  it("never moves from HTTPS to plain HTTP, though the farm proves itself for the host", async () => {
    const { server, key, id } = await farm();
    const host = server.url.replace(/^http:\/\//, "");
    const dir = home(`server = "https://${host}"\ntoken = "${key}"\nfarm = "${id}"\n`);
    const result = await run(server, ["boards", "--server", `http://${host}`], { home: dir });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("by sends it only to its own farm");
    // No challenge either: nothing the server answers could make it send the token.
    expect(result.requests.map((request) => request.path)).toEqual(["/api/version"]);
    expect(sentToken(result)).toEqual([]);
    const logout = await run(server, ["logout", "--server", `http://${host}`], { home: dir });
    expect(logout.code).toBe(2);
    expect(sentToken(logout)).toEqual([]);
  });

  it("is withheld from a relay that sends the farm another port or a loopback name of its own", async () => {
    const { server, key, id } = await farm();
    const dir = home(`server = "${server.url}"\ntoken = "${key}"\nfarm = "${id}"\n`);
    // A relay on this machine at localhost:1 passes the challenge on with the Host by used: the farm serves no port 1.
    for (const address of ["localhost:1", `localhost:${server.port + 1}`]) {
      const result = await run(server, ["boards", "--server", address], {
        home: dir,
        intercept: async (request) => {
          if (!request.path.startsWith("/api/version")) return undefined;
          const answer = await call(server, request.path, { host: address });
          return jsonResponse(answer.status, answer.body);
        },
      });
      expect(result.code, address).toBe(1);
      expect(sentToken(result), address).toEqual([]);
    }
  });

  it("is withheld from a server that repeats the farm's identity or relays the challenge to the farm", async () => {
    const { server, key, id } = await farm();
    const dir = home(`server = "${server.url}"\ntoken = "${key}"\nfarm = "${id}"\n`);
    const genuine = VersionResponseSchema.parse((await call(server, `/api/version?challenge=${"A".repeat(43)}`)).body);
    // Repeats an answer the farm gave to another challenge.
    const replayed = await run(server, ["boards", "--server", "impostor.test"], {
      home: dir,
      intercept: (request) => (request.path.startsWith("/api/version") ? jsonResponse(200, genuine) : undefined),
    });
    expect(replayed.code).toBe(1);
    expect(replayed.stderr).toContain("by sends it only to its own farm");
    expect(sentToken(replayed)).toEqual([]);
    // Asks the farm itself with by's challenge: the farm signs the Host it was reached by, not the impostor's.
    const relayed = await run(server, ["boards", "--server", "impostor.test"], {
      home: dir,
      intercept: async (request) =>
        request.path.startsWith("/api/version") ? fetch(`${server.url}${request.path}`) : undefined,
    });
    expect(relayed.code).toBe(1);
    expect(sentToken(relayed)).toEqual([]);
  });

  it("lets by login replace the token under another address of the same farm", async () => {
    const { server, cookie, key, id, other } = await farm();
    const dir = home(`server = "${server.url}"\ntoken = "${key}"\nfarm = "${id}"\n`);
    const approvals: Promise<unknown>[] = [];
    const result = await run(server, ["login", other], {
      home: dir,
      onStderr: (text) => {
        const code = /enter the code ([A-Z]{4}-[A-Z]{4})/.exec(text)?.[1];
        if (code === undefined || approvals.length > 0) return;
        approvals.push(
          call(server, "/api/v1/device-auth/approve", {
            method: "POST",
            origin: "same",
            cookie,
            body: { userCode: code },
          }),
        );
      },
    });
    await Promise.all(approvals);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("It replaces the token by-laptop.");
    expect(result.stderr).toContain(
      `Replaced the server ${server.url}/ in ~/.config/boardyard/config.toml with http://${other}/, the same farm under another address.`,
    );
    const file = readFileSync(join(dir, CONFIG_PATH), "utf8");
    expect(file).toContain(`server = "http://${other}/"`);
    expect(file).toContain(`farm = "${id}"`);
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(401);
  });

  it("lets by logout sign out under another address of the farm, and refuses an impostor", async () => {
    const { server, key, id, other } = await farm();
    const text = `server = "${server.url}"\ntoken = "${key}"\nfarm = "${id}"\n`;
    // A server that relays the challenge to the farm: the proof names the farm's Host, not the impostor's.
    const refused = await run(server, ["logout", "--server", "impostor.test"], {
      home: home(text),
      intercept: async (request) =>
        request.path.startsWith("/api/version") ? fetch(`${server.url}${request.path}`) : undefined,
    });
    expect(refused.code).toBe(2);
    expect(sentToken(refused)).toEqual([]);

    const dir = home(text);
    const result = await run(server, ["logout", "--server", other], { home: dir });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("revoked the token by-laptop and removed it from ~/.config/boardyard/config.toml.");
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(401);
  });
});
