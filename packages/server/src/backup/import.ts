// The backup import (docs/spec.md, "Backup"; plan U31, R29). `planImport` reads the farm and returns what importing
// a backup file changes, item by item, with the writes that make each change; the preview routes show the changes
// and write nothing, the import routes run the same plan's writes in one lease engine command. Two modes:
// - `first-run`, on an install without an account: the backup's account is created, in place of the first run's
//   account creation;
// - `merge`, on a running farm: the farm's own account stays, and no lease, ticket or token in use changes.
// In both, settings and board settings take the backup's values, odometers keep the higher count of each counter,
// a slot's power result is taken when it is newer, and tokens are added when no token has their name.
// Documented in docs/features/backup-technical.md.

import { randomBytes } from "node:crypto";
import {
  type Backup,
  type BackupAccount,
  type BackupBoard,
  type BackupBoardSettings,
  type BackupChange,
  type BackupOdometer,
  type BackupPreview,
  type BackupSlot,
  type BackupToken,
  BoardyardError,
  SIM_FAMILY,
} from "@boardyard/shared";
import { and, eq } from "drizzle-orm";
import { boardViews } from "../api/boards.ts";
import { ledRefusal, psramOf, updateBoardSettingsIn } from "../boards/settings.ts";
import { FLASH_WARNINGS_KEPT } from "../cleanup/flash-health.ts";
import type { Queryable, Repository } from "../db/repository.ts";
import {
  account,
  apikey,
  board,
  boardHealth,
  boardSettings,
  type EraseRegion,
  hub,
  setting,
  slot,
  user,
} from "../db/schema.ts";
import { HOST_SETTING_KEYS, readHostSettings } from "../events/host-health.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import { activeLeaseOn } from "../leases/hold.ts";
import type { CommandContext } from "../leases/scheduler.ts";
import { LEASE_SETTINGS, LONG_LEASE_LIMIT_KEY, readLeaseSettings } from "../leases/settings.ts";
import { retentionLimits } from "../serial/retention.ts";
import { DEFAULT_BOARD_SETTINGS, emptyOdometer, odometerOf } from "./export.ts";

export type ImportMode = "first-run" | "merge";

/** A token the import adds, for the token service's expiry schedule. */
export type ImportedToken = { id: string; name: string; expiresAt: Date | null };

/** What an import changes, and the writes that make the changes, to run in one command. */
export type ImportPlan = BackupPreview & {
  writes: ((ctx: CommandContext, engine: LeaseEngine) => void)[];
  tokens: ImportedToken[];
  /** The account the import creates, in `first-run` mode. */
  account: BackupAccount | null;
};

/** The message of a first-run restore from a backup without an account. */
export const NO_ACCOUNT_IN_BACKUP =
  "This backup has no owner account, so it cannot replace the first run: create the account, then import the backup from Settings.";

const date = (iso: string | null) => (iso === null ? null : new Date(iso));

const onOff = (value: boolean) => (value ? "on" : "off");

const list = (values: readonly string[]) => (values.length === 0 ? "none" : values.join(", "));

function show(value: unknown): string {
  if (value === null) return "none";
  if (Array.isArray(value)) return list(value.map(String));
  return String(value);
}

/** Plans the import of `backup` into the farm `q` reads, at `now`. Writes nothing. */
export function planImport(
  repo: Repository,
  q: Queryable,
  backup: Backup,
  options: { mode: ImportMode; now: Date },
): ImportPlan {
  const plan: ImportPlan = {
    exportedAt: backup.exportedAt,
    server: backup.server,
    changes: [],
    unchanged: 0,
    writes: [],
    tokens: [],
    account: null,
  };
  const change = (each: BackupChange, write?: ImportPlan["writes"][number]) => {
    plan.changes.push(each);
    if (write !== undefined && each.action !== "skip") plan.writes.push(write);
  };
  const ownerId = planAccount(q, backup, options.mode, plan, change);
  planSettings(repo, q, backup, change, () => plan.unchanged++);
  for (const each of backup.boards) planBoard(q, each, change, () => plan.unchanged++);
  for (const each of backup.slots) planSlot(q, each, change, () => plan.unchanged++);
  for (const each of backup.tokens) {
    const added = planToken(q, each, ownerId, options.now, change, () => plan.unchanged++);
    if (added !== undefined) plan.tokens.push(added);
  }
  return plan;
}

type Change = (each: BackupChange, write?: ImportPlan["writes"][number]) => void;

/** The account: created in `first-run` mode, left out otherwise. Returns the ID of the account tokens belong to. */
function planAccount(q: Queryable, backup: Backup, mode: ImportMode, plan: ImportPlan, change: Change): string | null {
  const existing = q.select({ id: user.id, email: user.email }).from(user).get();
  if (mode === "first-run") {
    if (existing !== undefined) {
      throw new BoardyardError("forbidden", {
        message:
          "The owner account already exists; a backup restores in place of the first run only on an empty install.",
        hint: "Sign in, then import the backup from Settings, Backup: it merges into this farm and keeps its account.",
      });
    }
    const owner = backup.account;
    if (owner === null) {
      throw new BoardyardError("invalid_request", { message: NO_ACCOUNT_IN_BACKUP, details: { field: "account" } });
    }
    plan.account = owner;
    change(
      {
        section: "account",
        target: owner.email,
        action: "add",
        detail: "The owner account; sign in with this email and the password it had.",
      },
      (ctx) => {
        ctx.tx
          .insert(user)
          .values({
            id: owner.id,
            name: owner.name,
            email: owner.email,
            emailVerified: owner.emailVerified,
            createdAt: new Date(owner.createdAt),
            updatedAt: ctx.now,
          })
          .run();
        ctx.tx
          .insert(account)
          .values({
            id: randomBytes(16).toString("hex"),
            accountId: owner.id,
            providerId: "credential",
            userId: owner.id,
            password: owner.passwordHash,
            createdAt: ctx.now,
            updatedAt: ctx.now,
          })
          .run();
      },
    );
    return owner.id;
  }
  if (backup.account !== null) {
    change({
      section: "account",
      target: backup.account.email,
      action: "skip",
      detail:
        existing === undefined
          ? "This farm has no account yet; create it, or restore the backup in place of the first run."
          : `This farm keeps its own account (${existing.email}); an import never replaces it.`,
    });
  }
  return existing?.id ?? null;
}

function planSettings(repo: Repository, q: Queryable, backup: Backup, change: Change, same: () => void): void {
  const one = (target: string, from: unknown, to: unknown, write: (ctx: CommandContext) => void) => {
    if (from === to) same();
    else change({ section: "settings", target, action: "update", detail: `${show(from)} → ${show(to)}` }, write);
  };
  const lease = readLeaseSettings(repo, q);
  for (const name of Object.keys(LEASE_SETTINGS) as (keyof typeof LEASE_SETTINGS)[]) {
    const to = backup.settings.lease[name];
    one(name, lease[name], to, (ctx) => repo.setSetting(LEASE_SETTINGS[name].key, to, ctx.now, ctx.tx));
  }
  // As PATCH /settings does: null removes the long-lease cap, whose default is none.
  const cap = backup.settings.lease.longLeaseLimitPerChip;
  one("longLeaseLimitPerChip", lease.longLeaseLimitPerChip, cap, (ctx) => {
    if (cap === null) ctx.tx.delete(setting).where(eq(setting.key, LONG_LEASE_LIMIT_KEY)).run();
    else repo.setSetting(LONG_LEASE_LIMIT_KEY, cap, ctx.now, ctx.tx);
  });
  const logs = retentionLimits(repo);
  for (const name of ["maxAgeDays", "maxBytes", "longLeaseMaxBytes"] as const) {
    const to = backup.settings.logs[name];
    one(`logs.${name}`, logs[name], to, (ctx) => repo.setSetting(`logs.${name}`, to, ctx.now, ctx.tx));
  }
  const host = readHostSettings(repo, q);
  for (const name of Object.keys(HOST_SETTING_KEYS) as (keyof typeof HOST_SETTING_KEYS)[]) {
    const to = backup.settings.host[name];
    one(`host.${name}`, host[name], to, (ctx) => repo.setSetting(HOST_SETTING_KEYS[name], to, ctx.now, ctx.tx));
  }
}

const SETTING_LABELS: Record<keyof BackupBoardSettings, string> = {
  tags: "tags",
  note: "note",
  efuseProtection: "eFuse protection",
  keepPowered: "keep powered",
  cleanup: "cleanup",
  excluded: "excluded from the pool",
  led: "LED",
};

/** The settings that differ, as `name: from → to`. */
function settingChanges(from: BackupBoardSettings, to: BackupBoardSettings): string[] {
  return (Object.keys(SETTING_LABELS) as (keyof BackupBoardSettings)[])
    .filter((key) => JSON.stringify(from[key]) !== JSON.stringify(to[key]))
    .map((key) => `${SETTING_LABELS[key]}: ${show(from[key])} → ${show(to[key])}`);
}

const newer = <T extends { at: string }>(a: T | null, b: T | null): T | null =>
  a === null ? b : b === null ? a : Date.parse(b.at) > Date.parse(a.at) ? b : a;

/**
 * The odometer of a board both the farm and the backup know: each counter is the higher of the two, as both count
 * the same board's history from below (KTD24); each region keeps its higher erase count; the newest test of each
 * kind; the earlier `since`; the flash warnings of both, the newest FLASH_WARNINGS_KEPT.
 */
export function mergeOdometer(local: BackupOdometer, backup: BackupOdometer): BackupOdometer {
  const regions = new Map<string, EraseRegion>();
  for (const region of [...local.eraseRegions, ...backup.eraseRegions]) {
    const key = `${region.offset}:${region.size}`;
    const known = regions.get(key);
    if (known === undefined || region.cycles > known.cycles) regions.set(key, { ...region });
  }
  const failures: Record<string, number> = { ...local.failures };
  for (const [kind, count] of Object.entries(backup.failures)) failures[kind] = Math.max(failures[kind] ?? 0, count);
  const warnings = new Map<string, BackupOdometer["flashWarnings"][number]>();
  for (const each of [...local.flashWarnings, ...backup.flashWarnings]) warnings.set(`${each.sector}@${each.at}`, each);
  return {
    scope: local.scope,
    since: Date.parse(backup.since) < Date.parse(local.since) ? backup.since : local.since,
    eraseRegions: [...regions.values()].sort((a, b) => a.offset - b.offset || a.size - b.size),
    flashWrites: Math.max(local.flashWrites, backup.flashWrites),
    leases: Math.max(local.leases, backup.leases),
    leasedSeconds: Math.max(local.leasedSeconds, backup.leasedSeconds),
    poweredSeconds: Math.max(local.poweredSeconds, backup.poweredSeconds),
    cleanups: Math.max(local.cleanups, backup.cleanups),
    resets: Math.max(local.resets, backup.resets),
    powerCycles: Math.max(local.powerCycles, backup.powerCycles),
    failures,
    lastVerify: newer(local.lastVerify, backup.lastVerify),
    lastSelfTest: newer(local.lastSelfTest, backup.lastSelfTest),
    lastDeepTest: newer(local.lastDeepTest, backup.lastDeepTest),
    flashWarnings: [...warnings.values()]
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .slice(-FLASH_WARNINGS_KEPT),
  };
}

/** The `board_health` columns of an odometer. */
function healthColumns(odometer: BackupOdometer) {
  return {
    scope: odometer.scope,
    since: new Date(odometer.since),
    eraseRegions: odometer.eraseRegions,
    flashWrites: odometer.flashWrites,
    leases: odometer.leases,
    leasedSeconds: odometer.leasedSeconds,
    poweredSeconds: odometer.poweredSeconds,
    cleanups: odometer.cleanups,
    resets: odometer.resets,
    powerCycles: odometer.powerCycles,
    failures: odometer.failures,
    lastVerifyAt: date(odometer.lastVerify?.at ?? null),
    lastVerifyOk: odometer.lastVerify?.ok ?? null,
    lastSelfTestAt: date(odometer.lastSelfTest?.at ?? null),
    lastSelfTestFlash: odometer.lastSelfTest?.flash ?? null,
    lastSelfTestPsram: odometer.lastSelfTest?.psram ?? null,
    lastDeepTestAt: date(odometer.lastDeepTest?.at ?? null),
    lastDeepTestOk: odometer.lastDeepTest?.ok ?? null,
    flashWarnings: odometer.flashWarnings.map((each) => ({ sector: each.sector, at: Date.parse(each.at) })),
  };
}

/** What changed between two odometers, e.g. `odometer: leases 3 → 10, cleanups 3 → 9`. */
function odometerChanges(from: BackupOdometer, to: BackupOdometer): string[] {
  const counters = [
    "leases",
    "leasedSeconds",
    "poweredSeconds",
    "flashWrites",
    "cleanups",
    "resets",
    "powerCycles",
  ] as const;
  const raised = counters.filter((key) => to[key] !== from[key]).map((key) => `${key} ${from[key]} → ${to[key]}`);
  for (const [kind, count] of Object.entries(to.failures)) {
    const before = from.failures[kind] ?? 0;
    if (count !== before) raised.push(`failures ${kind} ${before} → ${count}`);
  }
  if (raised.length === 0 && JSON.stringify(from) !== JSON.stringify(to)) raised.push("tests and erase counts");
  return raised.length === 0 ? [] : [`odometer: ${raised.join(", ")}`];
}

function planBoard(q: Queryable, backup: BackupBoard, change: Change, same: () => void): void {
  if (backup.family === SIM_FAMILY) {
    change({
      section: "boards",
      target: backup.id,
      action: "skip",
      detail: "A simulated board is defined again on each farm (POST /api/v1/sim-boards), not imported.",
    });
    return;
  }
  const local = q
    .select()
    .from(board)
    .where(
      and(eq(board.fingerprintKind, backup.fingerprint.kind), eq(board.fingerprintValue, backup.fingerprint.value)),
    )
    .get();
  if (local === undefined) {
    const taken = q.select({ id: board.id }).from(board).where(eq(board.id, backup.id)).get();
    if (taken !== undefined) {
      change({
        section: "boards",
        target: backup.id,
        action: "skip",
        detail: `Board ID ${backup.id} belongs to another board here, with another fingerprint.`,
      });
      return;
    }
    if (backup.fingerprint.kind === "slot") {
      // `<slot>:<vid>:<pid>[:<interface>]`, the slot being `<hub path>:<port>` (boards/identity.ts).
      const hubPath = backup.fingerprint.value.split(":")[0] ?? "";
      if (q.select({ path: hub.path }).from(hub).where(eq(hub.path, hubPath)).get() === undefined) {
        change({
          section: "boards",
          target: backup.id,
          action: "skip",
          detail: `Its fingerprint is its slot (${backup.fingerprint.value}), and this farm has no hub at ${hubPath}: plugged in here, it is a new board.`,
        });
        return;
      }
    }
    const tags = backup.settings.tags.length === 0 ? "" : `, tags ${list(backup.settings.tags)}`;
    change(
      {
        section: "boards",
        target: backup.id,
        action: "add",
        detail: `New ${backup.chip ?? backup.family} board, ${backup.fingerprint.kind} ${backup.fingerprint.value}${tags}; offline until it is plugged in, then cleaned before it is leased.`,
      },
      (ctx, engine) => {
        ctx.tx
          .insert(board)
          .values({
            id: backup.id,
            family: backup.family,
            chip: backup.chip,
            fingerprintKind: backup.fingerprint.kind,
            fingerprintValue: backup.fingerprint.value,
            status: "offline",
            flashSize: backup.flashSize,
            needsCleanup: true,
            firstSeenAt: ctx.now,
            lastSeenAt: ctx.now,
          })
          .run();
        ctx.tx
          .insert(boardSettings)
          .values({ boardId: backup.id, ...backup.settings, updatedAt: ctx.now })
          .run();
        ctx.tx
          .insert(boardHealth)
          .values({ boardId: backup.id, ...healthColumns(backup.odometer) })
          .run();
        // As the board registry announces a board it adds, so open pages and event clients see it at once.
        const [view] = boardViews(ctx.tx, engine, [backup.id]);
        if (view !== undefined) ctx.emit({ type: "board.added", boardId: backup.id, data: { board: view } });
      },
    );
    return;
  }
  const settingsRow = q.select().from(boardSettings).where(eq(boardSettings.boardId, local.id)).get();
  const settings: BackupBoardSettings =
    settingsRow === undefined
      ? { ...DEFAULT_BOARD_SETTINGS }
      : {
          tags: settingsRow.tags,
          note: settingsRow.note,
          efuseProtection: settingsRow.efuseProtection,
          keepPowered: settingsRow.keepPowered,
          cleanup: settingsRow.cleanup,
          excluded: settingsRow.excluded,
          led: settingsRow.led,
        };
  const healthRow = q.select().from(boardHealth).where(eq(boardHealth.boardId, local.id)).get();
  const odometer =
    healthRow === undefined ? emptyOdometer(backup.odometer.scope, local.firstSeenAt) : odometerOf(healthRow);
  const merged = mergeOdometer(odometer, backup.odometer);
  // Two settings PATCH /boards/:id/settings would refuse wait, with a row of their own, and the rest is imported:
  // the eFuse protection while an agent's lease or the cleanup after one is due (boards/settings.ts, plan R15), and
  // an LED pin this board's chip refuses.
  const busy = efuseBusy(q, local);
  const keepEfuse = backup.settings.efuseProtection !== settings.efuseProtection && busy !== null;
  const ledRefused =
    backup.settings.led === settings.led
      ? null
      : ledRefusal(local.family, local.chip, backup.settings.led, psramOf(q, local.id, backup.settings.tags));
  const target: BackupBoardSettings = {
    ...backup.settings,
    ...(keepEfuse ? { efuseProtection: settings.efuseProtection } : {}),
    ...(ledRefused === null ? {} : { led: settings.led }),
  };
  const details = [...settingChanges(settings, target), ...odometerChanges(odometer, merged)];
  const renamed = local.id === backup.id ? "" : ` (${backup.id} in the backup)`;
  // A board with a setting left out does not match the file: its rows below say what is left out.
  if (details.length === 0) {
    if (!keepEfuse && ledRefused === null) same();
  } else {
    change(
      { section: "boards", target: local.id, action: "update", detail: `${details.join("; ")}${renamed}` },
      updateBoard(local.id, settings, target, merged),
    );
  }
  if (keepEfuse) {
    change({
      section: "boards",
      target: local.id,
      action: "skip",
      detail: `eFuse protection stays ${onOff(settings.efuseProtection)} while the board is ${busy} (the backup has it ${onOff(backup.settings.efuseProtection)}); import the file again once the board has been cleaned.`,
    });
  }
  if (ledRefused !== null) {
    change({
      section: "boards",
      target: local.id,
      action: "skip",
      detail: `LED ${backup.settings.led} is refused on this board (it stays ${settings.led}): ${ledRefused}`,
    });
  }
}

/**
 * Why the eFuse protection of `local` cannot change now, as updateBoardSettingsIn refuses it: an agent's lease (a
 * hold may change it), or the cleanup after a lease still due. Null when it can.
 */
function efuseBusy(q: Queryable, local: typeof board.$inferSelect): string | null {
  const active = activeLeaseOn(q, local.id);
  if (active !== undefined && active.mode !== "hold") {
    return `leased by ${active.ownerKind === "owner" ? "the owner" : `token ${active.ownerName}`}`;
  }
  if (!local.needsCleanup) return null;
  return ["tainted", "error", "unreachable"].includes(local.status)
    ? `${local.status} after a lease`
    : "waiting for its cleanup";
}

/**
 * The write of a board the farm knows: the settings that differ go through updateBoardSettingsIn, as the owner's
 * change of them does (the pool, the queue and `board.settings`), and its odometer becomes `merged`.
 */
function updateBoard(
  boardId: string,
  settings: BackupBoardSettings,
  target: BackupBoardSettings,
  merged: BackupOdometer,
): ImportPlan["writes"][number] {
  return (ctx, engine) => {
    const update = Object.fromEntries(
      (Object.keys(target) as (keyof BackupBoardSettings)[])
        .filter((key) => JSON.stringify(target[key]) !== JSON.stringify(settings[key]))
        .map((key) => [key, target[key]]),
    );
    if (Object.keys(update).length > 0) updateBoardSettingsIn(ctx, engine, boardId, update);
    ctx.tx
      .insert(boardHealth)
      .values({ boardId, ...healthColumns(merged) })
      .onConflictDoUpdate({ target: boardHealth.boardId, set: healthColumns(merged) })
      .run();
  };
}

/** Whether a slot's power result is the one every new slot starts with, which holds nothing to import. */
const untested = (power: BackupSlot["power"]) => power.backend === "none" && power.verdict === "unverified";

function planSlot(q: Queryable, backup: BackupSlot, change: Change, same: () => void): void {
  const localHub = q.select().from(hub).where(eq(hub.path, backup.hub.path)).get();
  const local = q.select().from(slot).where(eq(slot.id, backup.id)).get();
  if (untested(backup.power)) {
    // Nothing to import; it matches the farm only when the farm has the slot.
    if (local !== undefined) same();
    return;
  }
  const result = `backend ${backup.power.backend}, verdict ${backup.power.verdict}`;
  if (localHub !== undefined && (localHub.vid !== backup.hub.vid || localHub.pid !== backup.hub.pid)) {
    change({
      section: "slots",
      target: backup.id,
      action: "skip",
      detail: `Another hub (${localHub.vid}:${localHub.pid}) is at ${backup.hub.path} here; the result holds for the hub it was taken on (${backup.hub.vid}:${backup.hub.pid}).`,
    });
    return;
  }
  const power = {
    powerBackend: backup.power.backend,
    powerVerdict: backup.power.verdict,
    powerVerdictAt: date(backup.power.verdictAt),
  };
  if (local !== undefined) {
    const localAt = local.powerVerdictAt?.getTime() ?? Number.NEGATIVE_INFINITY;
    const backupAt = date(backup.power.verdictAt)?.getTime() ?? Number.NEGATIVE_INFINITY;
    const differs = local.powerBackend !== backup.power.backend || local.powerVerdict !== backup.power.verdict;
    if (!differs || (local.powerVerdict !== "unverified" && localAt >= backupAt)) {
      same();
      return;
    }
    change(
      {
        section: "slots",
        target: backup.id,
        action: "update",
        detail: `backend ${local.powerBackend} → ${backup.power.backend}, verdict ${local.powerVerdict} → ${backup.power.verdict}`,
      },
      (ctx) => {
        ctx.tx.update(slot).set(power).where(eq(slot.id, backup.id)).run();
      },
    );
    return;
  }
  change(
    {
      section: "slots",
      target: backup.id,
      action: "add",
      detail: `${result}; recorded before its hub is seen here.`,
    },
    (ctx) => {
      ctx.tx
        .insert(hub)
        .values({ path: backup.hub.path, vid: backup.hub.vid, pid: backup.hub.pid, firstSeenAt: ctx.now })
        .onConflictDoNothing()
        .run();
      ctx.tx
        .insert(slot)
        .values({
          id: backup.id,
          hubPath: backup.hub.path,
          port: backup.port,
          usb3Twin: backup.usb3Twin,
          ...power,
          firstSeenAt: ctx.now,
        })
        .run();
    },
  );
}

function planToken(
  q: Queryable,
  backup: BackupToken,
  ownerId: string | null,
  now: Date,
  change: Change,
  same: () => void,
): ImportedToken | undefined {
  const byId = q.select().from(apikey).where(eq(apikey.id, backup.id)).get();
  const byKey = q.select().from(apikey).where(eq(apikey.key, backup.keyHash)).get();
  if ((byId !== undefined && byId.key === backup.keyHash) || byKey !== undefined) {
    same();
    return undefined;
  }
  const skip = (detail: string) => change({ section: "tokens", target: backup.name, action: "skip", detail });
  if (byId !== undefined) {
    skip(`A token with ID ${backup.id} exists here with another key.`);
    return undefined;
  }
  if (q.select({ id: apikey.id }).from(apikey).where(eq(apikey.name, backup.name)).get() !== undefined) {
    skip(`A token named ${backup.name} exists here with another key; token names are unique.`);
    return undefined;
  }
  const expiresAt = date(backup.expiresAt);
  if (expiresAt !== null && expiresAt <= now) {
    skip(`It expired at ${backup.expiresAt}.`);
    return undefined;
  }
  if (ownerId === null) {
    skip("This farm has no account to own it.");
    return undefined;
  }
  change(
    {
      section: "tokens",
      target: backup.name,
      action: "add",
      detail: `The same token works again${backup.start === null ? "" : ` (${backup.start}…)`}; ${expiresAt === null ? "it never expires" : `it expires at ${backup.expiresAt}`}.`,
    },
    (ctx) => {
      ctx.tx
        .insert(apikey)
        .values({
          id: backup.id,
          name: backup.name,
          start: backup.start,
          prefix: backup.prefix,
          key: backup.keyHash,
          referenceId: ownerId,
          enabled: true,
          rateLimitEnabled: false,
          requestCount: 0,
          lastRequest: date(backup.lastUsedAt),
          expiresAt,
          createdAt: new Date(backup.createdAt),
          updatedAt: ctx.now,
        })
        .run();
    },
  );
  return { id: backup.id, name: backup.name, expiresAt };
}
