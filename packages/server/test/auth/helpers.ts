// Helpers of the authentication tests: a server with Better Auth (no injected principal), raw HTTP requests whose
// Host and Origin the test controls, the owner's first run and an agent token.

import { request } from "node:http";
import { type ErrorBody, ErrorBodySchema } from "@boardyard/shared";
import { expect } from "vitest";
import WebSocket from "ws";
import type { RunningServer } from "../../src/main.ts";
import { startTestServer } from "../helpers.ts";

export const OWNER_EMAIL = "owner@example.com";
export const OWNER_PASSWORD = "correct horse battery";

/** A server with real accounts and no delay after a failed sign-in. */
export function authServer(options: Parameters<typeof startTestServer>[0] = {}) {
  return startTestServer({ realAuth: true, loginLimit: { failureDelayMs: 0 }, ...options });
}

export type Answer = { status: number; headers: Record<string, string | string[] | undefined>; body: unknown };

export type CallOptions = {
  method?: string;
  body?: unknown;
  /** The session cookie (`name=value`). */
  cookie?: string;
  /** An agent token, sent as Bearer. */
  token?: string;
  /** `Origin`; `same` is the server's own origin. Absent by default. */
  origin?: string;
  /** `Host`; the server's `127.0.0.1:<port>` by default. */
  host?: string;
  headers?: Record<string, string>;
};

/** The server's own origin, `http://127.0.0.1:<port>`. */
export const originOf = (server: RunningServer) => `http://127.0.0.1:${server.port}`;

/** One HTTP request to `server` through node:http, so the test sets Host and Origin as it likes. */
export function call(server: RunningServer, path: string, options: CallOptions = {}): Promise<Answer> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers: Record<string, string> = {
    host: options.host ?? `127.0.0.1:${server.port}`,
    ...(payload === undefined
      ? {}
      : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }),
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
    ...(options.origin === undefined ? {} : { origin: options.origin === "same" ? originOf(server) : options.origin }),
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: server.port, path, method: options.method ?? "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // Kept as text.
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/** The shared error body of an answer. */
export function errorOf(answer: Answer): ErrorBody["error"] {
  return ErrorBodySchema.parse(answer.body).error;
}

/** The `Set-Cookie` values of an answer. */
export function setCookies(answer: Answer): string[] {
  const value = answer.headers["set-cookie"];
  return value === undefined ? [] : [value].flat();
}

/** The session cookie (`boardyard.session_token=…`) an answer sets. */
export function sessionCookie(answer: Answer): string {
  const cookie = setCookies(answer).find((each) => each.startsWith("boardyard.session_token="));
  expect(cookie, JSON.stringify(answer.headers)).toBeDefined();
  return (cookie as string).split(";")[0] as string;
}

/** Creates the owner account through first run and returns the session cookie it signs in with. */
export async function firstRun(server: RunningServer): Promise<string> {
  const answer = await call(server, "/api/v1/first-run", {
    method: "POST",
    origin: "same",
    body: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
  });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return sessionCookie(answer);
}

/** Creates the agent token `name` with the owner's session (`POST /api/v1/tokens`) and returns the key. */
export async function createToken(server: RunningServer, cookie: string, name = "laptop-claude"): Promise<string> {
  const answer = await call(server, "/api/v1/tokens", {
    method: "POST",
    origin: "same",
    cookie,
    body: { name },
  });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return (answer.body as { key: string }).key;
}

/** Opens `WS /api/v1/events` with `headers`; resolves once open, or rejects with the refusal's status. */
export function openEvents(server: RunningServer, headers: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/v1/events`, { headers });
    socket.once("open", () => resolve(socket));
    socket.once("unexpected-response", (_request, response) => {
      reject(new Error(`refused with ${response.statusCode}`));
    });
    socket.once("error", reject);
  });
}

/** Resolves with the close code and reason of `socket`. */
export function closed(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}
