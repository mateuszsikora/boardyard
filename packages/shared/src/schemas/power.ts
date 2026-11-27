// Slot power and power actions (docs/spec.md, "Power and power cycle"; plan KTD14).

import { z } from "zod";
import { BoardIdSchema, BoardParamSchema, OperationIdSchema } from "./common.ts";
import { LogCursorSchema } from "./log.ts";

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

/** Body of `POST /leases/:id/power`. */
export const PowerRequestSchema = z
  .strictObject({
    action: PowerActionSchema,
    board: BoardParamSchema,
  })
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
  })
  .meta({ id: "PowerResult" });
export type PowerResult = z.infer<typeof PowerResultSchema>;
