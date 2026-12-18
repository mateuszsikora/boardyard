// Board identity (plan U6, R2, KTD4): board IDs from fingerprints, strong and weak fingerprints, the USB serials
// that are not unique, the rules the board registry applies when an interface goes away or a board comes back, and
// what the cleanup after a lease does for a board's family. Pure, so the rules are tested without a registry.
// Documented in docs/features/boards-technical.md.

import { createHash } from "node:crypto";
import {
  type BoardStatus,
  type CleanupSetting,
  type Fingerprint,
  type Hardware,
  type InterfaceType,
  SIM_FAMILY,
} from "@boardyard/shared";
import type { SerialDevice } from "../devices/topology.ts";
import type { ProbeResult } from "../drivers/contract.ts";

/** How long a removed interface may take to come back in its slot before it counts as removed (plan KTD4). */
export const REENUMERATION_GRACE_MS = 10_000;

/** Interfaces that disappear when the chip resets, because the chip itself is the USB device (plan KTD4). */
export const NATIVE_INTERFACES: ReadonlySet<InterfaceType> = new Set<InterfaceType>(["usb-serial-jtag", "usb-cdc"]);

/** The family of boards that no driver identified (docs/spec.md, "Drivers"). */
export const GENERIC_SERIAL = "generic-serial";

/**
 * What the cleanup pipeline (cleanup/pipeline.ts, `#clean`) will do after the board's lease, as `Board.cleanup` and
 * the `board.settings` event show it: an esp or simulated board gets its `cleanup` setting (`setting`, the default
 * for a board without a settings row), a generic-serial board no cleanup, and any other family only a reset and a
 * probe (`#other`). A family whose cleanup comes to follow the setting belongs with esp here.
 */
export function cleanupOf(family: string, setting: CleanupSetting): CleanupSetting | null {
  if (family === GENERIC_SERIAL) return null;
  if (family === "esp" || family === SIM_FAMILY) return setting;
  return "reset";
}

/**
 * USB serial numbers that many devices share, so they identify nothing: CP210x bridges often report `0001`, and
 * cheap adapters a run of zeros or digits. Compared case-insensitively after trimming.
 */
export const JUNK_SERIALS: ReadonlySet<string> = new Set([
  "0001",
  "0123456789",
  "1234",
  "123456",
  "12345678",
  "123456789",
  "1234567890",
]);

/** Serials shorter than this are too short to be unique. */
const MIN_SERIAL_LENGTH = 4;

/**
 * Whether a USB serial can tell a device from all others: not missing, at least four characters, not one character
 * repeated (`0000`, `FFFFFFFF`), and not in JUNK_SERIALS.
 */
export function isUniqueSerial(serial: string | null): serial is string {
  if (serial === null) return false;
  const value = serial.trim().toLowerCase();
  if (value.length < MIN_SERIAL_LENGTH) return false;
  if (/^(.)\1*$/.test(value)) return false;
  return !JUNK_SERIALS.has(value);
}

/** A MAC as boardyard stores it, `7c:df:a1:e0:12:34`, from 12 hex digits with or without `:` or `-`; else null. */
export function normalizeMac(text: string | null): string | null {
  if (text === null) return null;
  const hex = text.trim().toLowerCase().replace(/[:-]/g, "");
  if (!/^[0-9a-f]{12}$/.test(hex)) return null;
  return hex.match(/../g)?.join(":") ?? null;
}

/** A strong fingerprint (MAC, unique USB serial) roams across slots; a `slot` one is bound to its slot. */
export function isStrong(fingerprint: Fingerprint): boolean {
  return fingerprint.kind !== "slot";
}

/**
 * The fingerprint of a device that only its USB descriptors identify (a generic-serial board): its USB serial when
 * that is unique, `usb-serial` `<vid>:<pid>:<serial>`, else its slot, `slot` `<slot>:<vid>:<pid>`, so two such
 * boards in two slots are two boards and one moved to another slot is a new board. A second serial interface of
 * the same USB device (interface number 2 of a CP2105) adds `:<interface number>`, so it is a board of its own.
 */
export function descriptorFingerprint(device: SerialDevice): Fingerprint {
  const suffix = device.interfaceNumber === 0 ? "" : `:${device.interfaceNumber}`;
  if (isUniqueSerial(device.serial)) {
    return { kind: "usb-serial", value: `${device.vid}:${device.pid}:${device.serial.trim()}${suffix}` };
  }
  return { kind: "slot", value: `${device.slot}:${device.vid}:${device.pid}${suffix}` };
}

/**
 * The short chip of a board ID: `esp32` stays, any other `esp32<x>` becomes `<x>` (`s3`, `c3`, `c6`), a board
 * without a chip uses its family with everything but letters and digits removed, and generic-serial is `serial`
 * (plan KTD4).
 */
export function shortChip(family: string, chip: string | null): string {
  if (family === GENERIC_SERIAL) return "serial";
  if (chip === null) return family.replace(/[^a-z0-9]/g, "") || "board";
  const clean = chip.replace(/[^a-z0-9]/g, "");
  if (clean.startsWith("esp32") && clean.length > "esp32".length) return clean.slice("esp32".length);
  return clean || "board";
}

/**
 * The board ID of a fingerprint: `<short chip>-<the first 6 hex digits of the SHA-256 of "<kind>:<value>">`, for
 * example `c6-a1b2c3` (plan KTD4). The same fingerprint always gives the same ID. `attempt` > 0 hashes
 * `<kind>:<value>#<attempt>` instead, for the rare fingerprint whose ID another fingerprint already has.
 */
export function boardIdFor(family: string, chip: string | null, fingerprint: Fingerprint, attempt = 0): string {
  const input = `${fingerprint.kind}:${fingerprint.value}${attempt === 0 ? "" : `#${attempt}`}`;
  return `${shortChip(family, chip)}-${createHash("sha256").update(input).digest("hex").slice(0, 6)}`;
}

/**
 * Whether the removal of an interface waits REENUMERATION_GRACE_MS before it counts (plan KTD4): while a driver
 * operation runs on the board (a probe, an eFuse read, a flash, all of which reset it), and while the board is
 * leased and the interface is native USB, which can go away when the chip resets: firmware with its own USB stack
 * does, while USB-Serial/JTAG kept its port through esptool's resets on a Raspberry Pi 4.
 */
export function removalWaits(options: { interfaceType: InterfaceType; leased: boolean; operation: boolean }): boolean {
  return options.operation || (options.leased && NATIVE_INTERFACES.has(options.interfaceType));
}

/**
 * The status of a board whose first interface comes back, or that a probe identified again: a `tainted` board stays
 * `tainted` (only the owner clears it), a board with an active lease (a manual hold, or a lease restart recovery
 * kept) is `leased`, a generic-serial board is `unidentified`, and any other is `free`. The lease engine turns
 * `free` and `unidentified` into `cleaning` for a board with `needs_cleanup` (plan KTD20).
 */
export function returningStatus(options: { status: BoardStatus; family: string; leased: boolean }): BoardStatus {
  if (options.status === "tainted") return "tainted";
  if (options.leased) return options.status === "power_cycling" ? "power_cycling" : "leased";
  return options.family === GENERIC_SERIAL ? "unidentified" : "free";
}

/** The `hardware` column of a probed board: what the probe read, stamped with when it was stored; null without. */
export function hardwareOf(result: ProbeResult, now: Date): Hardware | null {
  return result.hardware === null ? null : { ...result.hardware, probedAt: now.toISOString() };
}
