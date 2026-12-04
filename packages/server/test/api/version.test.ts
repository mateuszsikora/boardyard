import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ErrorBodySchema,
  getOperation,
  HealthResponseSchema,
  isServerCompatible,
  OPERATIONS,
  type RouteId,
  VersionResponseSchema,
} from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { OPENAPI_FILE, openApiText } from "../../src/api/openapi.ts";
import { openApiPath } from "../../src/api/route.ts";
import { SERVER_VERSION } from "../../src/api/version.ts";
import { createApp } from "../../src/app.ts";
import { MemoryLogger, testResolver } from "../helpers.ts";

const app = (version?: string) =>
  createApp({ resolve: testResolver, services: null, logger: new MemoryLogger(), ...(version ? { version } : {}) });

describe("GET /api/version", () => {
  it("returns the server version and the supported client range", async () => {
    const res = await app().request("/api/version");
    expect(res.status).toBe(200);
    const body = VersionResponseSchema.parse(await res.json());
    // The range ends before the server's next minor, so the expected value follows the version being released.
    const [major, minor] = SERVER_VERSION.split(".").map(Number);
    const below = `${major}.${Number(minor) + 1}.0-0`;
    expect(body).toEqual({ server: SERVER_VERSION, apis: ["v1"], clients: { min: "0.0.0", below } });
    expect(isServerCompatible(body, SERVER_VERSION)).toBe(true);
  });

  it("derives the client range from the server version", async () => {
    const body = VersionResponseSchema.parse(await (await app("0.3.2").request("/api/version")).json());
    expect(body.clients).toEqual({ min: "0.0.0", below: "0.4.0-0" });
    expect(isServerCompatible(body, "0.4.0")).toBe(false);
  });

  it("needs no credentials, like /healthz", async () => {
    const anonymous = createApp({ resolve: () => null, services: null, logger: new MemoryLogger() });
    expect((await anonymous.request("/api/version")).status).toBe(200);
    const health = await anonymous.request("/healthz");
    expect(HealthResponseSchema.parse(await health.json())).toEqual({ status: "ok" });
    expect((await anonymous.request("/healthz", { method: "HEAD" })).status).toBe(200);
  });
});

describe("responses", () => {
  it("carry the security headers, errors included", async () => {
    for (const path of ["/healthz", "/api/v1/nope", "/elsewhere"]) {
      const res = await app().request(path);
      expect(res.headers.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
      expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(res.headers.get("x-frame-options"), path).toBe("DENY");
      expect(res.headers.get("strict-transport-security"), path).toBeNull();
    }
  });

  it("answer an unknown route in the error format", async () => {
    for (const [method, path] of [
      ["GET", "/api/v1/nope"],
      ["POST", "/api/version"],
      ["GET", "/api/v1/boards/"],
      ["GET", "/elsewhere"],
    ] as const) {
      const res = await app().request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      const body = ErrorBodySchema.parse(await res.json());
      expect(body.error).toMatchObject({ code: "not_found", message: `No route ${method} ${path}.`, retryable: false });
    }
  });

  it("answer invalid bodies with invalid_request naming the field", async () => {
    const json = (body: string) =>
      app().request("/api/v1/settings", { method: "PATCH", headers: { "content-type": "application/json" }, body });
    const bad = ErrorBodySchema.parse(await (await json('{"ticketTtl": 0, "extra": 1}')).json());
    expect(bad.error.code).toBe("invalid_request");
    expect(bad.error.details?.target).toBe("json");
    expect(JSON.stringify(bad.error.details?.issues)).toContain("ticketTtl");
    const malformed = await json("{not json");
    expect(malformed.status).toBe(400);
    expect(ErrorBodySchema.parse(await malformed.json()).error).toMatchObject({
      code: "invalid_request",
      hint: "Send the body as JSON, with content-type: application/json.",
    });
  });

  it("refuse a required body that is missing or not sent as JSON, as invalid_request", async () => {
    const logger = new MemoryLogger();
    const settings = createApp({ resolve: testResolver, services: null, logger });
    const cases: RequestInit[] = [
      { method: "PATCH" },
      { method: "PATCH", body: '{"ticketTtl":5}' },
      { method: "PATCH", headers: { "content-type": "text/plain" }, body: '{"ticketTtl":5}' },
    ];
    for (const init of cases) {
      const res = await settings.request("/api/v1/settings", init);
      expect(res.status, JSON.stringify(init)).toBe(400);
      expect(ErrorBodySchema.parse(await res.json()).error).toMatchObject({
        code: "invalid_request",
        message: "The request needs a JSON body, sent with content-type: application/json.",
        hint: "Send the body as JSON, with content-type: application/json.",
        retryable: false,
        details: { target: "json", issues: [] },
      });
    }
    expect(logger.lines).toEqual([]);
  });

  it("answer an unexpected failure with internal_error and log it", async () => {
    const logger = new MemoryLogger();
    // An app without services fails inside the handler, as a bug would.
    const res = await createApp({ resolve: testResolver, services: null, logger }).request("/api/v1/boards");
    expect(res.status).toBe(500);
    const body = ErrorBodySchema.parse(await res.json());
    expect(body.error).toMatchObject({ code: "internal_error", message: "The server failed unexpectedly." });
    expect(logger.lines.map((line) => line.message)).toEqual(["GET /api/v1/boards failed"]);
  });
});

/** WebSocket routes, which OpenAPI cannot describe: none of them is in the document. */
const WEBSOCKET_ROUTES = ["openTunnel", "subscribeEvents", "previewBoard"];

/** Better Auth's routes, which Better Auth's handler serves and documents: none of them is in the document. */
const BETTER_AUTH_ROUTES = ["signIn", "signOut", "getSession"];

describe("the OpenAPI document", () => {
  it("is served at /api/v1/openapi.json with every HTTP route of the registry but WebSocket and Better Auth routes", async () => {
    const res = await app().request("/api/v1/openapi.json");
    expect(res.status).toBe(200);
    const document = (await res.json()) as { paths: Record<string, Record<string, { operationId: string }>> };
    const ids = Object.values(document.paths).flatMap((methods) => Object.values(methods).map((op) => op.operationId));
    const http = OPERATIONS.filter((op) => op.transport === "http" && !BETTER_AUTH_ROUTES.includes(op.id)).map(
      (op) => op.id,
    );
    expect(ids.sort()).toEqual(http.sort());
    expect(OPERATIONS.filter((op) => op.transport === "ws").map((op) => op.id)).toEqual(WEBSOCKET_ROUTES);
    for (const id of WEBSOCKET_ROUTES) expect(ids).not.toContain(id);
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const spec = getOperation(op.operationId as RouteId);
        expect(`${method.toUpperCase()} ${path}`).toBe(`${spec.method} ${openApiPath(spec.path)}`);
        expect((op as unknown as Record<string, unknown>)["x-boardyard-scope"]).toBe(spec.scope);
      }
    }
  });

  it("is committed as packages/server/openapi.json and up to date (pnpm --filter @boardyard/server openapi)", () => {
    const committed = readFileSync(join(import.meta.dirname, "../..", OPENAPI_FILE), "utf8");
    expect(committed).toBe(openApiText(app()));
  });
});
