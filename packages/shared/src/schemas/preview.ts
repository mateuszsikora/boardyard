// The frames of `WS /api/v1/boards/:id/preview` (plan U25, R26, KTD10): the owner's read-only serial preview of a
// board, fed from the lease's logical port while the board is leased and from the board's console otherwise. The
// server sends them as JSON text frames and reads nothing back. Documented in docs/features/api-technical.md.

import { z } from "zod";
import { TimestampSchema } from "./common.ts";

/**
 * Where the preview's bytes come from now: `lease`, the logical port of the board's lease (the bytes its tunnel
 * and session log get); `console`, the board's port, which the server opened for the preview while no lease,
 * cleanup or check needs it; `none`, nowhere for the `reason` given.
 */
export const PreviewSourceSchema = z.enum(["lease", "console", "none"]);
export type PreviewSource = z.infer<typeof PreviewSourceSchema>;

/**
 * Why a preview has no source: `absent`, the board is not plugged in; `unreachable`, the board does not answer on
 * its port; `powered_off`, its slot is off; `busy`, a cleanup, a probe, a power cycle, a check or identify holds
 * the port; `simulated`, a simulated board's simulator runs only during a lease or a cleanup; `blinking`, the board
 * blinks for identify, and opening its port could restart it and end the blink.
 */
export const PreviewWaitReasonSchema = z.enum([
  "absent",
  "unreachable",
  "powered_off",
  "busy",
  "simulated",
  "blinking",
]);
export type PreviewWaitReason = z.infer<typeof PreviewWaitReasonSchema>;

/** One frame: the source changed, or bytes from the board, decoded as UTF-8, stamped with the server's clock. */
export const PreviewFrameSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("source"),
      source: PreviewSourceSchema,
      reason: PreviewWaitReasonSchema.nullable().describe("Why there is no source; null unless source is none."),
    }),
    z.object({
      type: z.literal("data"),
      at: TimestampSchema.describe("When the server read the bytes, from the RPi clock."),
      text: z.string().describe("The board's bytes as UTF-8; bytes that are not UTF-8 become U+FFFD."),
    }),
  ])
  .meta({ id: "PreviewFrame" });
export type PreviewFrame = z.infer<typeof PreviewFrameSchema>;
