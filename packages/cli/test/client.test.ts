import { MAX_UPLOAD_BYTES } from "@boardyard/server/src/api/flash.ts";
import { BoardListSchema, type BoardyardError, IDEMPOTENCY_KEY_HEADER, type RouteId } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import {
  BOARD_ACTIONS,
  type CallOptions,
  Client,
  type ClientOptions,
  type FetchLike,
  FILE_TOKEN_HINT,
  PROXY_DOWN_HINT,
  PROXY_TOO_LARGE_HINT,
  RESEND_DELAYS_MS,
} from "../src/client.ts";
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

describe("Client and an answer without a boardyard error", () => {
  /** A client whose every request is answered with a fresh `answer()`, counting the requests. */
  function answeredBy(answer: () => Response) {
    const sent = { count: 0 };
    const made = new Client({
      server: new URL("http://farm.test/"),
      token: "good",
      version: "0.3.0",
      signal: new AbortController().signal,
      fetch: async () => {
        sent.count++;
        return answer();
      },
    });
    return { client: made, sent };
  }

  /** The error of a request of route `id` answered with `answer()`, and the requests it took. */
  async function errorOf(id: RouteId, answer: () => Response, options: CallOptions = {}) {
    const { client: made, sent } = answeredBy(answer);
    const error = await refusal(made.call(id, BoardListSchema, options));
    return { error, sent: sent.count, seen: { ...error, message: error.message } };
  }

  /** The error of `POST /api/v1/leases/lease_1/reset`, which `by` never sends again, and the requests it took. */
  const resetError = (answer: () => Response) => errorOf("resetBoard", answer, { params: { id: "lease_1" } });

  const RESET = "/api/v1/leases/lease_1/reset";
  const STILL_DOWN =
    "If it keeps answering like this, check that the boardyard server (and any proxy in front of it) is running.";
  const BOARD_HINT = `The server may have got the request and carried it out anyway: see what it did (by log LEASE, the MCP tool read_serial) before sending it again. ${STILL_DOWN}`;
  const html = (status: number, page: string) => () =>
    new Response(page, { status, headers: { "content-type": "text/html" } });

  it("says the server is not answering on a proxy's 503 page, sends a safe route again, and says to try again", async () => {
    const { client: made, sent } = answeredBy(html(503, "<html><h1>503 Service Temporarily Unavailable</h1></html>"));
    const error = await refusal(made.call("listBoards", BoardListSchema));
    expect(sent.count).toBe(1 + RESEND_DELAYS_MS.length);
    expect({ ...error, message: error.message }).toMatchObject({
      code: "internal_error",
      message:
        "The address answered /api/v1/boards with HTTP 503 and no boardyard error: the boardyard server behind it is not answering right now, perhaps restarting.",
      hint: `The farm may be restarting or being updated: try again in a minute. ${STILL_DOWN}`,
      retryable: true,
      status: 503,
    });
    expect(error.hint).toBe(PROXY_DOWN_HINT);
  });

  it("says the server may have done it on a 502 with an empty body to a route it does not send again", async () => {
    const { error, sent, seen } = await resetError(() => new Response("", { status: 502 }));
    expect(sent).toBe(1);
    expect(seen).toMatchObject({
      code: "internal_error",
      message: `The address answered ${RESET} with HTTP 502 and no boardyard error: the boardyard server behind it is not answering right now, perhaps restarting.`,
      hint: BOARD_HINT,
      retryable: true,
      status: 502,
    });
    expect(error.hint).not.toContain("try again in a minute");
  });

  it("says the proxy gave up waiting on a 504, and names its read timeout for a route it does not send again", async () => {
    const { sent, seen } = await resetError(() => new Response("", { status: 504 }));
    expect(sent).toBe(1);
    expect(seen).toMatchObject({
      code: "internal_error",
      message: `The address answered ${RESET} with HTTP 504 and no boardyard error: the proxy in front of the farm gave up waiting for the boardyard server, which may be restarting or still at work on the request.`,
      hint: `${BOARD_HINT} A proxy whose read timeout is shorter than a flash or a capture answers 504 every time; its owner can raise the timeout.`,
      retryable: true,
      status: 504,
    });
  });

  it("names the proxy's read timeout on a 504 to a power action too, which may wait for its capture", async () => {
    const { sent, seen } = await errorOf("powerBoard", () => new Response("", { status: 504 }), {
      params: { id: "lease_1" },
    });
    expect(sent).toBe(1);
    expect(seen).toMatchObject({
      status: 504,
      hint: `${BOARD_HINT} A proxy whose read timeout is shorter than a flash or a capture answers 504 every time; its owner can raise the timeout.`,
    });
  });

  it("gives the hint that the server may have done it to exactly the flash, reset and power of a lease", async () => {
    // A new action on a leased board whose resend in the registry is never joins BOARD_ACTIONS and fails here, to be
    // added on purpose, with its capture in CAPTURING when it has one.
    expect([...BOARD_ACTIONS].sort()).toEqual(["flashBoard", "powerBoard", "resetBoard"]);
    for (const id of BOARD_ACTIONS) {
      const { seen } = await errorOf(id, () => new Response("", { status: 503 }), { params: { id: "lease_1" } });
      expect(seen.hint).toBe(BOARD_HINT);
    }
  });

  it("says to try again on a 503 to a request by sends once that acts on no board, such as by login's", async () => {
    const { sent, seen } = await errorOf("startDeviceAuth", () => new Response("", { status: 503 }));
    expect(sent).toBe(1);
    expect(seen).toMatchObject({
      message:
        "The address answered /api/v1/device-auth with HTTP 503 and no boardyard error: the boardyard server behind it is not answering right now, perhaps restarting.",
      hint: PROXY_DOWN_HINT,
    });
  });

  it("says a lease may have been made on a 502 to a new lease, sent again with its key first", async () => {
    const { sent, seen } = await errorOf("createLease", () => new Response("", { status: 502 }), {
      headers: { [IDEMPOTENCY_KEY_HEADER]: "key-1" },
    });
    expect(sent).toBe(1 + RESEND_DELAYS_MS.length);
    expect(seen).toMatchObject({
      status: 502,
      hint: `The farm may be restarting or being updated: try again in a minute, but the lease may have been made anyway: by leases (the MCP tool list_my_leases) lists it. ${STILL_DOWN}`,
    });
  });

  it("asks to check the address on a 404 page of something that is not boardyard", async () => {
    const { seen } = await resetError(html(404, "<html><body>Not Found</body></html>"));
    expect(seen).toMatchObject({
      code: "internal_error",
      message: `The server answered ${RESET} with HTTP 404 and no boardyard error.`,
      hint: "Check that the address names a boardyard server and not a proxy in front of it.",
      retryable: false,
      status: 404,
    });
  });

  it("says a proxy refused the upload for its size on a 413 page, and names the limit it must allow", async () => {
    const { sent, seen } = await errorOf(
      "flashBoard",
      html(413, "<html><h1>413 Request Entity Too Large</h1></html>"),
      { params: { id: "lease_1" } },
    );
    expect(sent).toBe(1);
    expect(seen).toMatchObject({
      code: "payload_too_large",
      message:
        "The address answered /api/v1/leases/lease_1/flash with HTTP 413 and no boardyard error: something in front of the boardyard server, such as a reverse proxy, refused the upload for its size.",
      hint: PROXY_TOO_LARGE_HINT,
      retryable: false,
      status: 413,
    });
    expect(seen.hint).toBe(
      "The body limit of the proxy in front of the farm must allow the server's own: 16 MiB of image plus 64 KiB for the form around it. Its owner can raise it, for nginx with client_max_body_size 17m.",
    );
  });

  it("names a proxy limit that lets the largest upload the server reads through", () => {
    // PROXY_TOO_LARGE_HINT and the documents say 16 MiB plus 64 KiB, and 17m for nginx: change them with the limit.
    expect(MAX_UPLOAD_BYTES).toBe(16 * 1024 * 1024 + 64 * 1024);
    expect(MAX_UPLOAD_BYTES).toBeLessThanOrEqual(17 * 1024 * 1024);
  });

  it("keeps the server's own error on a 413 with a boardyard error", async () => {
    const body = {
      error: {
        code: "payload_too_large",
        message: "The upload is larger than the 16842752 bytes the server reads.",
        retryable: false,
        hint: "details.limit gives the limit in bytes; flash a smaller image.",
        details: { limit: 16_842_752 },
      },
    };
    const { seen } = await errorOf("flashBoard", () => jsonResponse(413, body), { params: { id: "lease_1" } });
    expect(seen).toMatchObject({ ...body.error, status: 413 });
  });

  it("keeps the hint to check the address for a 500 without a boardyard error", async () => {
    const { seen } = await resetError(() => new Response("oops", { status: 500 }));
    expect(seen).toMatchObject({
      code: "internal_error",
      message: `The server answered ${RESET} with HTTP 500 and no boardyard error.`,
      hint: "Check that the address names a boardyard server and not a proxy in front of it.",
      retryable: true,
      status: 500,
    });
  });

  it("reads a boardyard error in a 503 as the server's", async () => {
    const body = { error: { code: "internal_error", message: "The server is starting.", retryable: true } };
    const { seen } = await resetError(() => jsonResponse(503, body));
    expect(seen).toMatchObject({ code: "internal_error", message: "The server is starting.", status: 503 });
  });
});
