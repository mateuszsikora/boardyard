// The idle firmware images cleanup flashes (plan U14, U15): one merged file per chip, `boardyard-idle-<chip>.bin`,
// written at 0x0 (docs/decisions/firmware.md), read from the directory BOARDYARD_IDLE_FIRMWARE_DIR names.
// Documented in docs/features/cleanup-technical.md.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** The chips the idle firmware is built for (firmware/idle/build.sh). */
export const IDLE_CHIPS: readonly string[] = ["esp32", "esp32s3", "esp32c3", "esp32c6"];

/** The file name of a chip's merged image in the firmware directory. */
export const idleImageName = (chip: string) => `boardyard-idle-${chip}.bin`;

/** Where cleanup finds the idle images, and whether a board can run them. */
export interface IdleImages {
  /** Whether the idle firmware exists for the chip at all; a board whose chip has none is cleaned by a reset. */
  supports(chip: string | null): boolean;
  /** The chip's merged image, flashed at 0x0. Rejects when the file is missing or empty. */
  image(chip: string): Promise<Uint8Array>;
}

/** The images in `dir`, read once per chip and kept. */
export function idleImagesIn(dir: string): IdleImages {
  const cache = new Map<string, Promise<Uint8Array>>();
  return {
    supports: (chip) => chip !== null && IDLE_CHIPS.includes(chip),
    image(chip) {
      let loaded = cache.get(chip);
      if (loaded === undefined) {
        const file = join(dir, idleImageName(chip));
        loaded = readFile(file).then(
          (data) => {
            if (data.length === 0) throw new Error(`the idle firmware image ${file} is empty`);
            return new Uint8Array(data);
          },
          (error: NodeJS.ErrnoException) => {
            throw new Error(
              error.code === "ENOENT"
                ? `no idle firmware image ${file}; build it with firmware/idle/build.sh or set BOARDYARD_IDLE_FIRMWARE_DIR`
                : `the idle firmware image ${file} could not be read: ${error.message}`,
            );
          },
        );
        // A missing file is looked for again next time, so building the images does not need a restart.
        loaded.catch(() => cache.delete(chip));
        cache.set(chip, loaded);
      }
      return loaded;
    },
  };
}
