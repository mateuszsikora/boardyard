// The tools of `by mcp` that look at the farm (plan U33, KTD19): list_boards, get_board and get_events. None of them
// names a lease, so none keeps one alive. Documented in docs/features/mcp-user.md.

import {
  BoardDetailSchema,
  BoardIdSchema,
  BoardListSchema,
  EventIdSchema,
  EventListSchema,
  parseEventList,
} from "@boardyard/shared";
import { z } from "zod";
import { defineTool, READ_ONLY, type Tool } from "./tool.ts";

/** Most events get_events returns, and how many without `limit`. */
const MAX_EVENTS = 1000;
const DEFAULT_EVENTS = 100;

export const farmTools: Tool[] = [
  defineTool({
    name: "list_boards",
    description:
      "List the farm's boards: chip, family, slot, interfaces, tags, status, queue length, who holds each and until when, why a board cannot be leased now (unavailableReason), what the cleanup after a lease does (cleanup: full erases the flash and restores the idle firmware, reset leaves your firmware and flash to the next user, null for generic-serial), its capabilities (power_cycle: real is a power-on, emulated at most a reset, none neither), and its hardware (chip model, package, silicon revision, features, crystal, MAC, flash IDs and size). Check it before acquire to pick a selector.",
    input: z.strictObject({}),
    output: BoardListSchema,
    annotations: READ_ONLY,
    run: async (_, { session }) => session.ctx.client.call("listBoards", BoardListSchema),
  }),
  defineTool({
    name: "get_board",
    description:
      "One board in detail: everything list_boards says, plus its health (flash wear, last verify and self-test results), recoverable (false: firmware that changes the USB configuration can lock it out), and its recent lease history.",
    input: z.strictObject({ boardId: BoardIdSchema }),
    output: BoardDetailSchema,
    annotations: READ_ONLY,
    run: async ({ boardId }, { session }) =>
      session.ctx.client.call("getBoard", BoardDetailSchema, { params: { id: boardId } }),
  }),
  defineTool({
    name: "get_events",
    description:
      "The farm events visible to you after the event ID `since` (from the oldest kept when left out), oldest first: ticket grants, lease ends with their reason, power actions, board changes. Pass the returned `cursor` as `since` next time.",
    input: z.strictObject({
      since: EventIdSchema.optional().describe("Return the events after this ID: the cursor of the previous call."),
      limit: z
        .int()
        .positive()
        .max(MAX_EVENTS)
        .default(DEFAULT_EVENTS)
        .describe(`Most events to return, 1 to ${MAX_EVENTS}; ${DEFAULT_EVENTS} by default.`),
    }),
    output: EventListSchema,
    annotations: READ_ONLY,
    run: async (args, { session }) => {
      const raw = await session.ctx.client.call("listEvents", z.unknown(), {
        query: { since: args.since, limit: String(args.limit) },
      });
      // Events of types this version does not know are left out rather than failing the read.
      const { events, cursor } = parseEventList(raw);
      return { events, cursor };
    },
  }),
];
