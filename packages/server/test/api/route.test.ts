import { ErrorBodySchema } from "@boardyard/shared";
import { OpenAPIHono } from "@hono/zod-openapi";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { errorHandler, validationHook } from "../../src/api/errors.ts";
import { defineRoute, json } from "../../src/api/route.ts";
import type { AppEnv } from "../../src/app.ts";
import { MemoryLogger } from "../helpers.ts";

function appWith(route: ReturnType<typeof defineRoute>) {
  const app = new OpenAPIHono<AppEnv>({ defaultHook: validationHook });
  app.onError(errorHandler(new MemoryLogger()));
  app.openapi(route, (c) => c.json({ ok: true }, 200));
  return app;
}

const ok = { 200: json(z.object({ ok: z.boolean() }), "ok") };

describe("defineRoute", () => {
  it("leaves a required upload alone: only JSON bodies need a JSON content type", async () => {
    const upload = defineRoute("flashBoard", {
      request: {
        params: z.object({ id: z.string() }),
        body: { required: true, content: { "application/octet-stream": { schema: z.any() } } },
      },
      responses: ok,
    });
    const res = await appWith(upload).request("/api/v1/leases/l_1/flash", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([0xe9, 0x00]),
    });
    expect(res.status).toBe(200);
  });

  it("puts the JSON check in front of the route's own middleware, keeping it", async () => {
    const seen: string[] = [];
    const own = createMiddleware(async (_c, next) => {
      seen.push("own");
      await next();
    });
    const route = defineRoute("updateSettings", {
      middleware: [own],
      request: { body: { required: true, content: { "application/json": { schema: z.object({}) } } } },
      responses: ok,
    });
    const app = appWith(route);
    const refused = await app.request("/api/v1/settings", { method: "PATCH", body: "{}" });
    expect(refused.status).toBe(400);
    expect(ErrorBodySchema.parse(await refused.json()).error.hint).toBe(
      "Send the body as JSON, with content-type: application/json.",
    );
    expect(seen).toEqual([]);
    const accepted = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(accepted.status).toBe(200);
    expect(seen).toEqual(["own"]);
  });

  it("answers a malformed form body with target form and a form hint, not a JSON one", async () => {
    const form = defineRoute("flashBoard", {
      request: {
        params: z.object({ id: z.string() }),
        body: { required: true, content: { "multipart/form-data": { schema: z.object({ image: z.any() }) } } },
      },
      responses: ok,
    });
    const res = await appWith(form).request("/api/v1/leases/l_1/flash", {
      method: "POST",
      headers: { "content-type": "multipart/form-data" },
      body: "not a form",
    });
    expect(res.status).toBe(400);
    const error = ErrorBodySchema.parse(await res.json()).error;
    expect(error.message).toMatch(/^Malformed FormData request\./);
    expect(error).toMatchObject({
      code: "invalid_request",
      hint: "Send the body as multipart/form-data or application/x-www-form-urlencoded.",
      details: { target: "form", issues: [] },
    });
  });
});

describe("errorHandler", () => {
  it("keeps the table's hint and adds no details for any other 400 of Hono", async () => {
    const app = new OpenAPIHono<AppEnv>();
    app.onError(errorHandler(new MemoryLogger()));
    app.get("/x", () => {
      throw new HTTPException(400, { message: "Bad query" });
    });
    const error = ErrorBodySchema.parse(await (await app.request("/x")).json()).error;
    expect(error).toEqual({
      code: "invalid_request",
      message: "Bad query",
      retryable: false,
      hint: "Fix the fields named in details and send the request again.",
    });
  });
});
