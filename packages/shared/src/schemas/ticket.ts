// Tickets: places in the queue (docs/spec.md, "Rules"; plan R5, KTD11, KTD12).

import { z } from "zod";
import { ErrorDetailSchema } from "../errors.ts";
import {
  LeaseIdSchema,
  LeaseModeSchema,
  OwnerSchema,
  SecondsSchema,
  TicketIdSchema,
  TimestampSchema,
} from "./common.ts";
import { SelectorInResponseSchema } from "./selector.ts";

export const TicketStateSchema = z.enum([
  "waiting",
  "starving",
  "allocating",
  "granted",
  "expired",
  "cancelled",
  "unsatisfiable",
]);
export type TicketState = z.infer<typeof TicketStateSchema>;

export const TicketSchema = z
  .object({
    id: TicketIdSchema,
    state: TicketStateSchema,
    owner: OwnerSchema,
    items: z.array(SelectorInResponseSchema).min(1),
    mode: LeaseModeSchema.exclude(["hold"]),
    idleTimeout: SecondsSchema,
    until: TimestampSchema.nullable(),
    label: z.string().nullable(),
    createdAt: TimestampSchema,
    position: z.int().positive().nullable().describe("1 is next in line; null once the ticket left the queue."),
    heartbeatExpiresAt: TimestampSchema.nullable().describe(
      "The ticket expires without a heartbeat by then; null for owner tickets and tickets that left the queue.",
    ),
    leaseId: LeaseIdSchema.nullable().describe("The granted lease; claim it within idleTimeout."),
    ended: z
      .object({
        at: TimestampSchema,
        error: ErrorDetailSchema.nullable().describe("Why it ended without a lease, e.g. no_matching_board."),
      })
      .nullable()
      .describe("Set when the ticket expired, was cancelled, or became unsatisfiable."),
  })
  .meta({ id: "Ticket" });
export type Ticket = z.infer<typeof TicketSchema>;

/** Query of `GET /tickets`: whose waiting tickets to list. */
export const TicketListQuerySchema = z
  .strictObject({
    owner: z
      .enum(["me", "all"])
      .optional()
      .describe("me (the default): only the caller's own tickets. all: every owner's, for the farm owner only."),
  })
  .meta({ id: "TicketListQuery" });
export type TicketListQuery = z.infer<typeof TicketListQuerySchema>;

/** Response of `GET /tickets`. */
export const TicketListSchema = z
  .object({ tickets: z.array(TicketSchema).describe("Tickets waiting in the queue, first in line first.") })
  .meta({ id: "TicketList" });
export type TicketList = z.infer<typeof TicketListSchema>;
