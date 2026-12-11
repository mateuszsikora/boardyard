// `GET /api/version` and `GET /healthz`, the two public routes (docs/spec.md, "Versioning"; plan R21). The version
// names the farm by its key (src/auth/farm-key.ts) and, given a challenge, proves it. Documented in
// docs/features/api-technical.md.

import {
  API_VERSION,
  HealthResponseSchema,
  supportedClientRange,
  VersionQuerySchema,
  VersionResponseSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import packageJson from "../../package.json" with { type: "json" };
import type { AppEnv } from "../app.ts";
import { type FarmKey, signableHost } from "../auth/farm-key.ts";
import { defineRoute, json } from "./route.ts";

/** This server's version: the `version` of packages/server/package.json, one version for the repository. */
export const SERVER_VERSION: string = packageJson.version;

const getVersion = defineRoute("getVersion", {
  request: { query: VersionQuerySchema },
  responses: { 200: json(VersionResponseSchema, "The server version and the client versions it supports.") },
});

const getHealth = defineRoute("getHealth", {
  responses: { 200: json(HealthResponseSchema, "The server is up and answering.") },
});

/**
 * `farm` adds the farm's identity, and the proof of a `challenge` with the request's `Host`, which the request guard
 * has checked is one of the farm's own names on the TCP port.
 */
export function registerVersionRoutes(app: OpenAPIHono<AppEnv>, version: string, farm?: FarmKey): void {
  const body = { server: version, apis: [API_VERSION], clients: supportedClientRange(version) };
  app.openapi(getVersion, (c) => {
    if (farm === undefined) return c.json(body, 200);
    const { challenge } = c.req.valid("query");
    const header = c.req.header("host");
    const host = challenge === undefined || header === undefined ? null : signableHost(header, c.var.client);
    const identity = challenge === undefined || host === null ? farm.identity() : farm.identity({ challenge, host });
    if (challenge !== undefined) c.header("cache-control", "no-store");
    return c.json({ ...body, farm: identity }, 200);
  });
  app.openapi(getHealth, (c) => c.json({ status: "ok" as const }, 200));
}
