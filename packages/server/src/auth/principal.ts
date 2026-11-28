// The principal seam (plan KTD13): every HTTP request and WebSocket upgrade resolves to a principal through one
// resolver, and lease ownership, the per-token limit and the scope check use that principal. In M1 the resolver
// is the open-mode stub (open-mode.ts); plan U22 swaps in Better Auth behind the same type.
// Documented in docs/features/auth-technical.md.

import type { OperationScope, Owner } from "@boardyard/shared";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../app.ts";

/** A scope a principal can hold; `public` routes need none. */
export type Scope = Exclude<OperationScope, "public">;

export interface Principal {
  /**
   * How the caller reached the server. `development`: the open-mode stub of M1. `admin-socket`: `boardyard admin`
   * on the Unix socket. Plan U22 adds `session` (the owner's browser) and `token` (an agent's API key).
   */
  readonly kind: "development" | "admin-socket";
  /** Who owns the leases and tickets this principal creates; the per-token limit counts `token` owners. */
  readonly owner: Owner;
  readonly scopes: ReadonlySet<Scope>;
}

/** Maps a request to its principal, or null when it carries no valid credentials. */
export type PrincipalResolver = (request: Request) => Principal | null | Promise<Principal | null>;

/** The owner: what the admin socket resolves to (plan KTD23), and from plan U22 an owner session. */
export const OWNER: Owner = { kind: "owner", name: "owner" };

/** Every request on the admin socket: the owner, with owner scope only (agent routes need a token or a session). */
export const ADMIN_SOCKET_PRINCIPAL: Principal = Object.freeze<Principal>({
  kind: "admin-socket",
  owner: OWNER,
  scopes: new Set<Scope>(["owner"]),
});

export const adminSocketResolver: PrincipalResolver = () => ADMIN_SOCKET_PRINCIPAL;

/** Resolves the principal of every request and stores it as `c.var.principal` (null without credentials). */
export function principalMiddleware(resolve: PrincipalResolver) {
  return createMiddleware<AppEnv>(async (c, next) => {
    c.set("principal", await resolve(c.req.raw));
    await next();
  });
}
