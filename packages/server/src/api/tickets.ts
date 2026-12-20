// The agent's ticket routes (docs/spec.md, "API"; plan U11, plan R5, plan KTD11): list its waiting tickets, read a
// ticket, heartbeat it, leave the queue. Each answers the whole `Ticket`, whose `position` and `heartbeatExpiresAt`
// say where it stands and `leaseId` what it was granted. And the owner's queue (plan U25): every waiting ticket
// (`owner=all`), and removing any of them. Documented in docs/features/api-technical.md.

import {
  BoardyardError,
  TicketIdSchema,
  TicketListQuerySchema,
  TicketListSchema,
  TicketSchema,
} from "@boardyard/shared";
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

const listTickets = defineRoute("listTickets", {
  request: { query: TicketListQuerySchema },
  responses: {
    200: json(
      TicketListSchema,
      "The caller's tickets waiting in the queue, or every owner's with owner=all, first in line first. Not a heartbeat.",
    ),
  },
});

const removeTicket = defineRoute("removeTicket", {
  request: { params: ticketParams },
  responses: {
    200: json(TicketSchema, "The ticket, cancelled by owner; a granted ticket unchanged, with its leaseId."),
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

  app.openapi(listTickets, (c) => {
    const { owner } = c.req.valid("query");
    const caller = callerOf(c);
    // Every owner's queue is the farm owner's view (the Queue page, plan U25); an agent sees its own tickets only.
    if (owner === "all" && !caller.scopes.has("owner")) {
      throw new BoardyardError("forbidden", {
        message: "Only the farm owner can list every owner's tickets (owner=all).",
        hint: "Leave owner out, or send owner=me, to list this token's own tickets.",
      });
    }
    return c.json({ tickets: services().engine.listQueuedTickets(owner === "all" ? undefined : caller.owner) }, 200);
  });

  app.openapi(removeTicket, (c) => c.json(services().engine.removeTicket(c.req.valid("param").id, "owner"), 200));
}
