// Routes are defined from their registry entry (plan KTD13), so method, path, operationId and summary in the app
// and in the OpenAPI document always match the registry. Documented in docs/features/api-technical.md.

import { BoardyardError, getOperation, type RouteId } from "@boardyard/shared";
import { createRoute, type RouteConfig } from "@hono/zod-openapi";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../app.ts";
import type { Principal } from "../auth/principal.ts";
import { ERROR_RESPONSE, JSON_BODY_HINT, JSON_BODY_REQUIRED } from "./errors.ts";

type RouteParts = Omit<RouteConfig, "method" | "path" | "operationId" | "summary">;

/** `/leases/:id/renew` as OpenAPI writes it: `/leases/{id}/renew`. */
export function openApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

/** `application/json`, or a `+json` type, with or without parameters, as Hono's validator reads JSON. */
const JSON_TYPE = /^application\/([a-z0-9.+-]+\+)?json\s*(;|$)/i;

/**
 * Refuses a request without a JSON content type before the validators run. Hono's validator skips the body of a
 * request without one (so a required body would reach the handler unchecked) and throws 415 for another type.
 */
const requireJsonBody = createMiddleware(async (c, next) => {
  if (!JSON_TYPE.test(c.req.header("content-type") ?? "")) {
    throw new BoardyardError("invalid_request", {
      message: JSON_BODY_REQUIRED,
      hint: JSON_BODY_HINT,
      details: { target: "json", issues: [] },
    });
  }
  await next();
});

/**
 * The route of registry entry `id` with the request and response schemas in `parts`. Every route also documents
 * the shared error body as its `default` response, and carries its scope as `x-boardyard-scope`. A route whose body
 * is `required` and JSON (a content type JSON_TYPE matches) gets `requireJsonBody` in front of its own middleware and
 * its validators; a required upload (`application/octet-stream`, `multipart/form-data`) does not.
 */
export function defineRoute<const P extends RouteParts>(id: RouteId, parts: P) {
  const operation = getOperation(id);
  const body = parts.request?.body;
  const jsonBody = body?.required === true && Object.keys(body.content ?? {}).some((type) => JSON_TYPE.test(type));
  const own = parts.middleware === undefined ? [] : [parts.middleware].flat();
  return createRoute({
    ...parts,
    method: operation.method.toLowerCase() as Lowercase<typeof operation.method>,
    path: openApiPath(operation.path),
    operationId: operation.id,
    summary: operation.summary,
    "x-boardyard-scope": operation.scope,
    responses: { ...parts.responses, default: ERROR_RESPONSE },
    ...(jsonBody ? { middleware: [requireJsonBody, ...own] } : {}),
  });
}

/** A JSON response for the OpenAPI document. */
export function json<S>(schema: S, description: string) {
  return { description, content: { "application/json": { schema } } } as const;
}

/**
 * The board a per-board lease operation names (plan KTD22): `requested` when given, which must be one of the
 * lease's boards (`board_not_in_lease`), else the lease's only board (`board_required` when it holds several).
 */
export function boardOf(lease: { items: readonly { boardId: string }[] }, requested: string | undefined): string {
  const boardId = requested ?? (lease.items.length === 1 ? lease.items[0]?.boardId : undefined);
  if (boardId === undefined) throw new BoardyardError("board_required");
  if (!lease.items.some((item) => item.boardId === boardId)) throw new BoardyardError("board_not_in_lease");
  return boardId;
}

/**
 * The principal of a request to an `agent` or `owner` route. The scope check already refused a request without
 * one, so a missing principal here is a route registered with the wrong scope.
 */
export function callerOf(c: Context<AppEnv>): Principal {
  const principal = c.var.principal;
  if (principal === null) throw new BoardyardError("unauthorized");
  return principal;
}
