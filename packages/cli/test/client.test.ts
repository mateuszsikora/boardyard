import { BoardListSchema, type BoardyardError } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { Client, type ClientOptions, type FetchLike, FILE_TOKEN_HINT } from "../src/client.ts";
import { jsonResponse } from "./helpers.ts";

const REFUSED = {
  error: {
    code: "unauthorized",
    message: "The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.",
    retryable: false,
    hint: "Send Authorization: Bearer <token> with a token the farm owner created for you.",
  },
};

/** A client of a fake server that refuses every token but `good`, recording the tokens it was sent. */
function client(token: string, options: Partial<ClientOptions> = {}) {
  const sent: (string | undefined)[] = [];
  const fetchLike: FetchLike = async (_url, init) => {
    const auth = (init.headers as Record<string, string>).authorization;
    sent.push(auth);
    return auth === "Bearer good" ? jsonResponse(200, { boards: [] }) : jsonResponse(401, REFUSED);
  };
  const made = new Client({
    server: new URL("http://farm.test/"),
    token,
    version: "0.3.0",
    signal: new AbortController().signal,
    fetch: fetchLike,
    ...options,
  });
  return { client: made, sent };
}

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: unknown) => error as BoardyardError,
  );

describe("Client and a refused token", () => {
  it("tells to run by login only when the token came from the configuration file", async () => {
    const fromFile = await refusal(client("old", { tokenSource: "config" }).client.call("listBoards", BoardListSchema));
    expect(fromFile).toMatchObject({ code: "unauthorized", message: REFUSED.error.message, hint: FILE_TOKEN_HINT });
    expect(fromFile.hint).toBe(
      "The token in ~/.config/boardyard/config.toml was not accepted (revoked, expired or replaced). Run: by login",
    );
    for (const tokenSource of ["env", "flag"] as const) {
      const other = await refusal(client("old", { tokenSource }).client.call("listBoards", BoardListSchema));
      expect(other.hint).toBe(REFUSED.error.hint);
    }
  });

  it("sends the request once more with a token it reads again, and only when that token is new", async () => {
    const reloaded = client("old", { tokenSource: "config", reloadToken: async () => "good" });
    expect(await reloaded.client.call("listBoards", BoardListSchema)).toEqual({ boards: [] });
    expect(reloaded.sent).toEqual(["Bearer old", "Bearer good"]);

    const same = client("old", { tokenSource: "config", reloadToken: async () => "old" });
    expect((await refusal(same.client.call("listBoards", BoardListSchema))).hint).toBe(FILE_TOKEN_HINT);
    expect(same.sent).toEqual(["Bearer old"]);

    // A new token the server refuses too is not tried a third time.
    let reads = 0;
    const worse = client("old", {
      reloadToken: async () => {
        reads++;
        return `new-${reads}`;
      },
    });
    await refusal(worse.client.call("listBoards", BoardListSchema));
    expect(worse.sent).toEqual(["Bearer old", "Bearer new-1"]);

    const tries = { count: 0 };
    const counted = client("old", { reloadToken: async () => "good" });
    await counted.client.call("listBoards", BoardListSchema, { tries });
    expect(tries.count).toBe(2);

    const failing = client("old", {
      reloadToken: () => Promise.reject(new Error("config.toml has mode 0644")),
    });
    expect((await refusal(failing.client.call("listBoards", BoardListSchema))).code).toBe("unauthorized");
    expect(await failing.client.refreshToken()).toBe(false);
  });

  it("sends every request refused at once again, after one read of the token", async () => {
    let reads = 0;
    const both = client("old", {
      reloadToken: async () => {
        reads++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return "good";
      },
    });
    const results = await Promise.allSettled([
      both.client.call("listBoards", BoardListSchema),
      both.client.call("listBoards", BoardListSchema),
      both.client.call("listBoards", BoardListSchema),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(reads).toBe(1);
    expect(both.sent.filter((each) => each === "Bearer good")).toHaveLength(3);
  });

  it("looks in the file before a request when it has no token yet, as a by mcp started before by login", async () => {
    let saved: string | null = null;
    const empty = new Client({
      server: new URL("http://farm.test/"),
      token: null,
      version: "0.3.0",
      signal: new AbortController().signal,
      fetch: async (_url, init) => {
        const auth = (init.headers as Record<string, string>).authorization;
        return auth === "Bearer good" ? jsonResponse(200, { boards: [] }) : jsonResponse(401, REFUSED);
      },
      reloadToken: async () => saved,
    });
    expect((await refusal(empty.call("listBoards", BoardListSchema))).message).toContain("by has no token");
    saved = "good";
    expect(await empty.call("listBoards", BoardListSchema)).toEqual({ boards: [] });
    // A token read that way is the file's: a refusal of it says to run by login.
    const stale = new Client({
      server: new URL("http://farm.test/"),
      token: null,
      version: "0.3.0",
      signal: new AbortController().signal,
      fetch: async () => jsonResponse(401, REFUSED),
      reloadToken: async () => "revoked",
    });
    expect((await refusal(stale.call("listBoards", BoardListSchema))).hint).toBe(FILE_TOKEN_HINT);
  });

  it("counts a token another refusal took since, as a tunnel's reconnect needs", async () => {
    const { client: made } = client("old", { reloadToken: async () => "good" });
    // The tunnel opened with the old token; the event stream's refusal took the new one first.
    const tunnelOpenedAt = made.tokenGeneration;
    expect(await made.refreshToken()).toBe(true);
    expect(await made.refreshToken(tunnelOpenedAt)).toBe(true);
    // Refused with the new token too: nothing else to try.
    expect(await made.refreshToken()).toBe(false);
  });
});
