import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunningServer } from "@boardyard/server/src/main.ts";
import { authServer, call, createToken, firstRun } from "@boardyard/server/test/auth/helpers.ts";
import { insertBoard } from "@boardyard/server/test/helpers.ts";
import { ErrorBodySchema, LeaseRequestResultSchema } from "@boardyard/shared";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { CONFIG_PATH } from "../../src/config.ts";
import { Interrupted, type Terminal } from "../../src/context.ts";
import { type ByOptions, by, jsonResponse, requestsTo, tempDir } from "../helpers.ts";

const posix = process.platform !== "win32";

/** A farm with an owner account: its server, the owner's session cookie, and its address as by writes it. */
async function farm() {
  const { server } = await authServer();
  const cookie = await firstRun(server);
  return { server, cookie, address: `${server.url}/` };
}

/** A home directory, with config.toml holding `text` (mode `mode`) when given. */
function home(text?: string, mode = 0o600): string {
  const dir = tempDir("by-home-");
  if (text === undefined) return dir;
  const path = join(dir, CONFIG_PATH);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
  return dir;
}

const fileOf = (dir: string) => parse(readFileSync(join(dir, CONFIG_PATH), "utf8"));

/** The owner's decision on the code `by login` shows, once it shows one. */
type Decision = { action: "approve" | "deny"; body?: Record<string, unknown> };

/**
 * Runs `by login args` against `server` with no BOARDYARD_TOKEN or BOARDYARD_SERVER unless `options.env` sets them,
 * and makes `decision` on the code with the owner's session as soon as by prints it.
 */
async function login(
  server: RunningServer,
  cookie: string,
  args: string[],
  options: ByOptions & { decision?: Decision; onCode?: (code: string) => void } = {},
) {
  let decided = false;
  const decisions: Promise<unknown>[] = [];
  const result = await by({ server }, ["login", ...args], {
    ...options,
    env: { BOARDYARD_TOKEN: "", BOARDYARD_SERVER: "", ...options.env },
    onStderr: (text) => {
      const code = /enter the code ([A-Z]{4}-[A-Z]{4})/.exec(text)?.[1];
      if (code === undefined || decided) return;
      decided = true;
      options.onCode?.(code);
      const decision = options.decision;
      if (decision === undefined) return;
      decisions.push(
        call(server, `/api/v1/device-auth/${decision.action}`, {
          method: "POST",
          origin: "same",
          cookie,
          body: { userCode: code, ...decision.body },
        }).then((answer) => expect(answer.status, JSON.stringify(answer.body)).toBe(200)),
      );
    },
  });
  await Promise.all(decisions);
  return result;
}

const approve = (name?: string): Decision => ({ action: "approve", body: name === undefined ? {} : { name } });

/** A fake terminal that answers `answer`, presses Enter at once, and records what it was asked and opened. */
function terminal(answer: string): Terminal & { asked: string[]; opened: string[] } {
  const asked: string[] = [];
  const opened: string[] = [];
  return {
    interactive: true,
    display: true,
    asked,
    opened,
    ask: async (question) => {
      asked.push(question);
      return answer;
    },
    enter: () => Promise.resolve(),
    open: async (url) => {
      opened.push(url);
      return true;
    },
  };
}

describe("by login", () => {
  it.runIf(posix)("saves the approved token with mode 0600 and keeps the file's other keys", async () => {
    const { server, cookie, address } = await farm();
    const dir = home('editor = "vim"\n', 0o644);
    const result = await login(server, cookie, [server.url, "--json"], { home: dir, decision: approve("by-laptop") });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain(`To sign in, open ${address}authorize and enter the code `);
    expect(result.stderr).not.toContain("Press Enter");
    const answer = JSON.parse(result.stdout);
    expect(answer).toEqual({
      server: address,
      name: "by-laptop",
      expiresAt: null,
      configPath: join(dir, CONFIG_PATH),
      replaced: null,
    });
    expect(statSync(join(dir, CONFIG_PATH)).mode & 0o777).toBe(0o600);
    const file = fileOf(dir);
    // With the ID the farm proved at this address.
    expect(file).toEqual({
      editor: "vim",
      server: address,
      token: expect.any(String),
      farm: expect.stringMatching(/^farm_/),
    });
    expect((await call(server, "/api/v1/boards", { token: file.token as string })).status).toBe(200);
    // The polls carry no token; the start carried none either, since the file held none.
    expect(result.requests.every((request) => request.headers.authorization === undefined)).toBe(true);
  });

  it("replaces the file's token for the same farm, keeping its name and its lease", async () => {
    const { server, cookie, address } = await farm();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const old = await createToken(server, cookie, "by-laptop");
    const granted = await call(server, "/api/v1/leases", {
      method: "POST",
      token: old,
      body: { selector: { chip: "esp32c6" } },
    });
    const parsed = LeaseRequestResultSchema.parse(granted.body);
    if (parsed.kind !== "lease") throw new Error("expected a lease");
    const leaseId = parsed.lease.id;
    // The same farm under the spelling the owner's command wrote.
    const dir = home(`server = "${server.url}"\ntoken = "${old}"\n`);

    const result = await login(server, cookie, [], { home: dir, decision: approve() });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      "The new token replaces by-laptop, the one in ~/.config/boardyard/config.toml, and keeps its leases.",
    );
    expect(result.stdout).toBe(
      [
        `Signed in to ${address} as by-laptop; the token is in ~/.config/boardyard/config.toml.`,
        "It does not expire.",
        `It replaces the token by-laptop and keeps its 1 active lease (${leaseId}). A by run or by exec still running with the old token loses its tunnel and cannot release its lease; by release can.`,
        "Next: by boards, then by skill install.",
        "",
      ].join("\n"),
    );
    const [start] = requestsTo(result, "POST", "/api/v1/device-auth");
    expect(start?.headers.authorization).toBe(`Bearer ${old}`);
    for (const poll of requestsTo(result, "POST", "/api/v1/device-auth/token")) {
      expect(poll.headers.authorization).toBeUndefined();
    }
    const file = fileOf(dir);
    expect(file.server).toBe(server.url);
    expect(file.token).not.toBe(old);
    expect((await call(server, "/api/v1/boards", { token: old })).status).toBe(401);
    const leases = await call(server, "/api/v1/leases?owner=me", { token: file.token as string });
    expect(JSON.stringify(leases.body)).toContain(leaseId);
  });

  it("asks for the server and opens the browser on Enter in a terminal", async () => {
    const { server, cookie, address } = await farm();
    const term = terminal(server.url);
    const result = await login(server, cookie, [], { home: home(), terminal: term, decision: approve("by-laptop") });
    expect(result.code, result.stderr).toBe(0);
    expect(term.asked).toEqual(["Server address [boardyard.local]: "]);
    expect(result.stderr).toContain("Press Enter to open it in the browser.");
    await expect.poll(() => term.opened).toEqual([`${address}authorize`]);
  });

  it("asks nothing with --json, and offers no Enter without a display", async () => {
    const term = terminal("never");
    const result = await by({ server: { url: "http://farm.test" } }, ["login", "--json"], {
      env: { BOARDYARD_TOKEN: "", BOARDYARD_SERVER: "" },
      home: home(),
      terminal: term,
      intercept: () => jsonResponse(404, { error: { code: "not_found", message: "No such farm." } }),
    });
    expect(term.asked).toEqual([]);
    expect(result.code).toBe(1);

    const { server, cookie } = await farm();
    const headless = { ...terminal("never"), display: false };
    const over = await login(server, cookie, [server.url], {
      home: home(),
      terminal: headless,
      decision: approve("by-ssh"),
    });
    expect(over.code, over.stderr).toBe(0);
    expect(over.stderr).not.toContain("Press Enter");
  });

  it("exits 1 when the owner denies the request in the browser", async () => {
    const { server, cookie } = await farm();
    const dir = home();
    const result = await login(server, cookie, [server.url, "--json"], { home: dir, decision: { action: "deny" } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("by: The request was denied in the browser. (denied)\nhint: Run: by login\n");
    expect(ErrorBodySchema.parse(JSON.parse(result.stdout)).error).toMatchObject({
      code: "sign_in_failed",
      reason: "denied",
    });
    expect(() => statSync(join(dir, CONFIG_PATH))).toThrow();
  });

  it("exits 1 when the code expires or the farm forgot the request", async () => {
    const { server, cookie } = await farm();
    const poll = "/api/v1/device-auth/token";
    const expired = await login(server, cookie, [server.url], {
      home: home(),
      intercept: (request) => (request.path === poll ? jsonResponse(200, { status: "expired" }) : undefined),
    });
    expect(expired.code).toBe(1);
    expect(expired.stderr).toContain("by: The code expired. (expired)\nhint: Run: by login\n");

    const forgotten = await login(server, cookie, [server.url], {
      home: home(),
      intercept: (request) =>
        request.path === poll
          ? jsonResponse(404, { error: { code: "not_found", message: "The farm does not know this sign-in request." } })
          : undefined,
    });
    expect(forgotten.code).toBe(1);
    expect(forgotten.stderr).toContain(
      "by: The sign-in request is no longer known to the farm (it expired or the server restarted).\nhint: Run: by login\n",
    );
  });

  it("exits 1 with the server's sign_in_failed, and follows slow_down's interval", async () => {
    const { server, cookie } = await farm();
    const poll = "/api/v1/device-auth/token";
    let polls = 0;
    const result = await login(server, cookie, [server.url], {
      home: home(),
      intercept: (request) => {
        if (request.path !== poll) return undefined;
        polls++;
        if (polls === 1) return jsonResponse(200, { status: "slow_down", interval: 10 });
        return jsonResponse(409, {
          error: {
            code: "sign_in_failed",
            reason: "name_taken",
            message:
              "The farm approved the sign-in but could not create the token: another token is named by-laptop now.",
            retryable: false,
            hint: "Run by login again and give the token another name on the Authorize page.",
          },
        });
      },
    });
    expect(result.code).toBe(1);
    expect(polls).toBe(2);
    expect(result.stderr).toContain(
      "by: The farm approved the sign-in but could not create the token: another token is named by-laptop now. (name_taken)",
    );
  });

  it("warns about BOARDYARD_TOKEN, BOARDYARD_SERVER and a token of another farm, which it does not send", async () => {
    const { server, cookie, address } = await farm();
    const dir = home('server = "other-farm.test"\ntoken = "other-token"\n');
    const result = await login(server, cookie, [server.url], {
      home: dir,
      env: { BOARDYARD_TOKEN: "ci-token", BOARDYARD_SERVER: "ci-farm.test" },
      decision: approve("by-laptop"),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      "BOARDYARD_TOKEN is set in this shell and overrides the token saved here; unset it to use the new one.",
    );
    expect(result.stderr).toContain(
      "BOARDYARD_SERVER is set in this shell (ci-farm.test) and overrides the server saved here.",
    );
    expect(result.stderr).toContain(
      "Replaced the server http://other-farm.test/ in ~/.config/boardyard/config.toml. If it was another farm, its token is still valid there: revoke it in that farm's web UI (Tokens).",
    );
    expect(result.requests.every((request) => request.headers.authorization === undefined)).toBe(true);
    expect(fileOf(dir)).toMatchObject({ server: address });
  });

  it("writes a good server over a file whose server is not an address, sending its token nowhere", async () => {
    const { server, cookie, address } = await farm();
    const dir = home('server = "ftp://old-farm"\ntoken = "old-token"\n');
    const result = await login(server, cookie, [server.url], { home: dir, decision: approve("by-laptop") });
    expect(result.code, result.stderr).toBe(0);
    expect(result.requests.every((request) => request.headers.authorization === undefined)).toBe(true);
    expect(result.stderr).toContain("Replaced the server ftp://old-farm in ~/.config/boardyard/config.toml.");
    expect(fileOf(dir)).toMatchObject({ server: address });
  });

  it("names an old server without the browser sign-in", async () => {
    const { server, cookie } = await farm();
    const result = await login(server, cookie, [server.url], {
      home: home(),
      intercept: (request) =>
        request.method === "POST" && request.path === "/api/v1/device-auth"
          ? jsonResponse(404, { error: { code: "not_found", message: "No route POST /api/v1/device-auth." } })
          : undefined,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(
      /by: The farm's server \(.+\) has no browser sign-in; update it, or create a token in its web UI \(Tokens\)\./,
    );
  });

  it("says so when the farm has no owner account yet", async () => {
    const { server } = await authServer();
    const result = await by({ server }, ["login", server.url], {
      env: { BOARDYARD_TOKEN: "", BOARDYARD_SERVER: "" },
      home: home(),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `by: This farm has no owner account yet. Open ${server.url}/ to create it, then run by login again.`,
    );
  });

  it("refuses --token and a second address before sending anything", async () => {
    const { server, cookie } = await farm();
    const flagged = await login(server, cookie, [server.url, "--token", "x"], { home: home() });
    expect(flagged.code).toBe(2);
    expect(flagged.stderr).toContain(
      "by: by login gets its token from the browser; --token and BOARDYARD_TOKEN are for commands that use one.",
    );
    expect(flagged.requests).toEqual([]);
    const two = await login(server, cookie, ["a", "b"], { home: home() });
    expect(two.code).toBe(2);
    expect(two.requests).toEqual([]);
  });

  it("exits 130 after Ctrl+C while it waits", async () => {
    const { server, cookie } = await farm();
    const controller = new AbortController();
    const result = await login(server, cookie, [server.url], {
      home: home(),
      signal: controller.signal,
      onCode: () => setTimeout(() => controller.abort(new Interrupted("SIGINT")), 20),
    });
    expect(result.code).toBe(130);
  });
});
