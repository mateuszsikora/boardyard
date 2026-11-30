// How the esp driver resets a board and puts it into its ROM bootloader (plan U7), per interface: the `--before`
// and `--after` choices it gives esptool. A UART bridge (CP2102, CH340) wires DTR and RTS to the chip's EN and
// GPIO0 (BOOT) through the DevKit's auto-reset circuit; Espressif's USB-Serial/JTAG (ESP32-S3, -C3, -C6) maps the
// same two lines onto the chip's reset and boot strap inside the chip; esptool knows both sequences. Documented in
// docs/features/boards-technical.md.

import type { InterfaceType } from "@boardyard/shared";
import type { AfterReset, BeforeReset, EsptoolInvocation } from "./esptool.ts";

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

/** `run`: restart into the firmware in flash; `bootloader`: stop in the ROM bootloader (download mode). */
export type ResetKind = "run" | "bootloader";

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
