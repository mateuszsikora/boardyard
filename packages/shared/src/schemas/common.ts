// Identifiers and primitive values used by several schemas. They live here, not in the schema that owns
// them, so the schema modules never import each other in a cycle.

import { z } from "zod";

/** An absolute UTC time, ISO 8601 with a `Z` suffix, e.g. `2026-11-27T10:00:00Z`. */
export const TimestampSchema = z.iso.datetime().describe("Absolute UTC time, ISO 8601 with Z.");

/** A whole number of seconds. */
export const SecondsSchema = z.int().nonnegative();

/** A whole number of seconds in the largest unit that divides it, for messages: `10s`, `30m`, `2h`, `7d`. */
export function durationText(seconds: number): string {
  if (seconds > 0 && seconds % 86_400 === 0) return `${seconds / 86_400}d`;
  if (seconds > 0 && seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds > 0 && seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

/** `<short chip>-<6 hex>`, e.g. `c6-a1b2c3` or `serial-0f9e8d` (plan KTD4). */
export const BoardIdSchema = z
  .string()
  .regex(/^[a-z0-9]+-[0-9a-f]{6}$/, "Not a board ID: expected <short chip>-<6 lowercase hex digits>, e.g. c6-a1b2c3.")
  .describe("Board ID: <short chip>-<6 hex of the fingerprint hash>, e.g. c6-a1b2c3.");

/**
 * A hub socket: `<hub USB path>:<port>`, e.g. `1-2.1:3`. A port of a root hub uses the kernel's name of that
 * hub, `usb<bus>`, so a device at USB path `1-1` is in slot `usb1:1`.
 */
export const SlotIdSchema = z
  .string()
  .regex(/^(usb\d+|\d+-\d+(\.\d+)*):[1-9]\d*$/)
  .describe("Slot: <hub USB path>:<port>, e.g. 1-2.1:3, or usb<bus>:<port> on a root hub, e.g. usb1:1.");

/** An opaque server-generated ID. Clients never build or parse it. */
export const opaqueId = (description: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .describe(description);

export const LeaseIdSchema = opaqueId("Lease ID, opaque.");
export const TicketIdSchema = opaqueId("Ticket ID, opaque.");
export const OperationIdSchema = opaqueId("Operation ID, opaque.");

/**
 * A number sent as a decimal string, as query strings and multipart fields are, checked by `number` once
 * converted. Unlike `z.coerce.number()`, it refuses `0x10`, `1e3`, `true`, and empty strings. `fraction`
 * allows a decimal part, e.g. `1.5`.
 */
export const fromDecimalString = <T extends z.ZodType<number, number>>(number: T, fraction = false) =>
  z
    .string()
    .regex(fraction ? /^\d+(\.\d+)?$/ : /^\d+$/)
    .transform(Number)
    .pipe(number);

/** A board tag set in the UI, e.g. `psram` or `bme280@i2c`. Lowercase, so matching is exact. */
export const TagSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9@._:/+-]{0,63}$/,
    "Not a tag: lowercase letters, digits and @._:/+-, e.g. psram or bme280@i2c.",
  )
  .describe("Tag, e.g. psram or bme280@i2c.");

/** Driver family, e.g. `esp` or `generic-serial`. A string, so a family added later is not a schema change. */
export const FamilySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "Not a family: lowercase letters, digits and dashes, e.g. esp.")
  .describe("Driver family, e.g. esp or generic-serial.");

/**
 * An ESP chip as esptool names it (`esp32c3`), from that name or the way Espressif writes it (`ESP32-C3`); null for
 * anything else, such as a module (`ESP32-C3-MINI-1`).
 */
export function espChipName(text: string): string | null {
  const name = text.toLowerCase().replace("-", "");
  return /^esp\d+([a-z]\d+)?$/.test(name) ? name : null;
}

/** Chip as esptool names it, e.g. `esp32c6`. A string, so selectors may name chips the farm does not have. */
export const ChipSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, {
    error: (issue) => {
      const name = espChipName(String(issue.input));
      return name === null
        ? "Not a chip: lowercase letters, digits and dashes, e.g. esp32c6."
        : `Not a chip: write ${String(issue.input)} as ${name}.`;
    },
  })
  .describe("Chip, e.g. esp32, esp32s3, esp32c3, esp32c6.");

/** Families with a driver in v1 (plan R4). */
export const FAMILIES = ["esp", "generic-serial"] as const;

/** Owner-defined simulated boards share the ESP driver and require explicit selection. */
export const SIM_FAMILY = "sim";

/** Chips the v1 esp driver is verified on (plan M1 exit criterion). */
export const ESP_CHIPS = ["esp32", "esp32s3", "esp32c3", "esp32c6"] as const;

/** How the server reaches a board (plan KTD9). */
export const InterfaceTypeSchema = z
  .enum(["uart", "usb-serial-jtag", "usb-cdc"])
  .describe(
    "uart: a USB-UART bridge; usb-serial-jtag: Espressif native USB-Serial/JTAG; usb-cdc: any other USB serial device.",
  );
export type InterfaceType = z.infer<typeof InterfaceTypeSchema>;

/** Why a lease ended. Here rather than in lease.ts, so board.ts can use it without an import cycle. */
export const LeaseEndReasonSchema = z.enum([
  "released",
  "expired_idle",
  "expired_max",
  "expired_until",
  "revoked_by_user",
  "board_removed",
  "board_replaced",
  "board_error",
  "server_restart",
]);
export type LeaseEndReason = z.infer<typeof LeaseEndReasonSchema>;

/** `normal` leases expire on idleness and maxDuration; `long` at `until`; `hold` is the owner's manual hold. */
export const LeaseModeSchema = z.enum(["normal", "long", "hold"]);
export type LeaseMode = z.infer<typeof LeaseModeSchema>;

/** Who owns a lease or a ticket: an agent token (by its name) or the owner. */
export const OwnerSchema = z
  .object({
    kind: z.enum(["token", "owner"]),
    name: z.string().describe("Token name, e.g. laptop-claude, or `owner`."),
  })
  .meta({ id: "Owner" });
export type Owner = z.infer<typeof OwnerSchema>;

/**
 * Orders strings by UTF-16 code units, like Array.prototype.sort, so an order never depends on the locale:
 * -1, 0, or 1.
 */
export function compareCodeUnits(a: string, b: string): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True when an issue in `issues` is about one of the top-level `fields` of an object. */
export function fieldFailed(issues: readonly z.core.$ZodRawIssue[], fields: Iterable<string>): boolean {
  const names = new Set(fields);
  return issues.some((issue) => names.has(String(issue.path?.[0])));
}

/**
 * The second argument of `.superRefine(rule, refineDespiteOtherFields(fields))` on an object schema. zod skips a
 * refinement after an aborting issue anywhere in the object (a wrong type, an unknown enum value), so one answer
 * would name only the first mistake. This `when` runs the rule whatever other fields did, and skips it only when
 * the body is no object (or an array) or one of `fields`, the rule's own, failed itself. A rule that checks
 * several groups of fields leaves `fields` empty and tests each group with `fieldFailed(ctx.issues, …)`.
 */
export function refineDespiteOtherFields(fields: Iterable<string> = []): {
  when: (payload: z.core.ParsePayload) => boolean;
} {
  const own = [...fields];
  return {
    when: (payload) =>
      typeof payload.value === "object" &&
      payload.value !== null &&
      !Array.isArray(payload.value) &&
      !fieldFailed(payload.issues, own),
  };
}

/** Four hex digits, lowercase, e.g. `303a`. */
export const UsbIdSchema = z.string().regex(/^[0-9a-f]{4}$/);

/** The `board` parameter of per-board lease operations (plan KTD22). */
export const BoardParamSchema = BoardIdSchema.optional().describe(
  "Board of the lease to act on; optional when the lease holds one board, required otherwise.",
);
