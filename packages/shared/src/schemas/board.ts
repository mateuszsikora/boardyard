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
    note: z.string().nullable().describe("The owner's note on a manual hold, e.g. on my desk; null otherwise."),
    label: z
      .string()
      .nullable()
      .describe("The lease's label, e.g. uart-tout-c6, shown to every token; null when the lease has none."),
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

/**
 * What the board's last probe read about its chip and flash: esptool's `flash-id` banner, kept so an agent can say
 * which silicon it tested on. The fields are esptool's own text; null (or empty) for what esptool did not print.
 * The server stores it as JSON and answers it as stored, so a row keeps the fields of the version that probed it
 * until the next probe: a field added later must be nullable or optional.
 */
export const HardwareSchema = z
  .object({
    description: z.string().nullable().describe("esptool's chip line, e.g. `ESP32-C6FH4 (QFN32) (revision v0.2)`."),
    model: z.string().nullable().describe("The chip model, more precise than `chip`, e.g. `ESP32-C6FH4`."),
    package: z.string().nullable().describe("The chip package, e.g. `QFN32`; null when esptool printed none."),
    revision: z.string().nullable().describe("The silicon revision, e.g. `v0.2`."),
    features: z.array(z.string()).describe("esptool's features, e.g. `Wi-Fi 6`, `BT 5 (LE)`, `Embedded Flash 4MB`."),
    crystal: z.string().nullable().describe("Crystal frequency, e.g. `40MHz`."),
    usbMode: z.string().nullable().describe("`USB-Serial/JTAG` or `USB-OTG` when the ROM talks over native USB."),
    mac: z.string().nullable().describe("The base MAC, e.g. `40:4c:ca:5a:7b:2c`."),
    eui64: z.string().nullable().describe("The 8-byte EUI-64 of a chip with an IEEE 802.15.4 radio (ESP32-C6, -H2)."),
    flash: z.object({
      manufacturer: z.string().nullable().describe("JEDEC manufacturer ID in hex as esptool prints it, e.g. `46`."),
      device: z.string().nullable().describe("JEDEC device ID in hex, e.g. `4016`."),
      size: z.int().positive().nullable().describe("Detected flash size in bytes."),
      type: z.string().nullable().describe("Flash type set in eFuse, e.g. `quad (4 data lines)`."),
      voltage: z.string().nullable().describe("Flash voltage and what sets it, e.g. `3.3V (eFuse)`."),
    }),
    esptool: z.string().nullable().describe("The esptool version of the probe, e.g. `5.7.0`."),
    probedAt: TimestampSchema.describe("When the server stored what the probe read, moments after the probe."),
  })
  .meta({
    id: "Hardware",
    description: "The chip and flash as the board's last probe read them; null for a board no esp probe has read yet.",
  });
export type Hardware = z.infer<typeof HardwareSchema>;

/** What the cleanup after a lease does (docs/spec.md, "Cleanup after a lease"): the full wipe, or a reset only. */
export const CleanupSettingSchema = z.enum(["full", "reset"]).meta({ id: "CleanupSetting" });
export type CleanupSetting = z.infer<typeof CleanupSettingSchema>;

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
    cleanup: CleanupSettingSchema.nullable().describe(
      "What the cleanup after the current or next lease does: `full` erases the flash and writes the idle firmware back (where the farm has an idle image for the chip), `reset` only resets the board, so the next user gets the firmware and flash as the last one left them. The board's setting on esp and simulated boards; null for generic-serial boards, which get no cleanup, and `reset` for any other family.",
    ),
    flashSize: z.int().positive().nullable().describe("Flash size in bytes, when the probe reports it."),
    /** Null for a board no esp probe has read yet. */
    hardware: HardwareSchema.nullable(),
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
    boardId: BoardIdSchema.nullable().describe("The board with an interface present in the slot now; null when empty."),
  })
  .meta({ id: "Slot" });
export type Slot = z.infer<typeof SlotSchema>;

/** Response of `GET /slots`. */
export const SlotListSchema = z
  .object({
    slots: z.array(SlotSchema).describe("Every slot the farm has recorded that is a slot now, by hub path, then port."),
  })
  .meta({ id: "SlotList" });
export type SlotList = z.infer<typeof SlotListSchema>;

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

/**
 * What `POST /boards/:id/clean` does (plan U15; docs/spec.md, "Board" view): `full` the whole cleanup (fingerprint,
 * eFuse diff, erase, idle firmware, heartbeat), `reset` the reset-only cleanup with its eFuse diff (the spec's
 * power cycle, emulated by a reset), `idle` the idle firmware and its heartbeat without an erase. Without a mode,
 * the board's cleanup setting.
 */
export const CleanModeSchema = z.enum(["full", "reset", "idle"]).meta({ id: "CleanMode" });
export type CleanMode = z.infer<typeof CleanModeSchema>;

export const CleanRequestSchema = z.strictObject({ mode: CleanModeSchema.optional() }).meta({ id: "CleanRequest" });
export type CleanRequest = z.infer<typeof CleanRequestSchema>;

/** The longest `identify` blink, as the idle firmware allows it (docs/idle-heartbeat-v1.md). */
export const IDENTIFY_MAX_SECONDS = 600;

/** Body of `POST /boards/:id/identify` (plan R35). */
export const IdentifyRequestSchema = z
  .strictObject({
    on: z.boolean().default(true).describe("false stops a blink."),
    seconds: z
      .int()
      .min(1)
      .max(IDENTIFY_MAX_SECONDS)
      .optional()
      .describe("How long to blink, 1 to 600 s; the firmware's default (60 s) when absent."),
  })
  .meta({ id: "IdentifyRequest" });
export type IdentifyRequest = z.infer<typeof IdentifyRequestSchema>;

/** Response of `POST /boards/:id/identify`: the state the next heartbeat reported. */
export const IdentifyResultSchema = z
  .object({
    boardId: BoardIdSchema,
    identify: z.enum(["on", "off"]).describe("As the idle firmware's heartbeat reported it after the command."),
    led: z.string().describe("The board's LED setting the command passed: auto, gpio:<n> or ws2812:<n>."),
    slot: SlotIdSchema.nullable().describe("The board's slot, to find it on the hub."),
  })
  .meta({ id: "IdentifyResult" });
export type IdentifyResult = z.infer<typeof IdentifyResultSchema>;

/** Response of `POST /boards/:id/flash-test`: the deep flash test (plan KTD24). */
export const FlashTestResultSchema = z
  .object({
    boardId: BoardIdSchema,
    ok: z.boolean().describe("False when a sector read back differently; the board is then error with flash_worn."),
    bytes: z.int().nonnegative().describe("Bytes written, read back and erased."),
    board: BoardSchema,
  })
  .meta({ id: "FlashTestResult" });
export type FlashTestResult = z.infer<typeof FlashTestResultSchema>;

/** The longest note the owner can put on a board or a manual hold. */
export const NOTE_MAX_LENGTH = 500;

/** The most tags one board can carry. */
export const TAGS_MAX = 32;

/** `<kind>:<n>` of a manual LED setting: a plain LED or a WS2812 on GPIO `<n>`. */
const LED_PATTERN = /^(?:auto|none|(?:gpio|ws2812):(?:0|[1-9]\d?))$/;

/**
 * The LED `identify` blinks (plan R35), as the idle firmware's `led=` takes it: `auto` (the chip's DevKit default),
 * `none` (the board does not blink), `gpio:<n>` (a plain LED) or `ws2812:<n>` (a WS2812 data line).
 */
export const LedSettingSchema = z
  .string()
  .regex(LED_PATTERN, "Not an LED setting: auto, none, gpio:<n> or ws2812:<n>, e.g. gpio:2.")
  .describe("auto, none, gpio:<n> or ws2812:<n>.")
  .meta({ id: "LedSetting" });
export type LedSetting = z.infer<typeof LedSettingSchema>;

const NoteSchema = z.string().trim().max(NOTE_MAX_LENGTH);

/**
 * A board's settings (docs/spec.md, "Data model": board_settings; plan U26). They are keyed by the board, whose ID
 * comes from its fingerprint, so they follow a board with a strong fingerprint to any slot and stay with the slot
 * for a weak one (`scope`, plan KTD4).
 */
export const BoardSettingsSchema = z
  .object({
    boardId: BoardIdSchema,
    scope: z
      .enum(["fingerprint", "slot"])
      .describe("`slot` for a weak fingerprint: the settings stay with the slot, not the board."),
    tags: z.array(TagSchema),
    note: z.string().nullable(),
    efuseProtection: z
      .boolean()
      .describe("false makes the board efuse_writable: only selectors with allowEfuseWritable match it."),
    keepPowered: z.boolean().describe("Don't power off: idlePowerOff (after 1.0) never switches the board off."),
    cleanup: CleanupSettingSchema,
    excluded: z.boolean().describe("Excluded from the pool: agents get no lease on the board."),
    led: LedSettingSchema,
    autoLedPins: z
      .array(z.int().nonnegative())
      .describe("The GPIOs led=auto drives on this board's chip; empty when the board has no idle firmware."),
    updatedAt: TimestampSchema,
  })
  .meta({ id: "BoardSettings" });
export type BoardSettings = z.infer<typeof BoardSettingsSchema>;

/** Body of `PATCH /boards/:id/settings`: the fields to change; `tags` replaces the whole list. */
export const BoardSettingsUpdateSchema = z
  .strictObject({
    tags: z
      .array(TagSchema)
      .max(TAGS_MAX)
      .refine((tags) => new Set(tags).size === tags.length, "A tag is listed twice.")
      .optional(),
    note: NoteSchema.nullable().optional().describe("null or an empty string removes the note."),
    efuseProtection: z.boolean().optional(),
    keepPowered: z.boolean().optional(),
    cleanup: CleanupSettingSchema.optional(),
    excluded: z.boolean().optional(),
    led: LedSettingSchema.optional(),
  })
  .meta({ id: "BoardSettingsUpdate" });
export type BoardSettingsUpdate = z.infer<typeof BoardSettingsUpdateSchema>;

/**
 * Statuses of a board without a lease that a manual hold can take (plan U26): in the pool, out of it by the owner's
 * choice (`disabled`), or unplugged (`offline`). The server decides with them; the web UI greys its button out.
 */
export const HOLDABLE_STATUSES: ReadonlySet<BoardStatus> = new Set<BoardStatus>([
  "free",
  "unidentified",
  "disabled",
  "powered_off",
  "offline",
]);

/** Body of `POST /boards/:id/hold` (plan R9, U26). */
export const HoldRequestSchema = z
  .strictObject({
    note: NoteSchema.optional().describe("Why the owner holds the board, e.g. on my desk."),
    forceRelease: z
      .boolean()
      .default(false)
      .describe("End an agent's lease on the board first (revoked_by_user); without it such a board is refused."),
  })
  .meta({ id: "HoldRequest" });
export type HoldRequest = z.infer<typeof HoldRequestSchema>;
