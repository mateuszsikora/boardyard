// The Better Auth routes the server serves (plan U22, KTD13): sign-in, sign-out and the session, each a registry
// entry with its scope, handed to Better Auth's handler with the guard's headers. Their errors leave in the shared
// error format, sign-in counts against the per-address limit, sign-out closes the session's WebSockets, and session
// tokens never reach JavaScript. Every other Better Auth route (sign-up and the API key routes among them) is not
// served; src/api/tokens.ts manages tokens. Also `POST /api/v1/admin/reset-password`, for `boardyard admin` alone.
// Documented in docs/features/auth-technical.md.

import {
  BoardyardError,
  type ErrorCode,
  getOperation,
  ResetPasswordRequestSchema,
  ResetPasswordResultSchema,
  type RouteId,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { defineRoute, json } from "../api/route.ts";
import type { AppEnv, Services } from "../app.ts";
import type { Clock } from "../clock.ts";
import type { Auth } from "./better-auth.ts";
import { resetOwnerPassword } from "./better-auth.ts";
import type { DeviceAuthService } from "./device-auth.ts";
import type { LoginAttempt, LoginLimiter } from "./rate-limit.ts";
import { withSecureCookies } from "./request-guard.ts";
import type { TokenService } from "./tokens.ts";
import type { WsRegistry } from "./ws-registry.ts";

/** What the auth routes need besides the database. */
export type AuthServices = {
  auth: Auth;
  limiter: LoginLimiter;
  /** The open WebSockets by credential. */
  sockets: WsRegistry;
  /** The server's clock, for the times the auth routes write. */
  clock: Clock;
  /** The owner's agent tokens (plan U23). */
  tokens: TokenService;
  /** The sign-ins of `by` through the browser waiting for the owner. */
  deviceAuth: DeviceAuthService;
  /** The port the server listens on, for the addresses a new token's command names; known once it listens. */
  port: () => number;
};

/** Better Auth's error statuses as shared error codes. */
const STATUS_CODES: Partial<Record<number, ErrorCode>> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  422: "invalid_request",
  429: "rate_limited",
};

/** The hints of Better Auth's answers that the shared table's hints do not fit. */
const HINTS: Partial<Record<RouteId, Partial<Record<ErrorCode, string>>>> = {
  signIn: {
    unauthorized: "Check the email and password; boardyard admin reset-password sets a new password on the server.",
  },
};

/** A shared error from Better Auth's status and `{code, message}` body. */
function fromAuthAnswer(status: number, body: unknown, route?: RouteId): BoardyardError {
  const code = STATUS_CODES[status] ?? "internal_error";
  const message = (body as { message?: unknown } | null)?.message;
  const hint = route === undefined ? undefined : HINTS[route]?.[code];
  return new BoardyardError(code, {
    ...(typeof message === "string" && message !== "" && code !== "internal_error" ? { message } : {}),
    ...(hint === undefined ? {} : { hint }),
  });
}

/** A BoardyardError for an error thrown by a Better Auth call (`APIError`), or the error itself when it is one. */
export function authError(error: unknown): BoardyardError {
  if (error instanceof BoardyardError) return error;
  const api = error as { statusCode?: unknown; body?: unknown } | null;
  if (typeof api?.statusCode === "number") return fromAuthAnswer(api.statusCode, api.body);
  throw error;
}

/** Removes session tokens from a Better Auth answer: the cookie carries the session, JavaScript never needs it. */
function withoutTokens(body: unknown): unknown {
  if (body === null || typeof body !== "object") return body;
  const { token: _token, ...rest } = body as Record<string, unknown>;
  const session = rest.session;
  if (session !== null && typeof session === "object") {
    const { token: _sessionToken, ...kept } = session as Record<string, unknown>;
    rest.session = kept;
  }
  return rest;
}

/**
 * Passes the request to Better Auth with the guard's headers (the socket's client address, no forged proxy
 * headers) and turns its answer into this server's: errors in the shared format, session tokens removed from the
 * body, `Secure` cookies behind TLS.
 */
async function forward(c: Context<AppEnv>, auth: Auth, route: RouteId): Promise<Response> {
  const raw = c.req.raw;
  const hasBody = raw.method !== "GET" && raw.method !== "HEAD";
  const request = new Request(raw.url, {
    method: raw.method,
    headers: c.var.client?.headers ?? raw.headers,
    ...(hasBody ? { body: await c.req.arrayBuffer() } : {}),
  });
  const answer = await auth.handler(request);
  const text = await answer.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    // Not JSON: an error answer is still mapped by its status below.
  }
  if (answer.status >= 400) throw fromAuthAnswer(answer.status, body, route);
  const headers = new Headers();
  for (const cookie of withSecureCookies(answer.headers.getSetCookie(), c.var.client?.tls === true)) {
    headers.append("set-cookie", cookie);
  }
  headers.set("content-type", "application/json");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(withoutTokens(body)), { status: answer.status, headers });
}

/** The AuthServices of the app, or `internal_error` for an app built without accounts. */
export function authOf(services: () => Services): AuthServices {
  const auth = services().auth;
  if (auth === undefined) throw new BoardyardError("internal_error", { message: "Accounts are not set up." });
  return auth;
}

const resetPassword = defineRoute("resetPassword", {
  request: { body: { required: true, content: { "application/json": { schema: ResetPasswordRequestSchema } } } },
  responses: { 200: json(ResetPasswordResultSchema, "The password was set and every session signed out.") },
});

export function registerAuthRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.post(getOperation("signIn").path, async (c) => {
    const { auth, limiter } = authOf(services);
    let attempt: LoginAttempt;
    try {
      attempt = limiter.begin(c.var.client?.ip ?? null);
    } catch (error) {
      const retryAfter = error instanceof BoardyardError ? error.details?.retryAfter : undefined;
      if (typeof retryAfter === "number") c.header("Retry-After", String(retryAfter));
      throw error;
    }
    let answer: Response;
    try {
      answer = await forward(c, auth, "signIn");
    } catch (error) {
      await attempt.failed();
      throw error;
    }
    attempt.succeeded();
    return answer;
  });

  app.post(getOperation("signOut").path, async (c) => {
    const { auth, sockets } = authOf(services);
    const answer = await forward(c, auth, "signOut");
    const credential = c.var.principal?.credential;
    if (credential?.kind === "session") sockets.close(credential);
    return answer;
  });

  app.get(getOperation("getSession").path, async (c) => forward(c, authOf(services).auth, "getSession"));

  app.openapi(resetPassword, async (c) => {
    if (c.var.principal?.kind !== "admin-socket") {
      throw new BoardyardError("forbidden", {
        message: "Only boardyard admin on the server's machine can reset the password.",
        hint: "Run boardyard admin reset-password where the server runs (docker exec -it boardyard …).",
      });
    }
    const { password } = c.req.valid("json");
    const { repo } = services();
    const { sockets, clock, deviceAuth } = authOf(services);
    const result = await resetOwnerPassword(repo.db, password, clock.now());
    sockets.closeKind("session");
    // An approval given before the reset, by whoever held the old password, creates no token.
    deviceAuth.clear();
    return c.json(result, 200);
  });
}
