import type { ResetKind } from "../drivers/esp/reset.ts";
import type { LineState } from "../serial/transport.ts";
import type { SerialEndpoint } from "./endpoint.ts";

/** Hold the EN-low edge until the release shows whether IO0 is strapped.
 * esptool changes the two lines separately, passing through both asserted. */
export class EspResetDetector {
  #armed = false;

  change({ dtr, rts }: LineState): ResetKind | "hold" | "pass" {
    if (rts && !dtr) this.#armed = true;
    if (!this.#armed) return "pass";
    if (rts) return "hold";
    this.#armed = false;
    return dtr ? "bootloader" : "run";
  }
}

type LineControlOptions = {
  esp: boolean;
  active(): boolean;
  signal: AbortSignal;
  reset(kind: ResetKind): Promise<unknown>;
  failed(): void;
};

/** RFC2217 SET-CONTROL values for a lease item, including line queries. */
export function lineControl(port: SerialEndpoint, initial: LineState, options: LineControlOptions) {
  let resetting = false;
  let held: ReturnType<typeof setTimeout> | undefined;
  let detector = new EspResetDetector();
  let lines = initial;
  options.signal.addEventListener("abort", () => clearTimeout(held), { once: true });
  return (value: number) => {
    if (value <= 3 || value === 17 || value === 19) return 1; // outbound flow control off
    if (value >= 13 && value <= 18) return 14; // inbound flow control off
    if (value >= 4 && value <= 6) return 6; // BREAK off
    if (value === 7) return lines.dtr ? 8 : 9;
    if (value === 10) return lines.rts ? 11 : 12;
    if (![8, 9, 11, 12].includes(value)) return value;
    if (!options.active()) return value;
    const next = value < 10 ? { ...lines, dtr: value === 8 } : { ...lines, rts: value === 11 };
    // esptool releases IO0 while the driver's reset still owns the tty.
    if (resetting) {
      if (port.rememberLines(next)) lines = next;
      return value;
    }
    const detect = options.esp && port.device.interfaceType !== "usb-cdc";
    const action = detect ? detector.change(next) : "pass";
    clearTimeout(held);
    if (port.setLines(next, action === "pass")) {
      lines = next;
      // A sustained UART level outside a reset pulse must eventually reach the pins.
      if (action === "hold" && port.device.interfaceType === "uart") {
        held = setTimeout(() => {
          detector = new EspResetDetector();
          if (options.active() && port.device.interfaceType === "uart") {
            try {
              port.setLines(lines);
            } catch {
              options.failed();
            }
          }
        }, 1000);
      }
      if (action === "bootloader" || action === "run") {
        resetting = true;
        void options
          .reset(action)
          .then(() => {
            // A reset on the open port leaves its last step's levels; the ones the agent set meanwhile win.
            if (options.active() && !options.signal.aborted) port.setLines(lines);
          })
          .catch(() => {
            if (!options.signal.aborted) options.failed();
          })
          .finally(() => {
            resetting = false;
          });
      }
    }
    return value;
  };
}
