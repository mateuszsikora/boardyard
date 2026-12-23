// `by power` (plan U17, KTD14): switch a leased board's slot power off or on, or power-cycle it, optionally with a
// capture of the boot. Documented in docs/features/cli-user.md.

import { POWER_OFF_CAPTURE, POWER_TIMED_SWITCH, PowerActionSchema, PowerResultSchema } from "@boardyard/shared";
import { CAPTURE_OPTIONS, captureHelp, captureMs, captureRequest, parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { logText } from "../output.ts";

const HELP = `Usage: by power LEASE off|on|cycle [--board BOARD_ID] [capture] [--json]

Switch the power of the leased board's slot off or on, or cycle it. On a slot that cannot cut its power, cycle
resets the board through RTS instead, and the result says so (emulated). With --capture (on and cycle), the
board's output from the start of the action on is printed, with no monitor to start and stop (--json: the power
result with the capture).

  --board BOARD_ID    The board of a lease that holds several. A lease runs one flash, reset or power
                      action at a time, so switch its boards one after another.

${captureHelp("the power action", false)}
The capture's duration counts from the start of the action, so it includes the time the power is off (2 s on
a cycle) and the wait for the board to come back. On a slot that cuts power, the board's first output after the
power returns is lost, and the farm's check of the board's MAC with esptool resets it again: the capture then
shows the boot after that reset, not the power-on reset (a board on USB-Serial/JTAG is not reset by the check).
on while the power is on switches nothing, so for a fresh boot use cycle, or on after off.
`;

export const powerCommand: Command = {
  name: "power",
  summary: "Power a leased board off, on, or cycle it, optionally with a capture of its boot.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, { ...CAPTURE_OPTIONS, board: { type: "string" } });
    const [leaseId, actionText, ...rest] = parsed.positionals;
    if (leaseId === undefined || actionText === undefined)
      throw usage("by power needs a lease ID and off, on or cycle.");
    if (rest.length > 0) throw usage(`by power takes a lease ID and an action, not also ${rest[0]}.`);
    const action = PowerActionSchema.safeParse(actionText);
    if (!action.success) throw usage(`The power action is off, on or cycle, not ${actionText}.`);
    if (parsed.values["baud-switch-after"] !== undefined)
      throw usage(`by power takes no --baud-switch-after: ${POWER_TIMED_SWITCH} with --baud-switch-pattern.`);
    const capture = captureRequest(parsed.values);
    if (action.data === "off" && capture.capture !== undefined)
      throw usage(`by power off takes no --capture: ${POWER_OFF_CAPTURE}`);
    return {
      globals: parsed.values,
      run: async (ctx) => {
        const result = await ctx.client.call("powerBoard", PowerResultSchema, {
          params: { id: leaseId },
          json: {
            ...capture,
            action: action.data,
            ...(parsed.values.board === undefined ? {} : { board: parsed.values.board }),
          },
          extraAnswerMs: captureMs(capture),
        });
        const emulated = result.emulated
          ? " (emulated: the slot cannot cut power, so the board was reset through RTS)"
          : "";
        ctx.out.note(`Power ${result.action} on ${result.boardId} done${emulated}; power is ${result.state}.`);
        ctx.out.result(result, () => (result.capture === null ? "" : logText(result.capture.log)));
        return 0;
      },
    };
  },
};
