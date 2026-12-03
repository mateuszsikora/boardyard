// The web UI's HTTP client (plan U24; docs/features/web-ui-technical.md): same-origin `fetch` calls to the server's
// API with the owner's session cookie, answers parsed with the schemas of @boardyard/shared, and errors rebuilt as
// BoardyardError from the shared error format. The browser adds the `Origin` header the server's CSRF check needs to
// every mutation on its own.

import {
  type Account,
  API_BASE_PATH,
  AUTH_BASE_PATH,
  type BoardList,
  BoardListSchema,
  BoardyardError,
  ErrorBodySchema,
  type FirstRunRequest,
  FirstRunResponseSchema,
  type FirstRunStatus,
  FirstRunStatusSchema,
} from "@boardyard/shared";
import { z } from "zod";

/** What every call may pass: a signal that aborts it (TanStack Query passes one to cancel a query). */
export type CallOptions = { signal?: AbortSignal };

/**
 * The error of an answer the server sent outside the error format, or of a request that never reached it: a
 * BoardyardError with `internal_error` or `server_unreachable`, so the UI shows every failure the same way.
 */
function unexpected(status: number | null, text: string): BoardyardError {
  if (status === null) {
    return new BoardyardError("server_unreachable", {
      message: "The boardyard server did not answer.",
      hint: "Check that the server is running and this computer can reach it, then try again.",
    });
  }
  return new BoardyardError("internal_error", {
    message: `The server answered ${status} without an error description${text === "" ? "" : `: ${text.slice(0, 200)}`}.`,
    status,
  });
}

/**
 * Calls `method path` with an optional JSON body and returns the parsed answer. Throws a BoardyardError for a
 * non-2xx answer (from the shared error format, with the answer's status), for an answer `schema` rejects, and for
 * a request that fails before the server answers.
 */
export async function request<T>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  schema: z.ZodType<T>,
  options: CallOptions & { body?: unknown } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        accept: "application/json",
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw unexpected(null, "");
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    // Not JSON: an error answer is reported by its status below.
  }
  if (!response.ok) {
    const parsed = ErrorBodySchema.safeParse(body);
    throw parsed.success ? BoardyardError.fromBody(parsed.data, response.status) : unexpected(response.status, text);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new BoardyardError("internal_error", {
      message: `The answer to ${method} ${path} does not have the expected form: ${parsed.error.issues[0]?.message ?? "invalid"}.`,
      hint: "The web UI and the server may be of different versions; reload the page.",
      status: response.status,
    });
  }
  return parsed.data;
}

/** True for the error of a request that needs the owner to sign in (no session, or one that ended). */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof BoardyardError && error.code === "unauthorized";
}

/** The owner's session as `GET /api/v1/auth/get-session` returns it (Better Auth's answer without its token). */
export const SessionSchema = z.object({
  user: z.object({ id: z.string(), email: z.string(), name: z.string() }),
  session: z.object({ expiresAt: z.string() }),
});
export type Session = z.infer<typeof SessionSchema>;

/** The answer of sign-in: Better Auth's, of which the UI reads only the user. */
const SignInResultSchema = z.object({ user: z.object({ id: z.string(), email: z.string(), name: z.string() }) });

export const api = {
  /** The owner's session, or null when the browser is not signed in. */
  async session(options: CallOptions = {}): Promise<Session | null> {
    try {
      return await request("GET", `${AUTH_BASE_PATH}/get-session`, SessionSchema.nullable(), options);
    } catch (error) {
      if (isUnauthorized(error)) return null;
      throw error;
    }
  },

  firstRun(options: CallOptions = {}): Promise<FirstRunStatus> {
    return request("GET", `${API_BASE_PATH}/first-run`, FirstRunStatusSchema, options);
  },

  /** Creates the owner account; the answer's cookie signs the browser in. */
  async completeFirstRun(body: FirstRunRequest): Promise<Account> {
    return (await request("POST", `${API_BASE_PATH}/first-run`, FirstRunResponseSchema, { body })).user;
  },

  async signIn(body: { email: string; password: string }): Promise<Account> {
    return (await request("POST", `${AUTH_BASE_PATH}/sign-in/email`, SignInResultSchema, { body })).user;
  },

  async signOut(): Promise<void> {
    await request("POST", `${AUTH_BASE_PATH}/sign-out`, z.unknown(), { body: {} });
  },

  boards(options: CallOptions = {}): Promise<BoardList> {
    return request("GET", `${API_BASE_PATH}/boards`, BoardListSchema, options);
  },
};
