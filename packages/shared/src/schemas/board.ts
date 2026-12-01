// Boards and slots as the API returns them (docs/spec.md, "Board detection and identity"; plan R22, KTD4,
// KTD14, KTD24).

import { z } from "zod";
import {
  BoardIdSchema,
  ChipSchema,
  ESP_CHIPS,
  FamilySchema,
  InterfaceTypeSchema,
  LeaseEndReasonSchema,
  LeaseIdSchema,
  LeaseModeSchema,
  OwnerSchema,
  SecondsSchema,
  SlotIdSchema,
  TagSchema,
  TimestampSchema,
  UsbIdSchema,
} from "./common.ts";
import { SlotPowerSchema } from "./power.ts";

export const BoardStatusSchema = z.enum([
  "free",
  "leased",
  "power_cycling",
  "cleaning",
  "probing",
  "unidentified",
  "error",
  "disabled",
  "powered_off",
  "tainted",
  "unreachable",
  "offline",
]);
export type BoardStatus = z.infer<typeof BoardStatusSchema>;

/** Why a board cannot be granted right now. */
export const UnavailableReasonCodeSchema = z.enum([
  "leased",
  "held",
  "reserved",
  "cleaning",
  "probing",
  "power_cycling",
  "disabled",
  "error",
  "flash_worn",
  "tainted",
  "unreachable",
  "offline",
]);
export type UnavailableReasonCode = z.infer<typeof UnavailableReasonCodeSchema>;

export const UnavailableReasonSchema = z
  .object({
    code: UnavailableReasonCodeSchema,
    message: z.string().describe("For people, e.g. `eFuse changed after a lease`."),
  })
  .meta({ id: "UnavailableReason" });
export type UnavailableReason = z.infer<typeof UnavailableReasonSchema>;

/**
 * What a board can do. `power` is real VBUS control; `power_cycle` is `real` with it, `emulated` on slots that
 * cannot cut VBUS (an RTS reset, plan KTD14), and `none` when the board cannot be reset either.
 * `efuse_writable` is set when the owner turned eFuse protection off; selectors must ask for it explicitly.
 */
export const CapabilitiesSchema = z
  .object({
    serial: z.boolean(),
    reset: z.boolean(),
    bootloader: z.boolean(),
    flash: z.boolean(),
    power: z.boolean(),
    power_cycle: z.enum(["real", "emulated", "none"]),
    jtag: z.boolean(),
    efuse_writable: z.boolean(),
  })
  .meta({ id: "Capabilities" });
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

export const CapabilityNameSchema = CapabilitiesSchema.keyof();
export const CAPABILITY_NAMES = CapabilityNameSchema.options;
export type CapabilityName = z.infer<typeof CapabilityNameSchema>;

export const BoardInterfaceSchema = z
  .object({
    type: InterfaceTypeSchema,
    slot: SlotIdSchema.nullable(),
    vid: UsbIdSchema.nullable(),
    pid: UsbIdSchema.nullable(),
    serial: z.string().nullable().describe("USB serial number, when the device reports one."),
    tty: z.string().nullable().describe("Device node on the server, e.g. /dev/ttyACM0; null while absent."),
    present: z.boolean(),
  })
  .meta({ id: "BoardInterface" });
export type BoardInterface = z.infer<typeof BoardInterfaceSchema>;

/** A strong fingerprint (MAC, unique USB serial) roams across slots; a `slot` fingerprint is bound to its slot. */
export const FingerprintSchema = z
  .object({
    kind: z.enum(["mac", "usb-serial", "slot", "sim-mac"]),
    value: z.string(),
  })
  .meta({ id: "Fingerprint" });
export type Fingerprint = z.infer<typeof FingerprintSchema>;

/** The lease on a board, as other callers see it. */
export const HolderSchema = z
  .object({
    owner: OwnerSchema,
    leaseId: LeaseIdSchema,
    mode: LeaseModeSchema,
    since: TimestampSchema,
    idleExpiresAt: TimestampSchema.nullable(),
    hardExpiresAt: TimestampSchema.nullable(),
    until: TimestampSchema.nullable(),
  })
  .meta({ id: "Holder" });
export type Holder = z.infer<typeof HolderSchema>;

/** Lifetime counters of a board, keyed by its fingerprint (plan KTD24). */
export const OdometerSchema = z
  .object({
    scope: z.enum(["fingerprint", "slot"]).describe("`slot` for weak fingerprints: the history stays with the slot."),
    since: TimestampSchema,
    leases: z.int().nonnegative(),
    leasedSeconds: SecondsSchema,
    poweredSeconds: SecondsSchema,
    flashWrites: z.int().nonnegative(),
    eraseCycles: z.int().nonnegative().describe("Highest erase count of any flash sector."),
    cleanups: z.int().nonnegative(),
    resets: z.int().nonnegative(),
    powerCycles: z.int().nonnegative(),
    failures: z.record(z.string(), z.int().nonnegative()).describe("Failures by kind, e.g. verify, self_test."),
  })
  .meta({ id: "Odometer" });
export type Odometer = z.infer<typeof OdometerSchema>;

const TestResultSchema = z.object({ at: TimestampSchema, ok: z.boolean() });

/** Flash health and odometer (plan R34, KTD24). Wear counts only what the farm itself wrote. */
export const HealthSchema = z
  .object({
    flashWear: z
      .object({
        estimatedPercent: z.number().nonnegative(),
        ratedCycles: z.int().positive(),
        lowerBound: z.literal(true).describe("Writes through the tunnel or by firmware at runtime are not counted."),
      })
      .nullable()
      .describe("Wear caused by the farm (lower bound); null for boards without flash tracking."),
    lastVerify: TestResultSchema.nullable(),
    lastSelfTest: z
      .object({
        at: TimestampSchema,
        flash: z.enum(["ok", "fail"]),
        psram: z.string().nullable().describe("PSRAM size reported by the idle firmware, e.g. 8MB; null without."),
      })
      .nullable(),
    lastDeepTest: TestResultSchema.nullable(),
    odometer: OdometerSchema,
  })
  .meta({ id: "Health" });
export type Health = z.infer<typeof HealthSchema>;

export const BoardSchema = z
  .object({
    id: BoardIdSchema,
    family: FamilySchema,
    chip: ChipSchema.nullable().describe("Null for generic-serial boards."),
    status: BoardStatusSchema,
    unavailableReason: UnavailableReasonSchema.nullable().describe(
      "Why the board cannot be granted now; null if it can.",
    ),
    fingerprint: FingerprintSchema,
    slot: SlotIdSchema.nullable().describe("Slot of the interface the tunnel uses; the last slot while offline."),
    interfaces: z.array(BoardInterfaceSchema),
    recoverable: z.boolean().describe("True when the board has a UART bridge, so firmware cannot lock it out."),
    capabilities: CapabilitiesSchema,
    power: SlotPowerSchema.nullable().describe("Power of the board's slot; null while offline."),
    tags: z.array(TagSchema),
    note: z.string().nullable(),
    flashSize: z.int().positive().nullable().describe("Flash size in bytes, when the probe reports it."),
    holder: HolderSchema.nullable(),
    queueLength: z.int().nonnegative().describe("Waiting tickets whose selector matches this board."),
    health: HealthSchema,
  })
  .meta({ id: "Board" });
export type Board = z.infer<typeof BoardSchema>;

export const BoardLeaseHistoryEntrySchema = z
  .object({
    leaseId: LeaseIdSchema,
    owner: OwnerSchema,
    mode: LeaseModeSchema,
    createdAt: TimestampSchema,
    endedAt: TimestampSchema.nullable(),
    endReason: LeaseEndReasonSchema.nullable(),
  })
  .meta({ id: "BoardLeaseHistoryEntry" });
export type BoardLeaseHistoryEntry = z.infer<typeof BoardLeaseHistoryEntrySchema>;

/** Response of `GET /boards/:id`. */
export const BoardDetailSchema = BoardSchema.extend({
  recentLeases: z.array(BoardLeaseHistoryEntrySchema).describe("Newest first."),
}).meta({ id: "BoardDetail" });
export type BoardDetail = z.infer<typeof BoardDetailSchema>;

/** Response of `GET /boards`. */
export const BoardListSchema = z.object({ boards: z.array(BoardSchema) }).meta({ id: "BoardList" });
export type BoardList = z.infer<typeof BoardListSchema>;

/** A physical hub socket (docs/spec.md, "Concepts"). */
export const SlotSchema = z
  .object({
    id: SlotIdSchema,
    hub: z.object({ vid: UsbIdSchema, pid: UsbIdSchema, path: z.string() }),
    port: z.int().positive(),
    usb3Twin: z.string().nullable().describe("USB path of the USB3 twin port, recorded for power control."),
    power: SlotPowerSchema,
    boardId: BoardIdSchema.nullable(),
  })
  .meta({ id: "Slot" });
export type Slot = z.infer<typeof SlotSchema>;

export const SimBoardRequestSchema = z.strictObject({
  chip: z.enum(ESP_CHIPS),
  mac: z.string().regex(/^(?:[\da-fA-F]{2}:){5}[\da-fA-F]{2}$/),
  image: z
    .string()
    .max(255)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.bin$/)
    .describe("Filename under the server's sim-images directory"),
});
export const SimBoardDefinitionSchema = z.object({ ...SimBoardRequestSchema.shape, id: BoardIdSchema });
