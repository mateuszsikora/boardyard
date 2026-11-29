// The agent's ticket routes (docs/spec.md, "API"; plan U11, plan R5, plan KTD11): read a ticket, heartbeat it,
// leave the queue. Each answers the whole `Ticket`, whose `position` and `heartbeatExpiresAt` say where it stands
// and `leaseId` what it was granted. Documented in docs/features/api-technical.md.

import { TicketIdSchema, TicketSchema } from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { callerOf, defineRoute, json } from "./route.ts";

const ticketParams = z.object({ id: TicketIdSchema });

const getTicket = defineRoute("getTicket", {
  request: { params: ticketParams },
  responses: {
    200: json(TicketSchema, "The ticket in any state; a granted one carries its leaseId. Not a heartbeat."),
  },
});

const heartbeatTicket = defineRoute("heartbeatTicket", {
  request: { params: ticketParams },
  responses: {
    200: json(TicketSchema, "The ticket with its new heartbeatExpiresAt, or, once granted, with its leaseId."),
  },
});

const cancelTicket = defineRoute("cancelTicket", {
  request: { params: ticketParams },
  responses: {
    200: json(TicketSchema, "The ticket, cancelled; a granted ticket unchanged, with the leaseId to release."),
  },
});

export function registerTicketRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.openapi(getTicket, (c) => c.json(services().engine.getTicket(callerOf(c).owner, c.req.valid("param").id), 200));

  app.openapi(heartbeatTicket, (c) =>
    c.json(services().engine.heartbeatTicket(callerOf(c).owner, c.req.valid("param").id), 200),
  );

  app.openapi(cancelTicket, (c) =>
    c.json(services().engine.cancelTicket(callerOf(c).owner, c.req.valid("param").id), 200),
  );
}
