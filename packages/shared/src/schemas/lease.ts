// Leases, lease requests, and per-board lease operations (docs/spec.md, "Lease, queue, and session
// lifecycle"; plan R5, R6, R22, KTD11, KTD22).

import { z } from "zod";
import { BoardyardError } from "../errors.ts";
import { BoardSchema } from "./board.ts";
import {
  BoardIdSchema,
  BoardParamSchema,
  fieldFailed,
  fromDecimalString,
  InterfaceTypeSchema,
  LeaseEndReasonSchema,
  LeaseIdSchema,
  LeaseModeSchema,
  OperationIdSchema,
  OwnerSchema,
  refineDespiteOtherFields,
  SecondsSchema,
  TimestampSchema,
} from "./common.ts";
import { CAPTURE_RULES, CaptureSchema, captureShape, LogCursorSchema, refineCaptureOptions } from "./log.ts";
import { isBoardIdSelector, type Selector, SelectorInResponseSchema, SelectorSchema } from "./selector.ts";
import { TicketSchema } from "./ticket.ts";

/** `idleTimeout` bounds, in seconds (docs/spec.md, "Default parameters"). */
export const IDLE_TIMEOUT = { default: 300, min: 10, max: 1800 } as const;

/** Most items one lease may hold. */
export const MAX_LEASE_ITEMS = 8;

/** Header that makes `POST /leases` idempotent per token for 10 minutes (plan KTD11). */
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

/**
 * A value of IDEMPOTENCY_KEY_HEADER: 1 to 255 visible ASCII characters, e.g. a UUID the client makes once per
 * lease request and sends again with every retry of that request.
 */
export const IdempotencyKeySchema = z
  .string()
  .regex(/^[\x21-\x7e]{1,255}$/, "Not an idempotency key: 1 to 255 visible ASCII characters, e.g. a UUID.")
  .describe("Makes the request idempotent for 10 minutes: a retry with the same key gets the same lease or ticket.");

/**
 * Header by which a client names the agent session it works for, e.g. one `by mcp` process or one agent harness
 * session: every session of a machine sends the same token since `by login`, so the token's name alone does not tell
 * their leases apart. `POST /leases` stores it on the lease as `session` (docs/decisions/leases.md).
 */
export const SESSION_HEADER = "Boardyard-Session";

/** A value of SESSION_HEADER: 1 to 128 visible ASCII characters, e.g. a UUID. */
export const ClientSessionSchema = z
  .string()
  .regex(/^[\x21-\x7e]{1,128}$/, "Not a session ID: 1 to 128 visible ASCII characters, e.g. a UUID.")
  .describe("The agent session the request comes from; stored on the lease it creates as session.");

export const LeaseStateSchema = z.enum(["active", "busy", "power_cycling", "reenumerating", "recovering", "ended"]);
export type LeaseState = z.infer<typeof LeaseStateSchema>;

/** Body of `POST /leases`: one `selector`, or several `items` allocated all or nothing. */
/**
 * What a lease label may not contain, as the inside of a regex character class: C0 and C1 control characters and
 * DEL (a newline would add a row to the table of `by boards`, an escape would reach a terminal), the line and
 * paragraph separators U+2028 and U+2029, and the marks that change the direction of text (U+061C, U+200E, U+200F,
 * U+202A to U+202E, U+2066 to U+2069), which can make a label read as something else. Every token sees the label of
 * a board's holder, and agents read it. Plain escapes, not `\p{…}`, so the JSON Schema of an MCP tool keeps a
 * pattern every function-calling backend accepts.
 */
export const LABEL_UNSAFE_CLASS = "\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200e\\u200f\\u2028-\\u202e\\u2066-\\u2069";

export const LeaseRequestSchema = z
  .strictObject({
    selector: SelectorSchema.optional(),
    items: z.array(SelectorSchema).min(1).max(MAX_LEASE_ITEMS).optional(),
    idleTimeout: z
      .int()
      .min(IDLE_TIMEOUT.min)
      .max(IDLE_TIMEOUT.max)
      .default(IDLE_TIMEOUT.default)
      .describe("Seconds without activity before the lease ends, and before a granted lease must be claimed."),
    mode: z.enum(["normal", "long"]).default("normal"),
    until: TimestampSchema.optional().describe("End of a long lease; required with mode long, refused otherwise."),
    label: z
      .string()
      .min(1)
      .max(100)
      .regex(
        new RegExp(`^[^${LABEL_UNSAFE_CLASS}]+$`),
        "must not contain control characters, line separators or text direction marks.",
      )
      .optional()
      .describe(
        "Free text to find the lease again, without control characters, line separators or text direction marks; every token sees it on the board.",
      ),
  })
  .superRefine((request, ctx) => {
    // Each rule is skipped when one of its own fields failed, and runs whatever the other fields did.
    const failed = (...fields: string[]) => fieldFailed(ctx.issues, fields);
    if (!failed("selector", "items") && (request.selector === undefined) === (request.items === undefined)) {
      ctx.addIssue({ code: "custom", message: "Give exactly one of selector or items.", path: ["selector"] });
    }
    const boardIds = failed("selector", "items")
      ? []
      : leaseRequestItems(request).flatMap((item) => (isBoardIdSelector(item) ? [item.boardId] : []));
    const repeated = boardIds.filter((id, i) => boardIds.indexOf(id) !== i);
    if (repeated.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: `A board can be one item only; repeated: ${[...new Set(repeated)].join(", ")}.`,
        path: ["items"],
      });
    }
    if (!failed("mode", "until") && (request.mode === "long") !== (request.until !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "until is required with mode long and only allowed with it.",
        path: ["until"],
      });
    }
  }, refineDespiteOtherFields())
  .meta({ id: "LeaseRequest" });
export type LeaseRequest = z.infer<typeof LeaseRequestSchema>;

/** The selectors of a request, whichever form it used. */
export function leaseRequestItems(request: Pick<LeaseRequest, "selector" | "items">): Selector[] {
  return request.items ?? (request.selector === undefined ? [] : [request.selector]);
}

/** The board of a lease item, with what an agent needs to use it. */
export const LeaseBoardSchema = BoardSchema.pick({
  id: true,
  family: true,
  chip: true,
  slot: true,
  interfaces: true,
  recoverable: true,
  capabilities: true,
  tags: true,
  cleanup: true,
  hardware: true,
}).meta({ id: "LeaseBoard" });
export type LeaseBoard = z.infer<typeof LeaseBoardSchema>;

export const LeaseItemSchema = z
  .object({
    board: LeaseBoardSchema,
    selector: SelectorInResponseSchema,
    interface: InterfaceTypeSchema.nullable().describe("Interface the tunnel uses; null while none is present."),
    tunnelConnected: z.boolean(),
    logCursor: LogCursorSchema.describe("Current end of this board's session log."),
  })
  .meta({ id: "LeaseItem" });
export type LeaseItem = z.infer<typeof LeaseItemSchema>;

export const OperationKindSchema = z.enum(["flash", "reset", "power"]);
export type OperationKind = z.infer<typeof OperationKindSchema>;

export const OperationSchema = z
  .object({
    id: OperationIdSchema,
    kind: OperationKindSchema,
    boardId: BoardIdSchema,
    startedAt: TimestampSchema,
  })
  .meta({ id: "Operation" });
export type Operation = z.infer<typeof OperationSchema>;

export const LeaseEndSchema = z
  .object({
    reason: LeaseEndReasonSchema,
    detail: z.string().nullable().describe("Refines the reason, e.g. token_expired for revoked_by_user."),
    boardId: BoardIdSchema.nullable().describe("The board that caused the end, for board_* reasons."),
    at: TimestampSchema,
  })
  .meta({ id: "LeaseEnd" });
export type LeaseEnd = z.infer<typeof LeaseEndSchema>;

export const LeaseSchema = z
  .object({
    id: LeaseIdSchema,
    state: LeaseStateSchema,
    mode: LeaseModeSchema,
    owner: OwnerSchema,
    label: z.string().nullable(),
    session: z
      .string()
      .nullable()
      .describe(
        "The agent session that requested the lease, as its client named it in the Boardyard-Session header; null when it named none. Sessions that share one token tell their leases apart by it.",
      ),
    note: z.string().nullable().describe("The owner's note on a manual hold, e.g. on my desk; null otherwise."),
    createdAt: TimestampSchema,
    claimedAt: TimestampSchema.nullable().describe("First call that named the lease; null while unclaimed."),
    idleTimeout: SecondsSchema.nullable().describe(
      "Seconds without activity before the lease ends; null for a hold, and for a long lease once claimed (until then it is the claim window).",
    ),
    idleExpiresAt: TimestampSchema.nullable().describe(
      "When the lease ends without activity; null when idleTimeout is null.",
    ),
    hardExpiresAt: TimestampSchema.nullable().describe("When maxDuration ends the lease; null for long and hold."),
    until: TimestampSchema.nullable().describe("End of a long lease."),
    items: z.array(LeaseItemSchema).min(1),
    operation: OperationSchema.nullable().describe("The operation running now, if any."),
    ended: LeaseEndSchema.nullable(),
  })
  .meta({ id: "Lease" });
export type Lease = z.infer<typeof LeaseSchema>;

/** Response of `POST /leases`: 201 with a lease, or 202 with a ticket. */
export const LeaseRequestResultSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("lease"), lease: LeaseSchema }),
    z.object({ kind: z.literal("ticket"), ticket: TicketSchema }),
  ])
  .meta({ id: "LeaseRequestResult" });
export type LeaseRequestResult = z.infer<typeof LeaseRequestResultSchema>;

/** Most leases `GET /leases` returns, and how many without `limit`. */
export const MAX_LEASE_LIST = 1000;
export const DEFAULT_LEASE_LIST = 100;

/** Query of `GET /leases`: the newest `limit` leases that match, answered oldest first. */
export const LeaseListQuerySchema = z
  .strictObject({
    owner: z
      .enum(["me", "all"])
      .optional()
      .describe("me (the default): only the caller's own leases. all: every owner's, for the farm owner only."),
    active: z
      .enum(["true", "false"])
      .transform((value) => value === "true")
      // The pipe gives the output a JSON Schema (a bare transform has none), while the input keeps the enum,
      // which z.stringbool would turn into a plain string.
      .pipe(z.boolean())
      .optional()
      .describe("true: only leases that have not ended; false: only ended ones. No other value is accepted."),
    limit: fromDecimalString(z.int().positive().max(MAX_LEASE_LIST))
      .default(DEFAULT_LEASE_LIST)
      .describe("Most leases to return, the newest ones, 1 to 1000, as a decimal string; 100 by default."),
  })
  .meta({ id: "LeaseListQuery" });
export type LeaseListQuery = z.infer<typeof LeaseListQuerySchema>;

export const LeaseListSchema = z.object({ leases: z.array(LeaseSchema) }).meta({ id: "LeaseList" });
export type LeaseList = z.infer<typeof LeaseListSchema>;

/** Body of `POST /leases/:id/renew`. Empty for a normal lease; a long lease may move `until`. */
export const RenewRequestSchema = z
  .strictObject({
    until: TimestampSchema.optional().describe("New end of a long lease, within the configured maximum."),
  })
  .meta({ id: "RenewRequest" });
export type RenewRequest = z.infer<typeof RenewRequestSchema>;

export const ResetModeSchema = z.enum(["normal", "bootloader"]);
export type ResetMode = z.infer<typeof ResetModeSchema>;

/** Body of `POST /leases/:id/reset`, optionally with a capture after the reset. */
export const ResetRequestSchema = z
  .strictObject({
    ...captureShape("json"),
    board: BoardParamSchema,
    mode: ResetModeSchema.default("normal"),
  })
  .superRefine(refineCaptureOptions, CAPTURE_RULES)
  .meta({ id: "ResetRequest" });
export type ResetRequest = z.infer<typeof ResetRequestSchema>;

/**
 * The `warning` of a flash or reset answer: something that went wrong without failing the operation. Today only that
 * the board's USB device left after the reset and had not come back 5 s after it (#182).
 */
const OperationWarningSchema = z
  .string()
  .nullable()
  .describe(
    "Something to know that did not fail the operation, e.g. that the board's USB device left after the reset and has not come back within 5 s (unplugged, a hub reset, its power cut, or firmware that took over the USB port); null when there is nothing.",
  );

export const ResetResultSchema = z
  .object({
    boardId: BoardIdSchema,
    mode: ResetModeSchema,
    operationId: OperationIdSchema,
    logCursor: LogCursorSchema.describe("Log position at the reset."),
    capture: CaptureSchema.nullable(),
    warning: OperationWarningSchema,
  })
  .meta({ id: "ResetResult" });
export type ResetResult = z.infer<typeof ResetResultSchema>;

/**
 * The most a flash image may hold, all its parts together: a merged image of a 16 MiB flash. The server refuses a
 * larger one with `payload_too_large`; a client checks an image it builds itself against it before sending.
 */
export const MAX_FLASH_IMAGE_BYTES = 16 * 1024 * 1024;

/** Highest flash offset: flash addresses are 32 bits. */
export const MAX_FLASH_OFFSET = 0xffffffff;

/**
 * The erase sector of ESP flash, 4 KB. The server refuses two parts of an image that share one; a client that puts an
 * image together itself checks its parts against it before sending.
 */
export const FLASH_SECTOR_BYTES = 0x1000;

/**
 * A flash offset as a client writes it, decimal or `0x` hexadecimal (`0x10000`, `0X10000`, `65536`), parsed into a number
 * from 0 to MAX_FLASH_OFFSET. Both FlashOptionsSchema and parseFlashOffset use it, so the CLI and the server
 * accept the same offsets.
 */
export const FlashOffsetSchema = z
  .string()
  .regex(/^(0[xX][0-9a-fA-F]+|\d+)$/)
  // Number() reads `0x`/`0X` hexadecimal and decimal alike; the regex lets nothing else through.
  .transform((offset) => Number(offset))
  .pipe(z.int().nonnegative().max(MAX_FLASH_OFFSET))
  .describe("Flash offset, decimal or 0x hexadecimal, e.g. 0x10000; at most 0xffffffff.");

/**
 * Parses a flash offset with FlashOffsetSchema, for a client that takes one from its command line. Throws a
 * BoardyardError `invalid_request` (exit 2) for anything else: trailing text (`0x10000junk`), exponents
 * (`1e3`), an empty `0x`, and offsets above MAX_FLASH_OFFSET.
 */
export function parseFlashOffset(offset: string): number {
  const result = FlashOffsetSchema.safeParse(offset);
  if (!result.success) {
    throw new BoardyardError("invalid_request", {
      message: `Not a flash offset: ${offset}. Give a decimal or 0x hexadecimal number up to 0xffffffff.`,
      details: { offset },
    });
  }
  return result.data;
}

/** Name of the multipart part that carries a single `.bin` image in `POST /leases/:id/flash`. */
export const FLASH_IMAGE_FIELD = "image";

/**
 * Name of the multipart parts that carry an ESP-IDF build directory in `POST /leases/:id/flash`: one part per
 * file, `flasher_args.json` among them, each with the file's path relative to the build directory as its
 * filename (e.g. `bootloader/bootloader.bin`). An upload has either the image part or these parts.
 */
export const FLASH_FILES_FIELD = "files";

/** A file's path in a build directory as the upload names it: forward slashes, no leading `./`. */
export function normalizeBuildPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

/**
 * Why a (normalized) path cannot name a file of a build directory, as a clause (`is an absolute path`), or null
 * when it can. Names in an upload and in `flasher_args.json` are only keys into the uploaded files (plan U13), so
 * one that is absolute or climbs out with `..` is refused outright, before any lookup, and can never make the
 * server flash (and so read back) a file of its own, such as `/data/auth-secret`. `by` checks the same before it
 * uploads anything.
 */
export function buildPathProblem(path: string): string | null {
  if (path === "") return "has no name";
  if (path.includes("\0")) return "contains a NUL byte";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "is an absolute path";
  if (path.split("/").includes("..")) return "leaves the build directory with ..";
  return null;
}

/** The names of the file parts of a flash upload; every other part is a text field. */
export const FLASH_FILE_FIELDS = [FLASH_IMAGE_FIELD, FLASH_FILES_FIELD] as const;

/**
 * A parsed multipart form without the parts named in FLASH_FILE_FIELDS, for FlashOptionsSchema, which would
 * refuse them as unknown fields. Parts are removed by name, not by the shape of their value, so every other
 * part reaches the strict schema whatever it holds: a text field sent as a file, or repeated (an array), fails
 * there instead of vanishing, because a lost `offset` would flash the image at the wrong address.
 */
export function multipartTextFields(form: Record<string, unknown>): Record<string, unknown> {
  const fileFields: readonly string[] = FLASH_FILE_FIELDS;
  return Object.fromEntries(Object.entries(form).filter(([name]) => !fileFields.includes(name)));
}

/**
 * Text fields of the multipart `POST /leases/:id/flash`. Multipart values are strings, so numbers are decimal
 * strings, and `offset` is parsed into a number here.
 */
export const FlashOptionsSchema = z
  .strictObject({
    ...captureShape("text"),
    board: BoardParamSchema,
    offset: FlashOffsetSchema.optional().describe("Flash offset of a single .bin, e.g. 0x10000."),
  })
  .superRefine(refineCaptureOptions, CAPTURE_RULES)
  .meta({ id: "FlashOptions" });
export type FlashOptions = z.infer<typeof FlashOptionsSchema>;

export const FlashResultSchema = z
  .object({
    boardId: BoardIdSchema,
    operationId: OperationIdSchema,
    written: z.array(
      z.object({
        offset: z.int().nonnegative(),
        size: z.int().nonnegative(),
        sha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .describe("SHA-256 of the bytes written at this offset, in lowercase hex."),
      }),
    ),
    verified: z.boolean().describe("True when the flasher's read-back check passed for every region."),
    logCursor: LogCursorSchema.describe("Log position at the reset after flashing."),
    capture: CaptureSchema.nullable(),
    warning: OperationWarningSchema,
  })
  .meta({ id: "FlashResult" });
export type FlashResult = z.infer<typeof FlashResultSchema>;

/** Query of the `WS /leases/:id/tunnel` upgrade. */
export const TunnelQuerySchema = z.strictObject({ board: BoardParamSchema }).meta({ id: "TunnelQuery" });
export type TunnelQuery = z.infer<typeof TunnelQuerySchema>;
