// Events sent over `WS /events` and returned by `GET /events?since=` (docs/spec.md, "API"; plan KTD17).

import { z } from "zod";
import { ErrorDetailSchema } from "../errors.ts";
import {
  BoardInterfaceSchema,
  BoardSchema,
  BoardStatusSchema,
  CleanupSettingSchema,
  UnavailableReasonSchema,
} from "./board.ts";
import {
  BoardIdSchema,
  fromDecimalString,
  InterfaceTypeSchema,
  LeaseIdSchema,
  OperationIdSchema,
  opaqueId,
  refineDespiteOtherFields,
  SlotIdSchema,
  TagSchema,
  TicketIdSchema,
  TimestampSchema,
} from "./common.ts";
import { LeaseEndSchema, OperationKindSchema, OperationSchema } from "./lease.ts";
import { LogCursorSchema } from "./log.ts";
import { PowerActionSchema, PowerStateSchema, SlotPowerSchema } from "./power.ts";

/** Event IDs increase over time; an ID is also the cursor for `GET /events?since=`. */
export const EventIdSchema = opaqueId("Event ID, opaque.").meta({
  id: "EventId",
  description: "Opaque, increasing event ID; pass as since to read the events after it.",
});
export type EventId = z.infer<typeof EventIdSchema>;

export const EventLevelSchema = z.enum(["info", "warning", "error"]);
export type EventLevel = z.infer<typeof EventLevelSchema>;

const event = <T extends string, D extends z.ZodType>(type: T, data: D) =>
  z.object({
    id: EventIdSchema,
    type: z.literal(type),
    at: TimestampSchema,
    level: EventLevelSchema,
    data,
  });

export const EventSchema = z
  .discriminatedUnion("type", [
    event("ticket.queued", z.object({ ticketId: TicketIdSchema })),
    event("ticket.granted", z.object({ ticketId: TicketIdSchema, leaseId: LeaseIdSchema })),
    event("ticket.expired", z.object({ ticketId: TicketIdSchema })),
    event(
      "ticket.cancelled",
      z.object({ ticketId: TicketIdSchema, by: z.enum(["client", "owner", "token_revoked", "token_expired"]) }),
    ),
    event(
      "ticket.ended",
      z.object({ ticketId: TicketIdSchema, error: ErrorDetailSchema.describe("Usually no_matching_board.") }),
    ),
    event(
      "lease.renewed",
      z.object({
        leaseId: LeaseIdSchema,
        idleExpiresAt: TimestampSchema.nullable(),
        until: TimestampSchema.nullable(),
      }),
    ),
    event(
      "lease.power",
      z.object({
        leaseId: LeaseIdSchema,
        boardId: BoardIdSchema,
        action: PowerActionSchema,
        emulated: z.boolean(),
        state: PowerStateSchema,
      }),
    ),
    event("lease.power_restored", z.object({ leaseId: LeaseIdSchema, boardId: BoardIdSchema })),
    event("lease.ended", z.object({ leaseId: LeaseIdSchema, end: LeaseEndSchema })),
    event("lease.operation.started", z.object({ leaseId: LeaseIdSchema, operation: OperationSchema })),
    event(
      "lease.operation.finished",
      z.object({
        leaseId: LeaseIdSchema,
        operationId: OperationIdSchema,
        kind: OperationKindSchema,
        boardId: BoardIdSchema,
        ok: z.boolean(),
        error: ErrorDetailSchema.nullable(),
        logCursor: LogCursorSchema.describe("Log position at the end of the operation."),
        warning: z
          .string()
          .optional()
          .describe(
            "The answer's warning, on a flash or reset that succeeded with one (the event's level is then warning); absent otherwise.",
          ),
      }),
    ),
    event("board.added", z.object({ board: BoardSchema })),
    event("board.removed", z.object({ boardId: BoardIdSchema })),
    event(
      "board.settings",
      z.object({
        boardId: BoardIdSchema,
        tags: z.array(TagSchema),
        note: z.string().nullable(),
        efuseWritable: z.boolean().describe("The board's efuse_writable capability: eFuse protection is off."),
        cleanup: CleanupSettingSchema.nullable()
          .optional()
          .describe(
            "The board's cleanup after a lease, as Board.cleanup shows it: full, reset, or null for a generic-serial board, which gets none. Absent from events stored before the field existed, which does not mean null.",
          ),
      }),
    ),
    event(
      "board.status",
      z.object({
        boardId: BoardIdSchema,
        status: BoardStatusSchema,
        previous: BoardStatusSchema,
        unavailableReason: UnavailableReasonSchema.nullable(),
      }),
    ),
    event(
      "board.flash_health",
      z.object({
        boardId: BoardIdSchema,
        kind: z
          .enum(["verify_failed", "self_test_warning", "wear_warning", "flash_worn"])
          .describe(
            "verify_failed: an esptool write did not verify; self_test_warning: the idle self-test failed but the deep test passed; wear_warning: the farm's wear estimate passed 80%; flash_worn: the deep test failed.",
          ),
        message: z.string(),
        sector: z.int().nonnegative().nullable().describe("The self-test sector, for self_test_warning."),
      }),
    ),
    event(
      "server.clock_unsynchronized",
      z.object({
        waitedSeconds: z
          .int()
          .nonnegative()
          .describe("How long the server waited for the clock to synchronize before it trusted it as it is."),
        message: z.string(),
      }),
    ),
    event(
      "server.host_health",
      z.object({
        kind: z
          .enum(["disk", "temperature"])
          .describe("disk: the data partition's use passed its threshold; temperature: the host's passed its own."),
        value: z.number().describe("The reading: percent of the data partition used, or degrees Celsius."),
        threshold: z.number().describe("The threshold of the host settings it passed, in the same unit."),
        message: z.string(),
      }),
    ),
    event(
      "server.new_version",
      z.object({
        version: z.string().describe("The newer release, e.g. 0.4.0."),
        current: z.string().describe("The version this server runs."),
        url: z.string().describe("The release's page on GitHub."),
        message: z.string(),
      }),
    ),
    event(
      "notification.read",
      z.object({
        notificationId: EventIdSchema.nullable().describe("The notification marked read; null when all were."),
        unread: z.int().nonnegative().describe("How many notifications are unread now."),
      }),
    ),
    event(
      "slot.power",
      z.object({
        slotId: SlotIdSchema,
        power: SlotPowerSchema.describe("The slot's power after the change: a verification verdict, or reset."),
      }),
    ),
    event(
      "board.interface_changed",
      z.object({
        boardId: BoardIdSchema,
        leaseId: LeaseIdSchema.nullable(),
        interfaces: z.array(BoardInterfaceSchema),
        interface: InterfaceTypeSchema.nullable().describe("Interface the tunnel uses now; null if none is present."),
      }),
    ),
  ])
  .meta({ id: "Event" });
/** An event. Not named Event, which would shadow the DOM's Event in the web UI. */
export type FarmEvent = z.infer<typeof EventSchema>;
export type EventType = FarmEvent["type"];
export type EventOf<T extends EventType> = Extract<FarmEvent, { type: T }>;

export const EVENT_TYPES = EventSchema.options.map((option) => option.shape.type.value) as EventType[];

/** Query of `GET /events`. */
export const EventListQuerySchema = z
  .strictObject({
    since: EventIdSchema.optional().describe("Return the events after this ID."),
    limit: fromDecimalString(z.int().positive().max(1000))
      .default(100)
      .describe("Most events to return, 1 to 1000, as a decimal string; 100 by default."),
    newest: z
      .enum(["true", "false"])
      .transform((value) => value === "true")
      .pipe(z.boolean())
      .optional()
      .describe("true: return the newest `limit` events instead of the oldest, still oldest first. Not with since."),
  })
  .superRefine(
    (query, ctx) => {
      if (query.since === undefined || query.newest !== true) return;
      ctx.addIssue({
        code: "custom",
        message: "Give at most one of since and newest: newest reads the end of the events.",
        path: ["newest"],
      });
    },
    refineDespiteOtherFields(["since", "newest"]),
  )
  .meta({ id: "EventListQuery" });
export type EventListQuery = z.infer<typeof EventListQuerySchema>;

/** Response of `GET /events`. */
export const EventListSchema = z
  .object({
    events: z.array(EventSchema).describe("Oldest first."),
    cursor: EventIdSchema.nullable().describe(
      "Pass as since to continue after the last event returned; null while no event exists yet, then omit since.",
    ),
  })
  .meta({ id: "EventList" });
export type EventList = z.infer<typeof EventListSchema>;

const knownEventTypes = new Set<string>(EVENT_TYPES);
const EventEnvelopeSchema = z.object({ type: z.string() });
const EventListEnvelopeSchema = z.object({ events: z.array(z.unknown()), cursor: EventIdSchema.nullable() });

export type SafeParsedEvent =
  | { kind: "event"; event: FarmEvent }
  | { kind: "unknown"; type: string }
  | { kind: "invalid"; raw: unknown; error: z.ZodError | undefined };

/**
 * Parses one event, never throwing, for a WebSocket subscriber that must not lose its subscription to one bad
 * frame: `event` for a known type, `unknown` for a type this version does not know (a newer server's), and
 * `invalid` for a frame without a string `type` (no `error`) or a known type with invalid data.
 */
export function safeParseEvent(raw: unknown): SafeParsedEvent {
  const envelope = EventEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return { kind: "invalid", raw, error: undefined };
  if (!knownEventTypes.has(envelope.data.type)) return { kind: "unknown", type: envelope.data.type };
  const result = EventSchema.safeParse(raw);
  return result.success ? { kind: "event", event: result.data } : { kind: "invalid", raw, error: result.error };
}

/**
 * Parses one event for a client. Returns undefined for a type this version does not know, so a client skips the
 * events a newer server adds, and for a frame without a string `type`, which is no event at all; throws a
 * ZodError only for a known type whose data is invalid. A WebSocket subscriber uses safeParseEvent instead.
 */
export function parseEvent(raw: unknown): FarmEvent | undefined {
  const result = safeParseEvent(raw);
  if (result.kind === "event") return result.event;
  if (result.kind === "invalid" && result.error !== undefined) throw result.error;
  return undefined;
}

/**
 * Parses a `GET /events` response for a client. Events of an unknown type are dropped, and events this version
 * cannot parse (e.g. a value missing from one of its enums) go to `invalid`, so one bad event never keeps the
 * client from reaching `cursor` and moving on. Throws only when the list itself or its cursor is malformed.
 */
export function parseEventList(raw: unknown): EventList & { invalid: unknown[] } {
  const { events, cursor } = EventListEnvelopeSchema.parse(raw);
  const parsed: FarmEvent[] = [];
  const invalid: unknown[] = [];
  for (const event of events) {
    const result = safeParseEvent(event);
    if (result.kind === "event") parsed.push(result.event);
    else if (result.kind === "invalid") invalid.push(event);
  }
  return { events: parsed, cursor, invalid };
}
