// The generic-serial driver (docs/spec.md, "Drivers"; plan U6, R4): any tty no other driver identifies, and the
// fallback for a device whose probe failed. It identifies nothing and never opens the port: the fingerprint comes
// from the USB descriptors (descriptorFingerprint), and its boards offer serial access only, as `unidentified`
// boards that only generic-serial selectors get (plan KTD12). Documented in docs/features/boards-technical.md.

import { BoardyardError, type CapabilityName } from "@boardyard/shared";
import { descriptorFingerprint, GENERIC_SERIAL } from "../boards/identity.ts";
import type { Driver } from "./contract.ts";

const missing = (capability: CapabilityName, what: string) =>
  Promise.reject(
    new BoardyardError("capability_missing", {
      message: `A generic-serial board cannot ${what}.`,
      details: { capability },
    }),
  );

export const genericSerialDriver: Driver = {
  family: GENERIC_SERIAL,
  capabilities: { reset: false, bootloader: false, flash: false, power_cycle: "none" },
  match: () => true,
  fingerprintOf: (device) => descriptorFingerprint(device),
  probe: async ({ device }) => ({
    family: GENERIC_SERIAL,
    chip: null,
    fingerprint: descriptorFingerprint(device),
    flashSize: null,
    hardware: null,
  }),
  reset: () => missing("reset", "be reset"),
  enterBootloader: () => missing("bootloader", "enter a bootloader"),
  flash: () => missing("flash", "be flashed"),
};
