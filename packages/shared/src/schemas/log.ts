// Session serial logs and their cursors (docs/spec.md, "Capture for simulator comparisons"; plan KTD7).

import { z } from "zod";
import {
  BoardIdSchema,
  BoardParamSchema,
  fromDecimalString,
  refineDespiteOtherFields,
  SecondsSchema,
  TimestampSchema,
} from "./common.ts";

/**
 * A position in one board's session log. Opaque: clients store it and send it back as `since`; only the
 * server reads it. URL-safe, and never contains `:`, so it cannot be mistaken for a timestamp.
 */
export const LogCursorSchema = z
  .string()
  .regex(/^c_[A-Za-z0-9_-]{1,126}$/)
  .meta({ id: "LogCursor", description: "Opaque position in a board's session log, always starting with c_." });
export type LogCursor = z.infer<typeof LogCursorSchema>;

export const LogFormatSchema = z.enum(["raw", "lines"]);
export type LogFormat = z.infer<typeof LogFormatSchema>;

/** Direction of logged bytes: `rx` from the board, `tx` toward the board. */
export const LogDirectionSchema = z.enum(["rx", "tx"]);
export type LogDirection = z.infer<typeof LogDirectionSchema>;

/** Marker records in the log (plan KTD7). */
export const LogMarkerKindSchema = z.enum(["gap", "reset", "baud", "interface_changed", "restart"]);
export type LogMarkerKind = z.infer<typeof LogMarkerKindSchema>;

/** Query of `GET /leases/:id/log`. Values arrive as query strings, so `limit` is a decimal string. */
export const LogQuerySchema = z
  .strictObject({
    board: BoardParamSchema,
    format: LogFormatSchema.default("lines"),
    since: z
      .union([LogCursorSchema, TimestampSchema], {
        error: (issue) =>
          issue.code === "invalid_union"
            ? "Not a since: give a log cursor (c_…) or a full UTC timestamp, e.g. 2026-11-27T10:00:00Z."
            : undefined,
      })
      .optional()
      .describe("Start after this cursor, or at this time. Without it, the log starts at the beginning."),
    limit: fromDecimalString(z.int().positive().max(1_048_576))
      .optional()
      .describe("Maximum bytes of data to return, 1 to 1048576, as a decimal string."),
    tail: fromDecimalString(z.int().positive().max(1_048_576))
      .optional()
      .describe(
        "Read the end of the log instead: the last this many lines the board printed, 1 to 1048576, as a decimal string, as far as `limit` allows. Not with since.",
      ),
  })
  .superRefine(
    (query, ctx) => {
      if (query.since === undefined || query.tail === undefined) return;
      ctx.addIssue({
        code: "custom",
        message: "Give at most one of since and tail: tail reads the end of the log.",
        path: ["tail"],
      });
    },
    refineDespiteOtherFields(["since", "tail"]),
  )
  .meta({ id: "LogQuery" });
export type LogQuery = z.infer<typeof LogQuerySchema>;

/**
 * Tells a cursor from a timestamp in a `since` that LogQuerySchema has accepted: a cursor starts with `c_`, so
 * anything else is a timestamp. For an unchecked string it returns `time` for anything without the prefix.
 */
export function parseSince(since: string): { kind: "cursor"; cursor: LogCursor } | { kind: "time"; at: string } {
  return since.startsWith("c_") ? { kind: "cursor", cursor: since } : { kind: "time", at: since };
}

/** One entry of a `lines` read: a line of text, or a marker. */
export const LogEntrySchema = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("line"),
      us: z.int().nonnegative().describe("Monotonic µs since the start of this board's session log."),
      at: TimestampSchema.describe("Wall time of the first byte, from the RPi clock."),
      dir: LogDirectionSchema,
      text: z.string().describe("The line without its line ending; bytes that are not UTF-8 become U+FFFD."),
    }),
    z.object({
      kind: z.literal("marker"),
      us: z.int().nonnegative(),
      at: TimestampSchema,
      marker: LogMarkerKindSchema,
      detail: z.string().optional().describe("E.g. the new baud rate or the new interface."),
    }),
  ])
  .meta({ id: "LogEntry" });
export type LogEntry = z.infer<typeof LogEntrySchema>;

const OmittedSchema = z
  .boolean()
  .optional()
  .describe("True when the byte limit left out output that was read or asked for, mostly the oldest.");

/** Response of `GET /leases/:id/log`, and the capture of a flash or reset. */
export const LogReadSchema = z
  .discriminatedUnion("format", [
    z.object({
      format: z.literal("lines"),
      boardId: BoardIdSchema,
      entries: z.array(LogEntrySchema),
      cursor: LogCursorSchema.describe("Pass as `since` to continue after this read."),
      truncated: z.boolean().describe("True when `limit` cut the read short; continue from `cursor`."),
      omitted: OmittedSchema,
    }),
    z.object({
      format: z.literal("raw"),
      boardId: BoardIdSchema,
      data: z.base64().describe("Board bytes (rx only), base64."),
      cursor: LogCursorSchema,
      truncated: z.boolean(),
      omitted: OmittedSchema,
    }),
  ])
  .meta({ id: "LogRead" });
export type LogRead = z.infer<typeof LogReadSchema>;

/** Baud rates a capture accepts: from 300 to 6 Mbaud, the fastest USB-UART bridge on ESP boards (CH343). */
export const MIN_BAUD = 300;
export const MAX_BAUD = 6_000_000;

/** Turns a number schema into the schema of one encoding: itself for JSON, a decimal string for multipart. */
type NumberEncoding<I> = (schema: z.ZodType<number, number>, fraction?: boolean) => z.ZodType<number, I>;

function captureFields<I>(number: NumberEncoding<I>) {
  return {
    capture: number(z.int().positive().max(600))
      .optional()
      .describe("Seconds to record after the reset or power action, 1 to 600; recording starts before it."),
    format: LogFormatSchema.optional().describe("lines (the default) or raw. Needs capture."),
    bootBaud: number(z.int().min(MIN_BAUD).max(MAX_BAUD))
      .optional()
      .describe("Baud rate during the bootloader phase; 115200 by default. Needs capture."),
    appBaud: number(z.int().min(MIN_BAUD).max(MAX_BAUD))
      .optional()
      .describe("Baud rate after the switch; 115200 by default. Applies only with a switch. Needs capture."),
    baudSwitchAfter: number(z.number().positive(), true)
      .optional()
      .describe("Seconds after the reset at which to switch to appBaud. Needs capture; not with baudSwitchPattern."),
    baudSwitchPattern: z
      .string()
      .min(1)
      .optional()
      .describe("Switch to appBaud when this text appears in the log. Needs capture; not with baudSwitchAfter."),
  };
}

type CaptureFields<I> = ReturnType<typeof captureFields<I>>;

/**
 * The capture fields, from one table for both encodings: `json` takes numbers, for a JSON body (reset, power); `text`
 * takes decimal strings, for multipart fields (flash). The input types follow, so `z.input` of a JSON body
 * refuses `"10"` at compile time too. Spread it into a request object and add `refineCaptureOptions`.
 */
export function captureShape(numbers: "json"): CaptureFields<number>;
export function captureShape(numbers: "text"): CaptureFields<string>;
export function captureShape(numbers: "json" | "text"): CaptureFields<number> | CaptureFields<string> {
  return numbers === "json"
    ? captureFields<number>((schema) => schema)
    : captureFields<string>((schema, fraction) => fromDecimalString(schema, fraction));
}

/**
 * What the server uses for a capture option the request leaves out. Both rates default to 115200, as the
 * specification says; `appBaud` applies only after a switch, so without one the whole capture runs at `bootBaud`.
 */
export const CAPTURE_DEFAULTS = { format: "lines", bootBaud: 115200, appBaud: 115200 } as const satisfies {
  format: LogFormat;
  bootBaud: number;
  appBaud: number;
};

/** The capture fields once parsed; both encodings parse to the same numbers. */
const CaptureOptionsSchema = z.object(captureShape("json"));
export type CaptureOptions = z.output<typeof CaptureOptionsSchema>;

/** The capture options other than `capture` itself, from the same table; each needs `capture`. */
const CAPTURE_OPTION_NAMES = CaptureOptionsSchema.keyof().exclude(["capture"]).options;

/**
 * Pass as the second argument of `.superRefine(refineCaptureOptions, CAPTURE_RULES)`: the capture rules run
 * whatever other fields did (a wrong type, an unknown `mode`), and are skipped only when a capture field failed
 * itself or the body is no object (`refineDespiteOtherFields`).
 */
export const CAPTURE_RULES = refineDespiteOtherFields(CaptureOptionsSchema.keyof().options);

/** When and to what the baud rate switches during a capture. */
export type BaudSwitch = { after: number; appBaud: number } | { pattern: string; appBaud: number };

export interface CaptureSettings {
  seconds: number;
  format: LogFormat;
  bootBaud: number;
  /** Null when the whole capture runs at bootBaud. */
  baudSwitch: BaudSwitch | null;
}

/**
 * The capture a parsed reset, flash or power request asks for, with CAPTURE_DEFAULTS filled in, or null when it asks for
 * none. The schemas leave defaults out, so that `refineCaptureOptions` can tell an option the caller gave from one
 * it did not.
 */
export function captureSettings(options: CaptureOptions): CaptureSettings | null {
  if (options.capture === undefined) return null;
  const appBaud = options.appBaud ?? CAPTURE_DEFAULTS.appBaud;
  const baudSwitch: BaudSwitch | null =
    options.baudSwitchAfter !== undefined
      ? { after: options.baudSwitchAfter, appBaud }
      : options.baudSwitchPattern !== undefined
        ? { pattern: options.baudSwitchPattern, appBaud }
        : null;
  return {
    seconds: options.capture,
    format: options.format ?? CAPTURE_DEFAULTS.format,
    bootBaud: options.bootBaud ?? CAPTURE_DEFAULTS.bootBaud,
    baudSwitch,
  };
}

/**
 * The rules across capture fields. They run only when every capture field is valid on its own, so a wrong value
 * is not reported twice; an invalid field elsewhere in the request (`board`, `mode`, an unknown key) does not
 * stop them. Without `capture`, any other capture option is an error on its own, since nothing is recorded.
 * With it: the baud rate switches after a time or on a pattern, not both; a timed switch falls inside the
 * capture; an `appBaud` the caller gave needs a switch, since without one the whole capture runs at `bootBaud`;
 * and a switch needs an `appBaud` (given, or the default 115200) other than `bootBaud`, or it changes nothing.
 */
export function refineCaptureOptions(options: CaptureOptions, ctx: z.RefinementCtx): void {
  if (options.capture === undefined) {
    const given = CAPTURE_OPTION_NAMES.filter((name) => options[name] !== undefined);
    if (given.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: `${given.join(", ")} ${given.length === 1 ? "needs" : "need"} capture: without it nothing is recorded.`,
        path: ["capture"],
      });
    }
    return;
  }
  const switchGiven = options.baudSwitchAfter !== undefined || options.baudSwitchPattern !== undefined;
  const bootBaud = options.bootBaud ?? CAPTURE_DEFAULTS.bootBaud;
  const appBaud = options.appBaud ?? CAPTURE_DEFAULTS.appBaud;
  if (options.baudSwitchAfter !== undefined && options.baudSwitchPattern !== undefined) {
    ctx.addIssue({
      code: "custom",
      message: "Give at most one of baudSwitchAfter and baudSwitchPattern.",
      path: ["baudSwitchPattern"],
    });
  }
  if (options.baudSwitchAfter !== undefined && options.baudSwitchAfter >= options.capture) {
    ctx.addIssue({
      code: "custom",
      message: "baudSwitchAfter must be shorter than capture, or the switch never happens.",
      path: ["baudSwitchAfter"],
    });
  }
  if (options.appBaud !== undefined && !switchGiven) {
    ctx.addIssue({
      code: "custom",
      message: "appBaud applies only after a switch, so give baudSwitchAfter or baudSwitchPattern to say when.",
      path: ["appBaud"],
    });
  }
  if (switchGiven && appBaud === bootBaud) {
    ctx.addIssue({
      code: "custom",
      message: "A baud switch needs an appBaud other than bootBaud, or it changes nothing.",
      path: ["appBaud"],
    });
  }
}

export const CaptureSchema = z
  .object({
    from: LogCursorSchema.describe("Cursor at the start of the capture window."),
    log: LogReadSchema,
    duration: SecondsSchema,
  })
  .meta({ id: "Capture" });
export type Capture = z.infer<typeof CaptureSchema>;
