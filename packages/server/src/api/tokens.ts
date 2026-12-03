// The owner's token routes (docs/spec.md, "API tokens"; plan U23, R20): list the agent tokens, create one (the
// token and the command that saves it are in that answer only), and revoke one, which ends its leases and tickets
// and closes its WebSockets. Owner scope: an agent token reaches none of them. The work is src/auth/tokens.ts's.
// Documented in docs/features/api-technical.md.

import {
  TokenCreatedSchema,
  TokenCreateRequestSchema,
  TokenIdSchema,
  TokenListSchema,
  TokenRevokedSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { authOf } from "../auth/routes.ts";
import { serverAddresses } from "../auth/tokens.ts";
import { defineRoute, json } from "./route.ts";

const listTokens = defineRoute("listTokens", {
  responses: {
    200: json(TokenListSchema, "Every agent token, oldest first, with its last use and active leases."),
  },
});

const createToken = defineRoute("createToken", {
  request: { body: { required: true, content: { "application/json": { schema: TokenCreateRequestSchema } } } },
  responses: {
    201: json(TokenCreatedSchema, "The new token: key and configCommand are shown in this answer only."),
  },
});

const revokeToken = defineRoute("revokeToken", {
  request: { params: z.object({ id: TokenIdSchema }) },
  responses: {
    200: json(TokenRevokedSchema, "The token is gone; its leases ended and its tickets were cancelled."),
  },
});

export function registerTokenRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.openapi(listTokens, (c) => c.json({ tokens: authOf(services).tokens.list() }, 200));

  app.openapi(createToken, async (c) => {
    const { tokens, port } = authOf(services);
    const client = c.var.client;
    const servers = serverAddresses({
      port: port(),
      ...(client === undefined ? {} : { request: { host: c.req.header("host"), tls: client.tls } }),
    });
    const created = await tokens.create(c.req.valid("json"), servers);
    c.header("cache-control", "no-store");
    return c.json(created, 201);
  });

  app.openapi(revokeToken, (c) => c.json(authOf(services).tokens.revoke(c.req.valid("param").id), 200));
}
