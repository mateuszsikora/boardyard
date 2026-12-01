// Simulated ESP boards (plan U36). See docs/features/sim-boards-technical.md.

import type { LineState } from "../../serial/transport.ts";
import { EspResetDetector } from "../../tunnel/esp-reset-detector.ts";

// GPIO_STRAP_REG sampled by the respective ROMs (download, SPI flash boot).
const straps = {
  esp32: [0x03, 0x13],
  esp32s3: [0x07, 0x0f],
  esp32c3: [0x04, 0x0f],
  esp32c6: [0x04, 0x0f],
} as const;
export type SimChip = keyof typeof straps;

export function autoReset(chip: SimChip, send: (frame: { t: string; v?: number }) => void) {
  const detector = new EspResetDetector();
  return (lines: LineState) => {
    const reset = detector.change(lines);
    if (reset === "run" || reset === "bootloader") {
      send({ t: "strap", v: straps[chip][reset === "run" ? 1 : 0] });
      send({ t: "reset" });
      return reset;
    }
    return undefined;
  };
}
