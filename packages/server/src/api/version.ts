// `GET /api/version` and `GET /healthz`, the two public routes (docs/spec.md, "Versioning"; plan R21).
// Documented in docs/features/api-technical.md.

import { API_VERSION, HealthResponseSchema, supportedClientRange, VersionResponseSchema } from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import packageJson from "../../package.json" with { type: "json" };
import type { AppEnv } from "../app.ts";
import { defineRoute, json } from "./route.ts";

/** This server's version: the `version` of packages/server/package.json, one version for the repository. */
export const SERVER_VERSION: string = packageJson.version;

const getVersion = defineRoute("getVersion", {
  responses: { 200: json(VersionResponseSchema, "The server version and the client versions it supports.") },
});

const getHealth = defineRoute("getHealth", {
  responses: { 200: json(HealthResponseSchema, "The server is up and answering.") },
});

export function registerVersionRoutes(app: OpenAPIHono<AppEnv>, version: string): void {
  const body = { server: version, apis: [API_VERSION], clients: supportedClientRange(version) };
  app.openapi(getVersion, (c) => c.json(body, 200));
  app.openapi(getHealth, (c) => c.json({ status: "ok" as const }, 200));
}
