// Board selectors and selector matching (docs/spec.md, "Concepts" and "Rules"; plan R15, R22, KTD12).
// Matching is a pure function of a selector and a board's identity, so the server's allocator and the tests
// share one definition. Which boards are matchable at all (status, presence, holds) is the lease engine's
// concern, not this module's.

import { z } from "zod";
import { BoardStatusSchema, UnavailableReasonSchema } from "./board.ts";
import {
  BoardIdSchema,
  ChipSchema,
  compareCodeUnits,
  espChipName,
  FamilySchema,
  type InterfaceType,
  InterfaceTypeSchema,
  SIM_FAMILY,
  TagSchema,
  TimestampSchema,
} from "./common.ts";

const allowEfuseWritable = z
  .boolean()
  .optional()
  .describe("Allow boards with efuse_writable. Without it, such boards never match, even by boardId.");

/**
 * The fields of the attribute form, in the order messages name them. `tags` here has no rule against repeats:
 * AttributeSelectorSchema adds it for requests, SelectorInResponseSchema reads a stored selector without it.
 */
const attributeShape = {
  family: FamilySchema.optional(),
  chip: ChipSchema.optional(),
  tags: z.array(TagSchema).optional().describe("The board must carry every tag listed, each once."),
  interface: InterfaceTypeSchema.optional().describe("The board must have an interface of this type."),
  allowEfuseWritable,
};

/** The attribute fields a boardId selector cannot carry: every field of the attribute form but the opt-in. */
const ATTRIBUTE_KEYS: readonly string[] = Object.keys(attributeShape).filter((key) => key !== "allowEfuseWritable");

/** `a, b, c or d`. */
const orList = (keys: readonly string[]): string =>
  keys.length < 2 ? keys.join("") : `${keys.slice(0, -1).join(", ")} or ${keys[keys.length - 1]}`;

/** `; also unknown: a, b` for the keys that belong to neither form, so one answer names every mistake. */
function alsoUnknown(keys: readonly string[], known: readonly string[]): string {
  const unknown = keys.filter((key) => !known.includes(key));
  return unknown.length > 0 ? `; also unknown: ${unknown.join(", ")}` : "";
}

export const BoardIdSelectorSchema = z
  .strictObject(
    {
      boardId: BoardIdSchema,
      allowEfuseWritable,
    },
    {
      error: (issue) =>
        issue.code === "unrecognized_keys" && issue.keys.some((key) => ATTRIBUTE_KEYS.includes(key))
          ? `boardId cannot be combined with ${orList(ATTRIBUTE_KEYS)}${alsoUnknown(issue.keys, ATTRIBUTE_KEYS)}.`
          : undefined,
    },
  )
  .meta({ id: "BoardIdSelector", description: "Selects exactly one board, regardless of its tags." });

export const AttributeSelectorSchema = z
  .strictObject(
    {
      ...attributeShape,
      // Only in requests: a response or a backup keeps whatever chip name it carries. An uppercase name already failed
      // ChipSchema, whose message gives the name to use.
      chip: ChipSchema.refine((chip) => chip !== chip.toLowerCase() || (espChipName(chip) ?? chip) === chip, {
        error: (issue) => `Not a chip: write ${String(issue.input)} as ${espChipName(String(issue.input))}.`,
      }).optional(),
      tags: z
        .array(TagSchema)
        .refine((tags) => new Set(tags).size === tags.length, "tags must not repeat.")
        .optional()
        .describe("The board must carry every tag listed, each once."),
    },
    {
      // A boardId key means the boardId form; when that form refused the value, say what a board ID is rather
      // than "Unrecognized key". Kept out of the shape, so the JSON Schema shows no boardId field here.
      error: (issue) =>
        issue.code === "unrecognized_keys" && issue.keys.includes("boardId")
          ? `boardId must be a board ID such as c6-a1b2c3, or left out${alsoUnknown(issue.keys, ["boardId"])}.`
          : undefined,
    },
  )
  .meta({
    id: "AttributeSelector",
    description: "Selects any board whose family, chip, tags, and interfaces match. Omitted fields match anything.",
  });

/**
 * When one form fails on a value and the other on its shape, zod reports the issues of the form that failed on a
 * value, with their paths. When both fail on a value, it reports the union as one issue, "Invalid input", which
 * tells an agent nothing; this message then lists every issue of the form the input aims at (the boardId form
 * when its `boardId` is set), each with its field in front and joined with `; `, e.g.
 * `boardId: Not a board ID: …; boardId cannot be combined with family, chip, tags or interface; also unknown:
 * color.` The issue still carries every form's issues in `errors`.
 */
function selectorUnionError(issue: z.core.$ZodRawIssue): string | undefined {
  if (issue.code !== "invalid_union") return undefined;
  const input = issue.input;
  const aimsAtBoardId =
    typeof input === "object" && input !== null && (input as { boardId?: unknown }).boardId !== undefined;
  const branch = aimsAtBoardId ? 0 : 1;
  const issues = issue.errors[branch] ?? [];
  if (issues.length === 0) return undefined;
  // Every issue of that form, each with its field in front, so one answer names every mistake.
  const parts = issues.map((each) => {
    const message = each.message.replace(/\.$/, "");
    return each.path.length > 0 ? `${each.path.join(".")}: ${message}` : message;
  });
  return `${parts.join("; ")}.`;
}

export const SelectorSchema = z
  .union([BoardIdSelectorSchema, AttributeSelectorSchema], { error: selectorUnionError })
  .meta({ id: "Selector", description: "A boardId, or {family, chip, tags, interface, allowEfuseWritable}." });
export type Selector = z.infer<typeof SelectorSchema>;
export type BoardIdSelector = z.infer<typeof BoardIdSelectorSchema>;
export type AttributeSelector = z.infer<typeof AttributeSelectorSchema>;

/**
 * A selector inside a response (a lease item, a ticket). Unlike SelectorSchema it keeps fields it does not know
 * (`.loose()`), so a selector that a newer server wrote reads with its full meaning and can be shown or
 * sent back unchanged; dropping a narrowing field would turn it into a wider selector, `{}` into "any board".
 * A client never matches boards against it itself: the server does.
 */
export const SelectorInResponseSchema = z
  .union([
    BoardIdSelectorSchema.loose(),
    // The board ID format is closed, like an enum: changing it raises MIN_CLIENT_VERSION, so every response
    // checks IDs with BoardIdSchema. A boardId the first form refuses anyway is kept here as an unknown field,
    // not dropped, so the selector never widens. Built without the refine on repeated tags: requests refuse
    // them, but a response written by another version must still parse.
    z.looseObject(attributeShape),
  ])
  .meta({ id: "SelectorInResponse" });
export type SelectorInResponse = z.infer<typeof SelectorInResponseSchema>;

/**
 * True for the boardId form. It tests the value, not the key: SelectorSchema refuses `boardId: undefined`, but a
 * selector built in code and never validated (e.g. `{ boardId: flags.board, chip: flags.chip }`) may carry it,
 * and that is no boardId.
 */
export function isBoardIdSelector(selector: Selector): selector is BoardIdSelector {
  return typeof (selector as { boardId?: unknown }).boardId === "string";
}

/** The part of a board that matching reads. A full `Board` satisfies it, and so do the server's own records. */
export interface MatchableBoard {
  readonly id: string;
  readonly family: string;
  readonly chip: string | null;
  readonly tags: readonly string[];
  readonly interfaces: readonly { readonly type: InterfaceType }[];
  readonly capabilities: { readonly efuse_writable: boolean };
}

export const SelectorMismatchSchema = z
  .discriminatedUnion("field", [
    z.object({ field: z.literal("boardId"), wanted: z.string(), actual: z.string() }),
    z.object({ field: z.literal("family"), wanted: z.string(), actual: z.string() }),
    z.object({ field: z.literal("chip"), wanted: z.string(), actual: z.string().nullable() }),
    z.object({ field: z.literal("tags"), missing: z.array(z.string()) }),
    z.object({
      field: z.literal("interface"),
      wanted: InterfaceTypeSchema,
      actual: z.array(InterfaceTypeSchema),
    }),
    z.object({ field: z.literal("efuse_writable") }),
  ])
  .meta({ id: "SelectorMismatch" });
export type SelectorMismatch = z.infer<typeof SelectorMismatchSchema>;

/** Every reason the selector does not match the board; empty when it matches. */
export function selectorMismatches(selector: Selector, board: MatchableBoard): SelectorMismatch[] {
  const mismatches: SelectorMismatch[] = [];
  if (isBoardIdSelector(selector)) {
    if (selector.boardId !== board.id)
      mismatches.push({ field: "boardId", wanted: selector.boardId, actual: board.id });
  } else {
    if (selector.family === undefined && board.family === SIM_FAMILY)
      mismatches.push({ field: "family", wanted: "physical", actual: SIM_FAMILY });
    if (selector.family !== undefined && selector.family !== board.family) {
      mismatches.push({ field: "family", wanted: selector.family, actual: board.family });
    }
    if (selector.chip !== undefined && selector.chip !== board.chip) {
      mismatches.push({ field: "chip", wanted: selector.chip, actual: board.chip });
    }
    // A Set, so a selector built in code rather than parsed by SelectorSchema still reports a missing tag once.
    const missing = [...new Set(selector.tags ?? [])].filter((tag) => !board.tags.includes(tag));
    if (missing.length > 0) mismatches.push({ field: "tags", missing });
    if (selector.interface !== undefined && !board.interfaces.some((i) => i.type === selector.interface)) {
      mismatches.push({ field: "interface", wanted: selector.interface, actual: board.interfaces.map((i) => i.type) });
    }
  }
  if (board.capabilities.efuse_writable && selector.allowEfuseWritable !== true) {
    mismatches.push({ field: "efuse_writable" });
  }
  return mismatches;
}

export function matchesSelector(selector: Selector, board: MatchableBoard): boolean {
  return selectorMismatches(selector, board).length === 0;
}

/** A board that matches the selector but cannot be leased now, so no request waits for it (plan KTD12). */
export const UnavailableBoardSchema = z
  .object({
    boardId: z.string(),
    status: BoardStatusSchema,
    unavailableReason: UnavailableReasonSchema.nullable().describe(
      "Why the board cannot be leased now, as `GET /boards` has it; null for an `unidentified` board.",
    ),
    lastSeenAt: TimestampSchema.nullable().describe(
      "When the farm last saw an `offline` board; null in other statuses.",
    ),
  })
  .meta({ id: "UnavailableBoard" });
export type UnavailableBoard = z.infer<typeof UnavailableBoardSchema>;

/**
 * `details` of a `no_matching_board` error: what the boards that can be leased offer, the boards that came closest (plan R22, AE3), and the
 * boards that match but cannot be leased now.
 */
export const NoMatchingBoardDetailsSchema = z
  .object({
    available: z.object({
      families: z.array(z.string()),
      chips: z.array(z.string()),
      tags: z.array(z.string()),
      interfaces: z.array(InterfaceTypeSchema),
    }),
    nearMisses: z.array(z.object({ boardId: z.string(), mismatches: z.array(SelectorMismatchSchema) })),
    unavailable: z
      .array(UnavailableBoardSchema)
      .optional()
      .describe(
        "Up to 3 boards that match the selector but are offline, in error, tainted, disabled, unreachable, held or " +
          "excluded from the pool, so no request waits for them; an older server leaves it out.",
      ),
    unavailableMore: z
      .int()
      .nonnegative()
      .optional()
      .describe("How many more such boards there are than `unavailable` lists; an older server leaves it out."),
  })
  .meta({ id: "NoMatchingBoardDetails" });
export type NoMatchingBoardDetails = z.infer<typeof NoMatchingBoardDetailsSchema>;

/**
 * Builds the `no_matching_board` details from the boards the server considers matchable: the sorted, distinct
 * families, chips, tags, and interfaces among them, and up to `limit` boards with the fewest mismatches.
 * `available` leaves out `efuse_writable` boards unless the selector allows them, because naming their chip or
 * tags would still not match; they can still appear in `nearMisses`, with an `efuse_writable` mismatch.
 */
export function noMatchingBoardDetails(
  selector: Selector,
  boards: readonly MatchableBoard[],
  limit = 3,
): NoMatchingBoardDetails {
  const distinct = <T extends string>(values: Iterable<T>): T[] => [...new Set(values)].sort(compareCodeUnits);
  const nearMisses = boards
    .map((board) => ({ boardId: board.id, mismatches: selectorMismatches(selector, board) }))
    // For a boardId selector, every other board is unrelated, whatever else it lacks; listing it would suggest a
    // random board (perhaps an efuse_writable one) and could push the named board out of the limit.
    .filter((miss) => miss.mismatches.length > 0 && !miss.mismatches.some((m) => m.field === "boardId"))
    .sort((a, b) => a.mismatches.length - b.mismatches.length || compareCodeUnits(a.boardId, b.boardId))
    .slice(0, limit);
  const usable = boards.filter((b) => !b.capabilities.efuse_writable || selector.allowEfuseWritable === true);
  return {
    available: {
      families: distinct(usable.map((b) => b.family)),
      chips: distinct(usable.flatMap((b) => (b.chip === null ? [] : [b.chip]))),
      tags: distinct(usable.flatMap((b) => b.tags)),
      interfaces: distinct(usable.flatMap((b) => b.interfaces.map((i) => i.type))),
    },
    nearMisses,
  };
}
