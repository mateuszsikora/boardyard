// The token routes (docs/spec.md, "API tokens"; plan U23, R20): the owner lists the agent tokens, creates one (the
// token and the command that saves it are in that answer only), and revokes one, which ends its leases and tickets
// and closes its WebSockets; those are owner scope, which an agent token never reaches. An agent token may revoke
// itself (`by logout`), refused while it holds leases or tickets unless forced. The work is src/auth/tokens.ts's.
// Documented in docs/features/api-technical.md.

import {
  BoardyardError,
  TokenCreatedSchema,
  TokenCreateRequestSchema,
  TokenIdSchema,
  TokenListSchema,
  TokenRevokedSchema,
  TokenRevokeOwnQuerySchema,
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

const revokeOwnToken = defineRoute("revokeOwnToken", {
  request: { query: TokenRevokeOwnQuerySchema },
  responses: {
    200: json(TokenRevokedSchema, "The token of the request is gone; with force=true its leases and tickets ended."),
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

  app.openapi(revokeOwnToken, (c) => {
    const principal = c.var.principal;
    if (principal?.kind !== "token" || principal.credential === undefined) {
      throw new BoardyardError("forbidden", {
        message: "Only an agent token can sign itself out; the owner revokes tokens in the web UI (Tokens).",
      });
    }
    const { force } = c.req.valid("query");
    return c.json(authOf(services).tokens.revokeOwn(principal.credential.id, force === true), 200);
  });
}
