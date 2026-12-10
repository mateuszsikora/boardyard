// The routes of a sign-in of `by` through the browser (docs/spec.md, "API tokens"): `by login` starts a request and
// polls it (public, and without `Origin`, since no browser sends them), and the owner looks it up by its code and
// approves or denies it (owner scope). The work is src/auth/device-auth.ts's. Documented in
// docs/features/api-technical.md.

import {
  DeviceAuthApproveRequestSchema,
  DeviceAuthCodeRequestSchema,
  DeviceAuthPollRequestSchema,
  DeviceAuthPollSchema,
  DeviceAuthRequestSchema,
  DeviceAuthStartedSchema,
  DeviceAuthStartRequestSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv, Services } from "../app.ts";
import { authOf } from "../auth/routes.ts";
import { defineRoute, json } from "./route.ts";

const body = <T>(schema: T) => ({ body: { required: true, content: { "application/json": { schema } } } });

const startDeviceAuth = defineRoute("startDeviceAuth", {
  request: body(DeviceAuthStartRequestSchema),
  responses: {
    201: json(DeviceAuthStartedSchema, "The request: the code for the owner and the secret to poll it with."),
  },
});

const pollDeviceAuth = defineRoute("pollDeviceAuth", {
  request: body(DeviceAuthPollRequestSchema),
  responses: { 200: json(DeviceAuthPollSchema, "Where the request stands; once approved, the token.") },
});

const lookupDeviceAuth = defineRoute("lookupDeviceAuth", {
  request: body(DeviceAuthCodeRequestSchema),
  responses: { 200: json(DeviceAuthRequestSchema, "The request of the code, for the owner to decide on.") },
});

const approveDeviceAuth = defineRoute("approveDeviceAuth", {
  request: body(DeviceAuthApproveRequestSchema),
  responses: { 200: json(DeviceAuthRequestSchema, "The request, approved; its next poll creates the token.") },
});

const denyDeviceAuth = defineRoute("denyDeviceAuth", {
  request: body(DeviceAuthCodeRequestSchema),
  responses: { 200: json(DeviceAuthRequestSchema, "The request, denied.") },
});

export function registerDeviceAuthRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.openapi(startDeviceAuth, (c) => {
    const { deviceAuth } = authOf(services);
    const principal = c.var.principal;
    // A valid agent token sent with the request names the token this sign-in replaces; any other credential, or an
    // invalid token, starts a sign-in of a new token.
    const replaces =
      principal?.kind === "token" && principal.credential !== undefined
        ? {
            id: principal.credential.id,
            name: principal.owner.name,
            // Its use before this request, which stamped it.
            lastUsedAt: principal.previousUse?.at ?? null,
            lastIp: principal.previousUse?.ip ?? null,
          }
        : null;
    const started = deviceAuth.start({
      client: c.req.valid("json").client,
      ip: c.var.client?.ip ?? null,
      forwardedIgnored: c.var.client?.forwardedIgnored === true,
      replaces,
    });
    c.header("cache-control", "no-store");
    return c.json(started, 201);
  });

  app.openapi(pollDeviceAuth, async (c) => {
    const answer = await authOf(services).deviceAuth.poll(c.req.valid("json").deviceCode);
    c.header("cache-control", "no-store");
    return c.json(answer, 200);
  });

  app.openapi(lookupDeviceAuth, async (c) =>
    c.json(await authOf(services).deviceAuth.lookup(c.req.valid("json").userCode, c.var.client?.ip ?? null), 200),
  );

  app.openapi(approveDeviceAuth, (c) => {
    const { userCode, name, expiresAt } = c.req.valid("json");
    const approved = authOf(services).deviceAuth.approve(userCode, {
      name,
      // Absent keeps the replaced token's expiry; null is none.
      expiresAt: expiresAt === undefined || expiresAt === null ? expiresAt : new Date(expiresAt),
    });
    return c.json(approved, 200);
  });

  app.openapi(denyDeviceAuth, (c) => c.json(authOf(services).deviceAuth.deny(c.req.valid("json").userCode), 200));
}
