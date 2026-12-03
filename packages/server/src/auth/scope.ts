// Operation scopes (plan KTD13): every request is checked against the scope its route has in the operation
// registry of @boardyard/shared, and the server refuses to start with a route the registry does not list.
// Documented in docs/features/auth-technical.md.

import { BoardyardError, type FindOperation, type OperationSpec } from "@boardyard/shared";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../app.ts";

/** `not_found` for a method and path no route serves. */
export function noRoute(method: string, path: string): BoardyardError {
  return new BoardyardError("not_found", {
    message: `No route ${method} ${path}.`,
    hint: "GET /api/v1/openapi.json lists every route of this server.",
  });
}

/** True for the paths the registry must cover: the API and the health check. Anything else is the web UI's. */
export function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/") || path === "/healthz";
}

/**
 * Checks each request against the registry, after the principal is resolved. Fails closed: an API path with no
 * registry entry is `not_found`, whatever handler might exist for it. A `public` route needs no principal; any
 * other needs one (`unauthorized`) holding the route's scope (`forbidden`). A request with `Upgrade: websocket`
 * is looked up among the WebSocket routes. The operation is stored as `c.var.operation`.
 */
export function scopeMiddleware(findOperation: FindOperation) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const transport = c.req.header("upgrade")?.toLowerCase() === "websocket" ? "ws" : "http";
    const operation = findOperation(c.req.method, c.req.path, transport);
    if (operation === undefined) {
      if (isApiPath(c.req.path)) {
        throw noRoute(c.req.method, c.req.path);
      }
      await next();
      return;
    }
    c.set("operation", operation);
    if (operation.scope !== "public") {
      const principal = c.var.principal;
      if (principal === null) {
        throw c.req.header("authorization") === undefined
          ? new BoardyardError("unauthorized")
          : new BoardyardError("unauthorized", {
              message: "The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.",
              hint: "Send Authorization: Bearer <token> with a token the farm owner created for you.",
            });
      }
      if (!principal.scopes.has(operation.scope)) {
        throw operation.scope === "owner"
          ? new BoardyardError("forbidden")
          : new BoardyardError("forbidden", {
              message: "This operation needs agent access; the admin socket serves owner operations only.",
              hint: "Call it over HTTP with an agent token or an owner session.",
            });
      }
    }
    await next();
  });
}

/** A route as Hono lists it in `app.routes`. */
export type RegisteredRoute = { readonly method: string; readonly path: string };

/** Thrown at startup for routes registered in the app but missing from the operation registry. */
export class UnregisteredRouteError extends Error {
  override readonly name = "UnregisteredRouteError";
  readonly routes: readonly string[];

  constructor(routes: readonly string[]) {
    super(
      `Routes missing from the operation registry (OPERATIONS in packages/shared/src/operations.ts): ${routes.join(", ")}. ` +
        "Register each route there with its scope first (plan KTD13).",
    );
    this.routes = routes;
  }
}

/**
 * The startup check: every route the app registered (middleware, method `ALL`, aside) must be in `operations` with
 * the same method and path, so no route ships without a scope. Throws UnregisteredRouteError naming them.
 */
export function checkRoutesRegistered(routes: readonly RegisteredRoute[], operations: readonly OperationSpec[]): void {
  const known = new Set(operations.map((operation) => `${operation.method} ${operation.path}`));
  const missing = [
    ...new Set(
      routes
        .filter((route) => route.method !== "ALL")
        .map((route) => `${route.method} ${route.path}`)
        .filter((route) => !known.has(route)),
    ),
  ];
  if (missing.length > 0) throw new UnregisteredRouteError(missing);
}
