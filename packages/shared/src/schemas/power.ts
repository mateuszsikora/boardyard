// Slot power and power actions (docs/spec.md, "Power and power cycle"; plan KTD14).

import { z } from "zod";
import { BoardIdSchema, BoardParamSchema, OperationIdSchema } from "./common.ts";
import {
  CAPTURE_RULES,
  type CaptureOptions,
  CaptureSchema,
  captureShape,
  LogCursorSchema,
  refineCaptureOptions,
} from "./log.ts";

/** Power backend of a slot. v1 ships `none` and `fake`; `uhubctl` comes after 1.0. */
export const PowerBackendSchema = z.enum(["none", "fake", "uhubctl"]);
export type PowerBackend = z.infer<typeof PowerBackendSchema>;

/** Result of the power verification test for a slot (docs/spec.md, "Automatic power verification"). */
export const PowerVerdictSchema = z.enum(["unverified", "none", "per-port", "ganged"]);
export type PowerVerdict = z.infer<typeof PowerVerdictSchema>;

/** Whether VBUS is on. `unknown` when the backend cannot tell (always the case for `none`). */
export const PowerStateSchema = z.enum(["on", "off", "unknown"]);
export type PowerState = z.infer<typeof PowerStateSchema>;

export const SlotPowerSchema = z
  .object({
    backend: PowerBackendSchema,
    verdict: PowerVerdictSchema,
    state: PowerStateSchema,
  })
  .meta({ id: "SlotPower", description: "Power backend, verification verdict, and current state of a slot." });
export type SlotPower = z.infer<typeof SlotPowerSchema>;

export const PowerActionSchema = z.enum(["off", "on", "cycle"]);
export type PowerAction = z.infer<typeof PowerActionSchema>;

/** Why `off` takes no capture; `refinePowerRequest` and `by power` say it after naming the field or the flag. */
export const POWER_OFF_CAPTURE = "the board does not boot. Capture with on or cycle.";

/**
 * Why a power action takes no timed baud switch: the action takes a varying time (the power off, the board's return,
 * the check of its MAC), and a switch timed from its start would fall inside it. A switch on a pattern works.
 */
export const POWER_TIMED_SWITCH = "a power action takes a varying time, so switch on what the board prints instead";

/**
 * The capture rules of `refineCaptureOptions`, and two of power's own: `off` takes no capture, since the board does
 * not boot, and no capture takes `baudSwitchAfter` (POWER_TIMED_SWITCH).
 */
export function refinePowerRequest(request: CaptureOptions & { action?: unknown }, ctx: z.RefinementCtx): void {
  refineCaptureOptions(request, ctx);
  if (request.action === "off" && request.capture !== undefined) {
    ctx.addIssue({ code: "custom", message: `off takes no capture: ${POWER_OFF_CAPTURE}`, path: ["capture"] });
  }
  if (request.baudSwitchAfter !== undefined) {
    ctx.addIssue({
      code: "custom",
      message: `A power action takes no baudSwitchAfter: ${POWER_TIMED_SWITCH} with baudSwitchPattern.`,
      path: ["baudSwitchAfter"],
    });
  }
}

const POWER_CAPTURE_FIELDS = captureShape("json");

/** Body of `POST /leases/:id/power`, optionally with a capture of the boot after `on` or `cycle`. */
export const PowerRequestSchema = z
  .strictObject({
    action: PowerActionSchema,
    board: BoardParamSchema,
    ...POWER_CAPTURE_FIELDS,
    // Accepted, so that the refusal names it and says why, rather than calling it an unknown key.
    baudSwitchAfter: POWER_CAPTURE_FIELDS.baudSwitchAfter.describe(
      "Not taken by a power action, which is refused with it: switch on baudSwitchPattern instead.",
    ),
  })
  .superRefine(refinePowerRequest, CAPTURE_RULES)
  .meta({ id: "PowerRequest" });
export type PowerRequest = z.infer<typeof PowerRequestSchema>;

/** Response of `POST /leases/:id/power`. */
export const PowerResultSchema = z
  .object({
    boardId: BoardIdSchema,
    action: PowerActionSchema,
    emulated: z.boolean().describe("True when the slot cannot cut VBUS and `cycle` was done as an RTS reset."),
    state: PowerStateSchema,
    operationId: OperationIdSchema,
    logCursor: LogCursorSchema.describe("Log position at the start of the action."),
    capture: CaptureSchema.nullable().describe("The board's output from the start of the action, when asked for."),
  })
  .meta({ id: "PowerResult" });
export type PowerResult = z.infer<typeof PowerResultSchema>;
