// The transport under `Client` (issue #160): `fetch` semantics over node:http and node:https, so that how long an
// answer may take is the client's own deadline (`answerTimeoutMs` of src/client.ts), not the runtime's. Node's
// `fetch` (undici) gives up waiting for an answer's headers after 300 s, and Bun's `fetch` after 300 s too, while
// `POST /leases/:id/flash` with a capture answers only after the capture, up to 10 minutes later. node:http has no
// such limit on Node or Bun. Documented in docs/features/cli-technical.md.

import http from "node:http";
import https from "node:https";

/** The sockets of `by`'s requests, kept open between requests as `fetch` keeps them. */
const AGENTS = {
  "http:": new http.Agent({ keepAlive: true }),
  "https:": new https.Agent({ keepAlive: true }),
} as const;

/** HTTP statuses whose answer has no body, which `new Response` refuses one for. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * Sends `init` to `input` like `fetch`, without a timeout of its own: only `init.signal` ends the wait. The body
 * (JSON or `FormData`) is encoded by `new Request`, as `fetch` encodes it, and sent with its length; the answer is
 * read whole before it is returned. It follows no redirect: a 3xx answer is returned as it is. An abort rejects with the signal's reason, a failed connection with the
 * socket's error (`connect ECONNREFUSED …`), under a TypeError `fetch failed` as `fetch` does.
 */
export async function httpFetch(input: URL, init: RequestInit): Promise<Response> {
  const signal = init.signal ?? undefined;
  signal?.throwIfAborted();
  const request = new Request(input, { ...init, signal: null });
  const body = request.body === null ? null : Buffer.from(await request.arrayBuffer());
  // An abort while the body was encoded (a large image) passed before the listener below exists: nothing is sent.
  signal?.throwIfAborted();
  const headers: Record<string, string> = Object.fromEntries(request.headers);
  if (body !== null) headers["content-length"] = String(body.length);
  const agent = AGENTS[input.protocol as keyof typeof AGENTS];
  if (agent === undefined)
    throw new TypeError("fetch failed", { cause: new Error(`unsupported protocol ${input.protocol}`) });
  const send = input.protocol === "https:" ? https.request : http.request;
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.aborted ? signal.reason : new TypeError("fetch failed", { cause: error }));
    };
    const onAbort = () => {
      outgoing.destroy();
      fail(signal?.reason);
    };
    const outgoing = send(input, { method: request.method, headers, agent }, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("error", fail);
      incoming.on("close", () => {
        if (!incoming.complete) fail(new Error("the server closed the connection before the answer's end"));
      });
      incoming.on("end", () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        const answer = new Headers();
        for (let i = 0; i + 1 < incoming.rawHeaders.length; i += 2) {
          answer.append(incoming.rawHeaders[i] as string, incoming.rawHeaders[i + 1] as string);
        }
        const status = incoming.statusCode ?? 0;
        resolve(
          new Response(NULL_BODY.has(status) ? null : Buffer.concat(chunks), {
            status,
            statusText: incoming.statusMessage ?? "",
            headers: answer,
          }),
        );
      });
    });
    outgoing.on("error", fail);
    signal?.addEventListener("abort", onAbort, { once: true });
    outgoing.end(body ?? undefined);
  });
}
