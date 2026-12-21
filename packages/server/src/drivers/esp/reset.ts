// How the esp driver resets a board and puts it into its ROM bootloader (plan U7), per interface: the `--before`
// and `--after` choices it gives esptool. A UART bridge (CP2102, CH340) wires DTR and RTS to the chip's EN and
// GPIO0 (BOOT) through the DevKit's auto-reset circuit; Espressif's USB-Serial/JTAG (ESP32-S3, -C3, -C6) maps the
// same two lines onto the chip's reset and boot strap inside the chip; esptool knows both sequences. Documented in
// docs/features/boards-technical.md.

import type { InterfaceType } from "@boardyard/shared";
import type { LineState } from "../../serial/transport.ts";
import type { LineStep, ResetKind } from "../contract.ts";
import type { AfterReset, BeforeReset, EsptoolInvocation } from "./esptool.ts";

export type { ResetKind } from "../contract.ts";

/** How esptool resets a chip behind one kind of interface. */
export type ResetStrategy = {
  /** Into the ROM bootloader, before esptool connects. */
  before: BeforeReset;
  /** Out of the bootloader into the firmware in flash. */
  hardReset: Extract<AfterReset, "hard-reset" | "watchdog-reset">;
};

/**
 * The reset of each interface type: `default-reset` (esptool's DTR/RTS sequences of a DevKit's auto-reset circuit)
 * and an RTS pulse after a UART bridge; `usb-reset` (the USB-Serial/JTAG sequence, which esptool would otherwise
 * pick only when it recognises the port's USB ID) and an RTS pulse on USB-Serial/JTAG; and on any other native USB
 * port (`usb-cdc`: the ROM's USB-OTG port, or firmware with its own USB stack), `default-reset` and a watchdog
 * reset, since RTS reaches no reset line there.
 */
export function resetStrategy(interfaceType: InterfaceType): ResetStrategy {
  switch (interfaceType) {
    case "uart":
      return { before: "default-reset", hardReset: "hard-reset" };
    case "usb-serial-jtag":
      return { before: "usb-reset", hardReset: "hard-reset" };
    case "usb-cdc":
      return { before: "default-reset", hardReset: "watchdog-reset" };
  }
}

/**
 * The esptool run that resets a board. esptool has no command that only resets, so both kinds connect through
 * the ROM bootloader and read the chip ID without the flasher stub (`--no-stub chip-id`, about a second): `run`
 * then resets the chip into its firmware, and `bootloader` leaves it in the bootloader (`--after no-reset`), where
 * esptool or the agent's tools can connect without resetting it again.
 */
export function resetInvocation(kind: ResetKind, port: string, interfaceType: InterfaceType): EsptoolInvocation {
  const strategy = resetStrategy(interfaceType);
  return {
    port,
    before: strategy.before,
    after: kind === "run" ? strategy.hardReset : "no-reset",
    stub: false,
    command: "chip-id",
  };
}

/**
 * The DTR/RTS sequences of esptool 5 (`esptool/reset.py`), for a server that resets a board on a port it keeps
 * open (plan U13), so the session log records the board's first bytes after the reset. On a UART bridge the
 * DevKit auto-reset circuit makes RTS pull EN low and DTR pull GPIO0 low: `run` is esptool's hard reset (EN low for
 * 100 ms), `bootloader` its classic reset (EN low, then released with GPIO0 held low for 50 ms). On
 * USB-Serial/JTAG, `run` is esptool's hard reset for a chip on its internal USB (RTS asserted for 200 ms, then a
 * 200 ms wait after the release): the controller restarts the chip and stays on the bus, so the port that sent the
 * sequence reads the ROM's and the firmware's first lines (#167). Its `bootloader` stays an esptool run, and so
 * does every reset on `usb-cdc`, where no line reaches a reset: null there.
 */
export function resetLines(interfaceType: InterfaceType, kind: ResetKind): readonly LineStep[] | null {
  if (interfaceType === "usb-serial-jtag" && kind === "run") {
    // esptool waits 200 ms after the release too, before it sends anything else to the controller.
    return [
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ];
  }
  if (interfaceType !== "uart") return null;
  return kind === "run"
    ? [
        { dtr: false, rts: true, ms: 100 },
        { dtr: false, rts: false, ms: 0 },
      ]
    : [
        { dtr: false, rts: true, ms: 100 },
        { dtr: true, rts: false, ms: 50 },
        { dtr: false, rts: false, ms: 0 },
      ];
}

/** Both lines released: EN and GPIO0 high, the chip runs, on every ESP auto-reset circuit. */
export const RUN_LINES: LineState = { dtr: false, rts: false };

/**
 * The lines the server sets right after it opens an interface (`Driver.openLines`): both released on a UART bridge.
 * Opening a tty asserts DTR and RTS, which the DevKit's two cross-coupled transistors ignore (both asserted leaves
 * EN and GPIO0 high), but a board whose bridge pulls EN low on RTS alone (an ESP32-S3 clone with a CH340, #86)
 * stays in reset until they are released. Null on native USB: USB-Serial/JTAG gets no raw line change (plan KTD9),
 * and on `usb-cdc` the lines belong to the agent's firmware (Arduino waits for DTR).
 */
export function openLines(interfaceType: InterfaceType): LineState | null {
  return interfaceType === "uart" ? { ...RUN_LINES } : null;
}
