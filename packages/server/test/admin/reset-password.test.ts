import { describe, expect, it } from "vitest";
import { runAdmin } from "../../src/admin/cli.ts";
import { cancelled, TerminalLines } from "../../src/admin/reset-password.ts";
import { AUTH_ENDED_CLOSE } from "../../src/auth/ws-registry.ts";
import {
  authServer,
  call,
  closed,
  firstRun,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  openEvents,
  originOf,
} from "../auth/helpers.ts";
import { tempDir } from "../db/helpers.ts";

const NEW_PASSWORD = "a whole new password";

/** Runs `boardyard admin reset-password` on `dataDir`, answering each password prompt from `answers`. */
async function reset(dataDir: string, answers: string[], options: { interactive?: boolean; json?: boolean } = {}) {
  let stdout = "";
  let stderr = "";
  const prompts: string[] = [];
  const code = await runAdmin(["reset-password", ...(options.json ? ["--json"] : [])], {
    env: { BOARDYARD_DATA_DIR: dataDir },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    readSecret: async (prompt) => {
      prompts.push(prompt);
      return answers.shift() ?? "";
    },
    interactive: options.interactive ?? false,
  });
  return { code, stdout, stderr, prompts };
}

const signIn = (server: Parameters<typeof call>[0], password: string) =>
  call(server, "/api/v1/auth/sign-in/email", {
    method: "POST",
    origin: "same",
    body: { email: OWNER_EMAIL, password },
  });

describe("boardyard admin reset-password", () => {
  it("sets a new password through the running server, signs out every session and closes its WebSockets", async () => {
    const { server, dataDir } = await authServer();
    const cookie = await firstRun(server);
    const socket = await openEvents(server, { cookie, origin: originOf(server) });
    const ended = closed(socket);

    const result = await reset(dataDir, [NEW_PASSWORD, NEW_PASSWORD], { interactive: true });
    expect(result).toMatchObject({
      code: 0,
      stdout: `Set a new password for ${OWNER_EMAIL}; 1 session signed out.\n`,
      prompts: ["New password: ", "Repeat it: "],
    });
    expect(await ended).toEqual({ code: AUTH_ENDED_CLOSE.code, reason: AUTH_ENDED_CLOSE.reason });
    expect((await call(server, "/api/v1/status", { cookie })).status).toBe(401);
    expect((await signIn(server, OWNER_PASSWORD)).status).toBe(401);
    expect((await signIn(server, NEW_PASSWORD)).status).toBe(200);
  });

  it("changes the database directly while the server is stopped", async () => {
    const { server, dataDir } = await authServer();
    await firstRun(server);
    await server.close();

    const result = await reset(dataDir, [NEW_PASSWORD], { json: true });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ email: OWNER_EMAIL, sessionsEnded: 1, direct: true });

    const { server: again } = await authServer({ dataDir });
    expect((await signIn(again, OWNER_PASSWORD)).status).toBe(401);
    expect((await signIn(again, NEW_PASSWORD)).status).toBe(200);
    const text = await reset(dataDir, [OWNER_PASSWORD]);
    expect(text.stdout).toBe(`Set a new password for ${OWNER_EMAIL}; 1 session signed out.\n`);
  });

  it("refuses a short password or two that differ, and changes nothing", async () => {
    const { server, dataDir } = await authServer();
    await firstRun(server);
    const short = await reset(dataDir, ["short"]);
    expect(short.code).toBe(2);
    expect(short.stderr).toBe(
      "boardyard admin: The password must be 8 to 128 characters long. (invalid_request)\n" +
        "hint: Run boardyard admin reset-password again with a longer password.\n",
    );
    const differ = await reset(dataDir, [NEW_PASSWORD, "something else"], { interactive: true });
    expect(differ.code).toBe(2);
    expect(differ.stderr).toContain("The two passwords differ; nothing was changed.");
    expect((await signIn(server, OWNER_PASSWORD)).status).toBe(200);
  });

  it("prints a cancelled prompt without a hint line", async () => {
    let stderr = "";
    const code = await runAdmin(["reset-password"], {
      env: { BOARDYARD_DATA_DIR: tempDir("boardyard-cancel-") },
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
      readSecret: async () => {
        throw cancelled();
      },
    });
    expect(code).toBe(2);
    expect(stderr).toBe("boardyard admin: Cancelled; nothing was changed. (invalid_request)\n");
  });

  it("says so when no account exists yet, with the server running or not", async () => {
    const { server, dataDir } = await authServer();
    const running = await reset(dataDir, [NEW_PASSWORD]);
    expect(running.code).toBe(1);
    expect(running.stderr).toContain("No owner account exists yet. (not_found)");
    await server.close();
    expect((await reset(dataDir, [NEW_PASSWORD])).stderr).toContain("No owner account exists yet. (not_found)");
    const empty = await reset(tempDir("boardyard-none-"), [NEW_PASSWORD]);
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("No boardyard database at");
  });
});

describe("the terminal password reader", () => {
  const lines = (...chunks: string[]) => {
    const reader = new TerminalLines();
    for (const chunk of chunks) reader.feed(chunk);
    const out: (string | null)[] = [];
    for (let line = reader.next(); line !== undefined; line = reader.next()) out.push(line);
    return out;
  };

  it("keeps a second pasted line for the next prompt, and reads CR, LF and CRLF as one Enter", () => {
    expect(lines("first pass\rsecond pass\r")).toEqual(["first pass", "second pass"]);
    expect(lines("one\r\ntwo\n")).toEqual(["one", "two"]);
    expect(lines("spl", "it\r")).toEqual(["split"]);
  });

  it("deletes with Backspace, drops escape sequences and control characters, and cancels on Ctrl-C or Ctrl-D", () => {
    expect(lines("pasx\u007fs\r")).toEqual(["pass"]);
    expect(lines("a\u001b[Db\u001bOAc\u0001\r")).toEqual(["abc"]);
    expect(lines("half\u0003")).toEqual([null]);
    expect(lines("\u0004")).toEqual([null]);
  });
});
