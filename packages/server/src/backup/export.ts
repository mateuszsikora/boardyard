// The backup export (docs/spec.md, "Backup"; plan U31, R29): the lease and log settings in force, every board but
// the simulated ones with its settings and odometer, every recorded slot with its power test result, every agent
// token by the hash of its key, and the owner account with the hash of its password, as one BackupSchema document.
// Serial logs and lease history stay out. Documented in docs/features/backup-technical.md.

import {
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  type Backup,
  type BackupAccount,
  type BackupBoard,
  type BackupBoardSettings,
  type BackupOdometer,
  BackupSchema,
  type BackupSlot,
  type BackupToken,
  BoardyardError,
  SIM_FAMILY,
} from "@boardyard/shared";
import { and, asc, eq, ne } from "drizzle-orm";
import { isStrong } from "../boards/identity.ts";
import type { Queryable, Repository } from "../db/repository.ts";
import { account, apikey, board, boardHealth, boardSettings, DEFAULT_CLEANUP, hub, slot, user } from "../db/schema.ts";
import { readHostSettings } from "../events/host-health.ts";
import { readLeaseSettings } from "../leases/settings.ts";
import { retentionLimits } from "../serial/retention.ts";

/** The settings of a board without a `board_settings` row, as the schema's defaults give them. */
export const DEFAULT_BOARD_SETTINGS: BackupBoardSettings = {
  tags: [],
  note: null,
  efuseProtection: true,
  keepPowered: false,
  cleanup: DEFAULT_CLEANUP,
  excluded: false,
  led: "auto",
};

const iso = (date: Date | null) => (date === null ? null : date.toISOString());

type HealthRow = typeof boardHealth.$inferSelect;

/** A `board_health` row as the file keeps it. */
export function odometerOf(row: HealthRow): BackupOdometer {
  return {
    scope: row.scope,
    since: row.since.toISOString(),
    eraseRegions: row.eraseRegions.map(({ offset, size, cycles }) => ({ offset, size, cycles })),
    flashWrites: row.flashWrites,
    leases: row.leases,
    leasedSeconds: row.leasedSeconds,
    poweredSeconds: row.poweredSeconds,
    cleanups: row.cleanups,
    resets: row.resets,
    powerCycles: row.powerCycles,
    failures: { ...row.failures },
    lastVerify:
      row.lastVerifyAt === null || row.lastVerifyOk === null
        ? null
        : { at: row.lastVerifyAt.toISOString(), ok: row.lastVerifyOk },
    lastSelfTest:
      row.lastSelfTestAt === null || row.lastSelfTestFlash === null
        ? null
        : { at: row.lastSelfTestAt.toISOString(), flash: row.lastSelfTestFlash, psram: row.lastSelfTestPsram },
    lastDeepTest:
      row.lastDeepTestAt === null || row.lastDeepTestOk === null
        ? null
        : { at: row.lastDeepTestAt.toISOString(), ok: row.lastDeepTestOk },
    flashWarnings: row.flashWarnings.map((each) => ({ sector: each.sector, at: new Date(each.at).toISOString() })),
  };
}

/** An odometer that counts nothing yet, from `since`. */
export function emptyOdometer(scope: BackupOdometer["scope"], since: Date): BackupOdometer {
  return {
    scope,
    since: since.toISOString(),
    eraseRegions: [],
    flashWrites: 0,
    leases: 0,
    leasedSeconds: 0,
    poweredSeconds: 0,
    cleanups: 0,
    resets: 0,
    powerCycles: 0,
    failures: {},
    lastVerify: null,
    lastSelfTest: null,
    lastDeepTest: null,
    flashWarnings: [],
  };
}

function boards(q: Queryable): BackupBoard[] {
  return q
    .select()
    .from(board)
    .leftJoin(boardSettings, eq(boardSettings.boardId, board.id))
    .leftJoin(boardHealth, eq(boardHealth.boardId, board.id))
    .where(ne(board.family, SIM_FAMILY))
    .orderBy(asc(board.id))
    .all()
    .map((row) => {
      const fingerprint = { kind: row.board.fingerprintKind, value: row.board.fingerprintValue };
      const settings = row.board_settings;
      return {
        id: row.board.id,
        family: row.board.family,
        chip: row.board.chip,
        fingerprint,
        flashSize: row.board.flashSize,
        settings:
          settings === null
            ? { ...DEFAULT_BOARD_SETTINGS }
            : {
                tags: [...settings.tags],
                note: settings.note,
                efuseProtection: settings.efuseProtection,
                keepPowered: settings.keepPowered,
                cleanup: settings.cleanup,
                excluded: settings.excluded,
                led: settings.led,
              },
        odometer:
          row.board_health === null
            ? emptyOdometer(isStrong(fingerprint) ? "fingerprint" : "slot", row.board.firstSeenAt)
            : odometerOf(row.board_health),
      };
    });
}

function slots(q: Queryable): BackupSlot[] {
  return q
    .select()
    .from(slot)
    .innerJoin(hub, eq(hub.path, slot.hubPath))
    .orderBy(asc(slot.id))
    .all()
    .map((row) => ({
      id: row.slot.id,
      hub: { path: row.hub.path, vid: row.hub.vid, pid: row.hub.pid },
      port: row.slot.port,
      usb3Twin: row.slot.usb3Twin,
      power: {
        backend: row.slot.powerBackend,
        verdict: row.slot.powerVerdict,
        verdictAt: iso(row.slot.powerVerdictAt),
      },
    }));
}

function tokens(q: Queryable): BackupToken[] {
  return q
    .select()
    .from(apikey)
    .orderBy(asc(apikey.createdAt), asc(apikey.id))
    .all()
    .map((row) => ({
      id: row.id,
      name: row.name ?? row.id,
      start: row.start,
      prefix: row.prefix,
      keyHash: row.key,
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: iso(row.lastRequest),
      expiresAt: iso(row.expiresAt),
    }));
}

/** The owner account with its password hash, or null without an account or without a password to sign in with. */
function owner(q: Queryable): BackupAccount | null {
  const row = q
    .select()
    .from(user)
    .innerJoin(account, and(eq(account.userId, user.id), eq(account.providerId, "credential")))
    .get();
  if (row === undefined || row.account.password === null) return null;
  return {
    id: row.user.id,
    name: row.user.name,
    email: row.user.email,
    emailVerified: row.user.emailVerified,
    createdAt: row.user.createdAt.toISOString(),
    passwordHash: row.account.password,
  };
}

/**
 * The backup of the farm now, in one read transaction so its parts agree. It is checked with `BackupSchema`, which
 * the import applies: a farm whose rows the schema refuses gets `internal_error` naming the field here, rather than
 * a file that no server would read.
 */
export function exportBackup(repo: Repository, options: { now: Date; server: string }): Backup {
  const backup = read(repo, options);
  const checked = BackupSchema.safeParse(backup);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const where = issue === undefined ? "" : `${issue.path.join(".")}: ${issue.message}`;
    throw new BoardyardError("internal_error", {
      message: `The backup of this farm would not import (${where}); nothing was exported.`,
      hint: "Report it with the field named here; the value in the database is outside what a backup holds.",
    });
  }
  return backup;
}

function read(repo: Repository, options: { now: Date; server: string }): Backup {
  return repo.db.transaction((tx) => ({
    format: BACKUP_FORMAT,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: options.now.toISOString(),
    server: options.server,
    settings: { lease: readLeaseSettings(repo, tx), logs: retentionLimits(repo), host: readHostSettings(repo, tx) },
    boards: boards(tx),
    slots: slots(tx),
    tokens: tokens(tx),
    account: owner(tx),
  }));
}

/** The file name the export is saved under: `boardyard-backup-<UTC date and time>.json`. */
export function backupFileName(now: Date): string {
  return `boardyard-backup-${now.toISOString().slice(0, 19).replace(/:/g, "-")}.json`;
}
