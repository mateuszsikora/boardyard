import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { type BoardyardError, VersionResponseSchema } from "@boardyard/shared";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Client, type ClientOptions, redirectedServer } from "../src/client.ts";
import { httpFetch } from "../src/http.ts";
import { TEST_CERT, TEST_KEY } from "./tls.ts";

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };

const servers: http.Server[] = [];
const closers: (() => void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) server.close();
  }
});

type Served = {
  url: URL;
  /** The requests whose body has arrived. */
  seen: Seen[];
  /** The requests that reached the server, also those whose body never ended. */
  started: { count: number };
  /** Stops the server, so its port refuses connections. */
  close: () => Promise<void>;
};

/**
 * A raw HTTP server, or HTTPS with the certificate of test/tls.ts: `answer` writes the answer to each request, after
 * the request's body has arrived.
 */
async function serve(
  answer: (seen: Seen, res: http.ServerResponse) => void,
  protocol: "http" | "https" = "http",
): Promise<Served> {
  const seen: Seen[] = [];
  const started = { count: 0 };
  const onRequest: http.RequestListener = (req, res) => {
    started.count++;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const request = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      seen.push(request);
      answer(request, res);
    });
  };
  const server =
    protocol === "https"
      ? https.createServer({ cert: TEST_CERT, key: TEST_KEY }, onRequest)
      : http.createServer(onRequest);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  };
  return { url: new URL(`${protocol}://127.0.0.1:${(server.address() as AddressInfo).port}/`), seen, started, close };
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "x-extra": "1" });
  res.end(JSON.stringify(body));
};

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error as BoardyardError,
  );

describe("httpFetch", () => {
  it("sends a FormData body as multipart with its length, and returns the answer's status, headers and body", async () => {
    const farm = await serve((_, res) => json(res, 201, { ok: true }));
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array([1, 2, 3])]), "app.bin");
    form.append("capture", "300");
    const response = await httpFetch(new URL("upload?x=1", farm.url), {
      method: "POST",
      headers: { authorization: "Bearer t" },
      body: form,
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("x-extra")).toBe("1");
    expect(await response.json()).toEqual({ ok: true });
    const [seen] = farm.seen;
    expect(seen?.method).toBe("POST");
    expect(seen?.url).toBe("/upload?x=1");
    expect(seen?.headers.authorization).toBe("Bearer t");
    expect(seen?.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(Number(seen?.headers["content-length"])).toBe(seen?.body.length);
    expect(seen?.body.toString("latin1")).toContain('name="capture"\r\n\r\n300\r\n');
  });

  it("sends a JSON body and returns an answer without a body", async () => {
    const farm = await serve((_, res) => {
      res.writeHead(204);
      res.end();
    });
    const response = await httpFetch(farm.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "normal" }),
    });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(farm.seen[0]?.body.toString()).toBe('{"mode":"normal"}');
    expect(farm.seen[0]?.headers["content-type"]).toBe("application/json");
  });

  it("rejects with the signal's reason on an abort, and with fetch failed on a refused connection", async () => {
    const farm = await serve(() => {});
    const controller = new AbortController();
    const pending = httpFetch(farm.url, { method: "GET", signal: controller.signal });
    setTimeout(() => controller.abort(new Error("stop")), 50);
    await expect(pending).rejects.toThrow("stop");

    const closed = await serve(() => {});
    await closed.close();
    const refused = await httpFetch(closed.url, { method: "GET" }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(TypeError);
    expect((refused as TypeError).message).toBe("fetch failed");
    expect(((refused as TypeError).cause as { code?: string }).code).toBe("ECONNREFUSED");
  });

  it("sends nothing when the signal aborts while a large body is encoded", async () => {
    const farm = await serve(() => {});
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array(16 * 1024 * 1024)]), "big.bin");
    const controller = new AbortController();
    const pending = httpFetch(farm.url, { method: "POST", body: form, signal: controller.signal });
    setImmediate(() => controller.abort(new Error("stop")));
    await expect(pending).rejects.toThrow("stop");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(farm.started.count).toBe(0);
  });

  it("fails when the server closes the connection before the answer's end", async () => {
    const farm = await serve((_, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write("{");
      setTimeout(() => res.destroy(), 20);
    });
    const error = await httpFetch(farm.url, { method: "GET" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe("fetch failed");
  });
});

const client = (url: URL, options: Partial<ClientOptions> = {}) =>
  new Client({ server: url, token: "t", version: "0.4.0", signal: new AbortController().signal, ...options });

describe("The limit for making a connection (issue #229)", () => {
  /**
   * A server that accepts TCP and then says nothing, so a TLS handshake or a WebSocket upgrade with it never ends: a
   * connection that is never made, without an address outside this machine that drops packets.
   */
  async function silent() {
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      // Read, so that the client's close is seen.
      socket.resume();
      sockets.push(socket);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    closers.push(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, sockets };
  }

  it("fails a connection that is not made in time, and closes its socket", async () => {
    const { host, sockets } = await silent();
    const error = await httpFetch(new URL(`https://${host}/`), { method: "GET" }, 100).catch((caught) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).cause).toMatchObject({ message: "it did not accept a connection within 0.1 s" });
    await expect.poll(() => sockets.map((socket) => socket.destroyed)).toEqual([true]);
  });

  it.each(["http", "https"] as const)(
    "does not limit the answer once an %s connection is made, nor a request on a kept connection",
    async (protocol) => {
      const trusted = tls.getCACertificates("default");
      closers.push(() => tls.setDefaultCACertificates(trusted));
      tls.setDefaultCACertificates([...trusted, TEST_CERT]);
      const farm = await serve((_, res) => setTimeout(() => json(res, 200, {}), 700), protocol);
      expect((await httpFetch(farm.url, { method: "GET" }, 300)).status).toBe(200);
      expect((await httpFetch(farm.url, { method: "GET" }, 300)).status).toBe(200);
    },
  );

  it("sends a safe request three times, notes each repeat, and ends in server_unreachable", async () => {
    const { host } = await silent();
    const notes: string[] = [];
    const tries = { count: 0 };
    const made = client(new URL(`https://${host}/`), { connectTimeoutMs: 100, onNote: (text) => notes.push(text) });
    const error = await failure(made.call("getVersion", VersionResponseSchema, { tries }));
    const problem = `The server at https://${host} could not be reached: it did not accept a connection within 0.1 s`;
    expect(error).toMatchObject({ code: "server_unreachable", exitCode: 1, retryable: true });
    expect(error.message).toBe(`${problem}.`);
    expect(error.hint).toContain("Check the server address");
    expect(notes).toEqual([`${problem}; trying again (2 of 3).`, `${problem}; trying again (3 of 3).`]);
    expect(tries.count).toBe(3);
  });

  it("sends a reset once, without a note", async () => {
    const { host } = await silent();
    const notes: string[] = [];
    const tries = { count: 0 };
    const made = client(new URL(`https://${host}/`), { connectTimeoutMs: 100, onNote: (text) => notes.push(text) });
    const error = await failure(made.call("resetBoard", z.unknown(), { params: { id: "lease_1" }, tries }));
    expect(error.code).toBe("server_unreachable");
    expect(notes).toEqual([]);
    expect(tries.count).toBe(1);
  });

  it("gives up on an event stream that does not open, and tries again", async () => {
    const { host, sockets } = await silent();
    const drops: string[] = [];
    const events = client(new URL(`http://${host}/`), { connectTimeoutMs: 100 }).subscribe({
      onEvent: () => {},
      onDrop: (reason) => drops.push(reason),
    });
    closers.push(events.close);
    await events.ready;
    expect(drops).toEqual(["could not connect"]);
    await expect.poll(() => sockets.length).toBe(2);
  });
});

describe("Client's wait for an answer (issue #160)", () => {
  it("waits past its usual wait by the time the call adds, with its own transport", async () => {
    // Answers after 600 ms, longer than the 200 ms this client waits by default.
    const farm = await serve((_, res) => setTimeout(() => json(res, 200, { boards: [] }), 600));
    const slow = client(farm.url, { answerTimeoutMs: 200 });
    expect(await slow.call("listBoards", z.unknown(), { extraAnswerMs: 1000 })).toEqual({ boards: [] });
  });

  it("reports an answer that does not come in time as server_timeout, once, without the address hint", async () => {
    const farm = await serve(() => {});
    const tries = { count: 0 };
    const error = await failure(
      client(farm.url, { answerTimeoutMs: 200 }).call("getVersion", VersionResponseSchema, { tries }),
    );
    expect(error.code).toBe("server_timeout");
    expect(error.message).toBe(`The server at ${farm.url.origin} did not answer /api/version within 0.2 s.`);
    expect(error.hint).not.toContain("config.toml");
    expect(error.exitCode).toBe(1);
    // A safe route is sent again after a network failure, but not after a timeout.
    expect(tries.count).toBe(1);
  });

  it("still reports a server that cannot be reached as server_unreachable", async () => {
    const farm = await serve(() => {});
    await farm.close();
    const error = await failure(client(farm.url).call("getVersion", VersionResponseSchema));
    expect(error.code).toBe("server_unreachable");
    expect(error.message).toMatch(/could not be reached: connect ECONNREFUSED/);
  });

  it("reports a redirect as server_unreachable naming the address to use, without following it", async () => {
    const farm = await serve((_, res) => {
      res.writeHead(308, { location: "https://farm.example/api/version" });
      res.end();
    });
    const tries = { count: 0 };
    const error = await failure(client(farm.url).call("getVersion", VersionResponseSchema, { tries }));
    expect(error.code).toBe("server_unreachable");
    expect(error.message).toBe(
      `The server at ${farm.url.origin} answered /api/version with a redirect (HTTP 308) to https://farm.example/api/version.`,
    );
    expect(error.hint).toBe(
      "by does not follow redirects. Set the server address (--server, BOARDYARD_SERVER, or server in ~/.config/boardyard/config.toml) to https://farm.example if that is your farm (an agent asks its user to).",
    );
    expect(tries.count).toBe(1);
    expect(farm.seen).toHaveLength(1);
  });

  it("keeps the server's path prefix in the address a redirect points to", () => {
    const server = new URL("http://host/boardyard/");
    const url = new URL("http://host/boardyard/api/version");
    expect(redirectedServer(server, url, "https://host/boardyard/api/version")).toBe("https://host/boardyard/");
    expect(redirectedServer(server, url, "/elsewhere")).toBe("http://host");
    expect(
      redirectedServer(new URL("http://host/"), new URL("http://host/api/version"), "https://farm/api/version"),
    ).toBe("https://farm");
    expect(redirectedServer(server, url, "http://[bad")).toBe("http://[bad");
    // A match inside a path segment is no prefix.
    expect(
      redirectedServer(new URL("http://host/"), new URL("http://host/api/version"), "https://host/xapi/version"),
    ).toBe("https://host");
  });
});
