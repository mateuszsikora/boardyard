// The principal seam (plan KTD13): every HTTP request and WebSocket upgrade resolves to a principal through one
// resolver, and lease ownership, the per-token limit and the scope check use that principal. On the TCP port the
// resolver is Better Auth's (better-auth.ts): the owner's session cookie or an agent's API key as a Bearer token; on
// the admin socket it is the owner. Documented in docs/features/auth-technical.md.

import type { OperationScope, Owner } from "@boardyard/shared";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../app.ts";
import { type ClientInfo, withSecureCookies } from "./request-guard.ts";

/** A scope a principal can hold; `public` routes need none. */
export type Scope = Exclude<OperationScope, "public">;

/** The credential a principal came with, which ends its WebSockets when it ends (ws-registry.ts). */
export type Credential = {
  readonly kind: "session" | "token";
  /** The session's or the API key's row ID. */
  readonly id: string;
};

export interface Principal {
  /**
   * How the caller reached the server. `session`: the owner's browser, by its session cookie. `token`: an agent,
   * by its API key. `admin-socket`: `boardyard admin` on the Unix socket.
   */
  readonly kind: "session" | "token" | "admin-socket";
  /** Who owns the leases and tickets this principal creates; the per-token limit counts `token` owners. */
  readonly owner: Owner;
  readonly scopes: ReadonlySet<Scope>;
  /** The session or API key; absent for the admin socket. */
  readonly credential?: Credential;
  /**
   * For a `token`: the token's use before this request, read before the request stamped it, so a sign-in through the
   * browser that replaces the token can show where the token was used last (src/auth/device-auth.ts).
   */
  readonly previousUse?: { readonly at: Date | null; readonly ip: string | null };
  /** `Set-Cookie` values of a session Better Auth extended while resolving it, added to the response. */
  readonly setCookies?: readonly string[];
}

/**
 * Maps a request to its principal, or null when it carries no valid credentials. `client` is what the request
 * guard learned about the request; it is absent on the admin socket and in tests that build the app alone.
 */
export type PrincipalResolver = (request: Request, client?: ClientInfo) => Principal | null | Promise<Principal | null>;

/** The owner: what the admin socket and the owner's session resolve to. */
export const OWNER: Owner = { kind: "owner", name: "owner" };

/** The scopes of the owner's session: owner routes, and agent routes too (the owner may lease a board). */
export const SESSION_SCOPES: ReadonlySet<Scope> = new Set<Scope>(["agent", "owner"]);

/** The scopes of an agent token: agent routes only (docs/spec.md, "API tokens"). */
export const TOKEN_SCOPES: ReadonlySet<Scope> = new Set<Scope>(["agent"]);

/** Every request on the admin socket: the owner, with owner scope only (agent routes need a token or a session). */
export const ADMIN_SOCKET_PRINCIPAL: Principal = Object.freeze<Principal>({
  kind: "admin-socket",
  owner: OWNER,
  scopes: new Set<Scope>(["owner"]),
});

export const adminSocketResolver: PrincipalResolver = () => ADMIN_SOCKET_PRINCIPAL;

/** Resolves no request: an app built only for its OpenAPI document. */
export const nobodyResolver: PrincipalResolver = () => null;

/**
 * Resolves the principal of every request and stores it as `c.var.principal` (null without credentials). Cookies
 * of a session Better Auth extended are added to the response, with `Secure` behind a TLS proxy like every other.
 */
export function principalMiddleware(resolve: PrincipalResolver) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const principal = await resolve(c.req.raw, c.var.client);
    c.set("principal", principal);
    await next();
    const cookies = principal?.setCookies ?? [];
    if (cookies.length > 0 && c.res.status !== 101) {
      for (const cookie of withSecureCookies(cookies, c.var.client?.tls === true)) {
        c.res.headers.append("set-cookie", cookie);
      }
    }
  });
}
