// The backup file (docs/spec.md, "Backup"; plan U31, R29): settings, board settings and odometers, power test
// results, token hashes and the owner account in one JSON document with its own schema version, and the preview of
// what importing it changes. Serial logs and lease history are not part of it. Documented in
// docs/features/backup-technical.md and docs/features/api-technical.md.

import { z } from "zod";
import { AccountSchema } from "./auth.ts";
import { CleanupSettingSchema, FingerprintSchema, LedSettingSchema } from "./board.ts";
import {
  BoardIdSchema,
  ChipSchema,
  FamilySchema,
  opaqueId,
  SlotIdSchema,
  TagSchema,
  TimestampSchema,
  UsbIdSchema,
} from "./common.ts";
import { LeaseSettingsUpdateSchema, LogLimitsUpdateSchema } from "./farm.ts";
import { HostSettingsSchema } from "./notification.ts";
import { PowerBackendSchema, PowerVerdictSchema } from "./power.ts";
import { TokenIdSchema } from "./token.ts";
import { SemverSchema } from "./version.ts";

/** The `format` of every backup file, so another JSON file is told apart from an old or new backup. */
export const BACKUP_FORMAT = "boardyard-backup";

/**
 * The version of the backup file this server writes and the newest it reads. Raised whenever a field is added,
 * removed or changes meaning; a server refuses a file with a higher version (docs/spec.md, "Backup").
 */
export const BACKUP_SCHEMA_VERSION = 1;

const count = z.int().nonnegative();

/** What the owner sets on a board (docs/spec.md, "Data model": board_settings). */
export const BackupBoardSettingsSchema = z.strictObject({
  tags: z.array(TagSchema),
  note: z.string().nullable(),
  efuseProtection: z.boolean(),
  keepPowered: z.boolean(),
  cleanup: CleanupSettingSchema,
  excluded: z.boolean().describe("Excluded from the pool."),
  led: LedSettingSchema,
});
export type BackupBoardSettings = z.infer<typeof BackupBoardSettingsSchema>;

const TestResultSchema = z.strictObject({ at: TimestampSchema, ok: z.boolean() });

/** A board's flash health and odometer (plan KTD24) as the database keeps them: it cannot be rebuilt from logs. */
export const BackupOdometerSchema = z.strictObject({
  scope: z.enum(["fingerprint", "slot"]),
  since: TimestampSchema,
  eraseRegions: z.array(z.strictObject({ offset: count, size: z.int().positive(), cycles: count })),
  flashWrites: count,
  leases: count,
  leasedSeconds: count,
  poweredSeconds: count,
  cleanups: count,
  resets: count,
  powerCycles: count,
  failures: z.record(z.string(), count),
  lastVerify: TestResultSchema.nullable(),
  lastSelfTest: z
    .strictObject({ at: TimestampSchema, flash: z.enum(["ok", "fail"]), psram: z.string().nullable() })
    .nullable(),
  lastDeepTest: TestResultSchema.nullable(),
  flashWarnings: z.array(z.strictObject({ sector: count.nullable(), at: TimestampSchema })),
});
export type BackupOdometer = z.infer<typeof BackupOdometerSchema>;

/** A board: what identifies it, so a new install knows it when it appears, its settings and its odometer. */
export const BackupBoardSchema = z.strictObject({
  id: BoardIdSchema,
  family: FamilySchema,
  chip: ChipSchema.nullable(),
  fingerprint: z.strictObject(FingerprintSchema.shape),
  flashSize: z.int().positive().nullable(),
  settings: BackupBoardSettingsSchema,
  odometer: BackupOdometerSchema,
});
export type BackupBoard = z.infer<typeof BackupBoardSchema>;

/** A slot's power test result (plan KTD14), with the hub it holds for. */
export const BackupSlotSchema = z.strictObject({
  id: SlotIdSchema,
  hub: z.strictObject({ path: z.string().min(1), vid: UsbIdSchema, pid: UsbIdSchema }),
  port: z.int().positive(),
  usb3Twin: z.string().nullable(),
  power: z.strictObject({
    backend: PowerBackendSchema,
    verdict: PowerVerdictSchema,
    verdictAt: TimestampSchema.nullable(),
  }),
});
export type BackupSlot = z.infer<typeof BackupSlotSchema>;

/** An agent token as the farm stores it: the hash of the key, never the key, so it keeps working after an import. */
export const BackupTokenSchema = z.strictObject({
  id: TokenIdSchema,
  name: z
    .string()
    .min(1)
    .max(64)
    .describe(
      "The token's name as the farm has it; a token created before TokenNameSchema's rule may not follow it, and keeps it.",
    ),
  start: z.string().max(16).nullable(),
  prefix: z.string().max(16).nullable(),
  keyHash: z.string().min(1).max(256).describe("The SHA-256 of the token, as Better Auth's API key plugin stores it."),
  createdAt: TimestampSchema,
  lastUsedAt: TimestampSchema.nullable(),
  expiresAt: TimestampSchema.nullable(),
});
export type BackupToken = z.infer<typeof BackupTokenSchema>;

/** The owner account, with the scrypt hash of its password: the same email and password sign in after a restore. */
export const BackupAccountSchema = z.strictObject({
  id: opaqueId("The account's ID."),
  name: z.string().min(1).max(100),
  email: z.email().max(254),
  emailVerified: z.boolean(),
  createdAt: TimestampSchema,
  passwordHash: z.string().min(1).max(512),
});
export type BackupAccount = z.infer<typeof BackupAccountSchema>;

/**
 * Response of `GET /api/v1/backup`, and the body of the import and restore routes. Requests are strict (unknown
 * fields are refused); a file of a newer `schemaVersion` is refused before its fields are read.
 */
export const BackupSchema = z
  .strictObject({
    format: z.literal(BACKUP_FORMAT),
    schemaVersion: z.literal(BACKUP_SCHEMA_VERSION),
    exportedAt: TimestampSchema,
    server: SemverSchema.describe("The version of the server that wrote the file."),
    settings: z.strictObject({
      lease: LeaseSettingsUpdateSchema.required(),
      logs: LogLimitsUpdateSchema.required(),
      host: z.strictObject(HostSettingsSchema.shape),
    }),
    boards: z.array(BackupBoardSchema).describe("Every board but the simulated ones, by ID."),
    slots: z.array(BackupSlotSchema).describe("Every recorded slot, by ID, with its power test result."),
    tokens: z.array(BackupTokenSchema).describe("Every agent token, oldest first."),
    account: BackupAccountSchema.nullable().describe("Null only on a server where no account exists yet."),
  })
  .meta({ id: "Backup" });
export type Backup = z.infer<typeof BackupSchema>;

/** A part of the backup an import writes. */
export const BackupSectionSchema = z.enum(["settings", "boards", "slots", "tokens", "account"]);
export type BackupSection = z.infer<typeof BackupSectionSchema>;

/** One thing an import adds, updates or leaves out, and why. */
export const BackupChangeSchema = z
  .object({
    section: BackupSectionSchema,
    target: z.string().describe("The setting, board ID, slot ID, token name or account email."),
    action: z
      .enum(["add", "update", "skip"])
      .describe("`add` and `update` are written; `skip` is left out of the import, for the reason in detail."),
    detail: z.string().describe("What changes (`7200 → 3600`) or why it is left out."),
  })
  .meta({ id: "BackupChange" });
export type BackupChange = z.infer<typeof BackupChangeSchema>;

/**
 * Response of the preview routes (nothing is written) and of the import and restore routes (what was written): the
 * changes, in the order of the file's sections, and how many items already matched the farm.
 */
export const BackupPreviewSchema = z
  .object({
    exportedAt: TimestampSchema.describe("When the file was written."),
    server: SemverSchema.describe("The version of the server that wrote it."),
    changes: z.array(BackupChangeSchema),
    unchanged: count.describe("Settings, boards, slots and tokens that already match the farm."),
  })
  .meta({ id: "BackupPreview" });
export type BackupPreview = z.infer<typeof BackupPreviewSchema>;

/** Response of `POST /api/v1/first-run/restore`: the account the backup brought, and what was written. */
export const FirstRunRestoreResultSchema = BackupPreviewSchema.extend({
  user: AccountSchema.describe("The owner account; sign in with its email and the password it had."),
}).meta({ id: "FirstRunRestoreResult" });
export type FirstRunRestoreResult = z.infer<typeof FirstRunRestoreResultSchema>;
