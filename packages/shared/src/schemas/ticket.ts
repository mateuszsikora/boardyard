// Tickets: places in the queue (docs/spec.md, "Rules"; plan R5, KTD11, KTD12).

import { z } from "zod";
import { ErrorDetailSchema } from "../errors.ts";
import { BoardStatusSchema, UnavailableReasonCodeSchema } from "./board.ts";
import {
  BoardIdSchema,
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

/**
 * What keeps a board from a waiting ticket: a board's own `unavailableReason`, or `long_lease_limit`, which holds the
 * board back from this ticket only.
 */
export const WaitingReasonSchema = z
  .object({
    code: z.enum([...UnavailableReasonCodeSchema.options, "long_lease_limit"]),
    message: z.string().describe("For people, e.g. `The board is being cleaned after a lease.`"),
  })
  .meta({ id: "WaitingReason" });
export type WaitingReason = z.infer<typeof WaitingReasonSchema>;

/** A board a waiting ticket may get, and what keeps it from being granted now. */
export const WaitingForSchema = z
  .object({
    boardId: BoardIdSchema,
    status: BoardStatusSchema,
    unavailableReason: WaitingReasonSchema.nullable().describe(
      "Why this ticket cannot get the board now: the reason `GET /boards` gives, or `long_lease_limit` when the farm's limit on long leases holds a free board back. Null for a board the ticket can have, also one reserved for it, while it waits for its other boards.",
    ),
  })
  .meta({ id: "WaitingFor" });
export type WaitingFor = z.infer<typeof WaitingForSchema>;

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
    waitingFor: z
      .array(WaitingForSchema)
      .optional()
      .describe(
        "The boards that can serve an item of the ticket, by ID, with what each is busy with; empty once the ticket left the queue. An older server leaves it out.",
      ),
    unservedItems: z
      .array(z.int().nonnegative())
      .optional()
      .describe(
        "Indexes in `items` that no board is left for, e.g. because it was unplugged; the ticket ends with no_matching_board when that lasts 60 s. Empty otherwise. An older server leaves it out.",
      ),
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
