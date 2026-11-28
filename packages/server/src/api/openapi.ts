// The OpenAPI document (docs/spec.md, "Versioning"): generated from the route schemas, served at
// `GET /api/v1/openapi.json`, and written to packages/server/openapi.json by `boardyard openapi`, so a change to
// the API shows in the pull request. Documented in docs/features/api-technical.md.

import { API_VERSION } from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import { defineRoute, json } from "./route.ts";

/** The committed copy, relative to packages/server. */
export const OPENAPI_FILE = "openapi.json";

const getOpenApi = defineRoute("getOpenApi", {
  responses: {
    200: json(z.record(z.string(), z.unknown()).meta({ id: "OpenApiDocument" }), "This OpenAPI 3.1 document."),
  },
});

/**
 * The document of every route registered on `app` so far. `info.version` is the API version (`v1`), not the server
 * version, so the committed copy changes only when the API does.
 */
export function openApiDocument(app: OpenAPIHono<AppEnv>) {
  return app.getOpenAPI31Document({
    openapi: "3.1.0",
    info: {
      title: "boardyard",
      version: API_VERSION,
      description:
        "The boardyard farm API. Errors use the Error body; x-boardyard-scope says who may call an operation: " +
        "public (anyone), agent (an agent token or the owner's session), owner (the owner's session or the admin socket).",
    },
  });
}

/** Registers `GET /api/v1/openapi.json`; call it after every other route, so the document lists them all. */
export function registerOpenApiRoute(app: OpenAPIHono<AppEnv>): void {
  let document: ReturnType<typeof openApiDocument> | undefined;
  app.openapi(getOpenApi, (c) => {
    document ??= openApiDocument(app);
    return c.json(document as unknown as Record<string, unknown>, 200);
  });
}

/** The document as written to the repository: two-space JSON with a final newline. */
export function openApiText(app: OpenAPIHono<AppEnv>): string {
  return `${JSON.stringify(openApiDocument(app), null, 2)}\n`;
}
