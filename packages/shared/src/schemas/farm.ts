// The farm as a whole: the liveness check, the owner's status view, and the owner's lease settings (plan U4,
// plan KTD23). Documented in docs/features/api-technical.md.

import { z } from "zod";
import {
  BoardIdSchema,
  LeaseIdSchema,
  LeaseModeSchema,
  OwnerSchema,
  SecondsSchema,
  TicketIdSchema,
  TimestampSchema,
} from "./common.ts";
import { LeaseEndSchema, LeaseStateSchema } from "./lease.ts";
import { SemverSchema } from "./version.ts";

/** Response of `GET /healthz`. */
export const HealthResponseSchema = z.object({ status: z.literal("ok") }).meta({ id: "HealthResponse" });
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** A lease as the owner's views list it: who holds which boards, in which mode, and until when. */
export const LeaseSummarySchema = z
  .object({
    id: LeaseIdSchema,
    state: LeaseStateSchema,
    mode: LeaseModeSchema,
    owner: OwnerSchema,
    label: z.string().nullable(),
    ticketId: TicketIdSchema.nullable().describe("The ticket the lease was granted from; null when granted at once."),
    boards: z.array(BoardIdSchema).min(1).describe("Boards of the lease, in item order."),
    createdAt: TimestampSchema,
    idleExpiresAt: TimestampSchema.nullable(),
    hardExpiresAt: TimestampSchema.nullable(),
    until: TimestampSchema.nullable(),
    ended: LeaseEndSchema.nullable(),
  })
  .meta({ id: "LeaseSummary" });
export type LeaseSummary = z.infer<typeof LeaseSummarySchema>;

/**
 * Response of `GET /status`: what runs on the farm now, which the owner checks before an update
 * (`docker compose pull`), since leases of every mode survive it.
 */
export const FarmStatusSchema = z
  .object({
    server: SemverSchema,
    leases: z.array(LeaseSummarySchema).describe("Active leases of every mode (normal, long, hold), oldest first."),
    queuedTickets: z.int().nonnegative().describe("Tickets waiting in the queue."),
  })
  .meta({ id: "FarmStatus" });
export type FarmStatus = z.infer<typeof FarmStatusSchema>;

const positive = z.int().positive();

/** Response of `GET /settings` and `PATCH /settings`: the lease parameters in force. */
export const LeaseSettingsSchema = z
  .object({
    maxDuration: SecondsSchema.describe("Hard limit of a normal lease, counted from the grant."),
    ticketTtl: SecondsSchema.describe("A ticket without a heartbeat for this long leaves the queue."),
    leaseLimitPerToken: z
      .int()
      .nonnegative()
      .describe("Active leases plus queued tickets one token may hold; holds and the owner are not counted."),
    starvationTimeout: SecondsSchema.describe(
      "A multi-item ticket waiting this long starts starving: free boards it can use are reserved for it.",
    ),
  })
  .meta({ id: "LeaseSettings" });
export type LeaseSettings = z.infer<typeof LeaseSettingsSchema>;

/** Body of `PATCH /settings`: the settings to change, each a positive whole number. */
export const LeaseSettingsUpdateSchema = z
  .strictObject({
    maxDuration: positive.optional(),
    ticketTtl: positive.optional(),
    leaseLimitPerToken: positive.optional(),
    starvationTimeout: positive.optional(),
  })
  .meta({ id: "LeaseSettingsUpdate" });
export type LeaseSettingsUpdate = z.infer<typeof LeaseSettingsUpdateSchema>;

export const LogLimitsSchema = z.object({ maxAgeDays: positive, maxBytes: positive }).meta({ id: "LogLimits" });
export const LogLimitsUpdateSchema = z.strictObject(LogLimitsSchema.shape).partial().meta({ id: "LogLimitsUpdate" });
export const LogUsageSchema = LogLimitsSchema.extend({
  totalBytes: z.int().nonnegative(),
  freeBytes: z.int().nonnegative(),
}).meta({ id: "LogUsage" });
