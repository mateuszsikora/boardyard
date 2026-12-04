// The backup export and import (plan U31): a round trip into an empty install through first run, the preview that
// writes nothing, the refusal of a newer schema version and of a file that is no backup, and an import into a
// running farm that keeps its account, its tokens and its active leases; then the edges: eFuse protection kept on a
// leased board, the pool exclusion, every reason an item is left out, the expiry schedule of imported tokens, the
// body limit, and an export that its own schema refuses.

import {
  BACKUP_SCHEMA_VERSION,
  type Backup,
  BackupPreviewSchema,
  BackupSchema,
  FirstRunRestoreResultSchema,
  LeaseSettingsSchema,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { MAX_BACKUP_BYTES } from "../../src/api/backup.ts";
import { mergeOdometer } from "../../src/backup/import.ts";
import { boardIdFor } from "../../src/boards/identity.ts";
import { FakeClock } from "../../src/clock.ts";
import { apikey, board, boardHealth, boardSettings, event, lease, slot, user } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import type { RunningServer } from "../../src/main.ts";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import {
  authServer,
  call,
  createToken,
  errorOf,
  firstRun,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  sessionCookie,
} from "../auth/helpers.ts";
import { eventually, insertBoard, startTestServer } from "../helpers.ts";

const SIGN_IN = "/api/v1/auth/sign-in/email";
const VERIFIED_AT = new Date("2026-11-30T12:00:00Z");

/** A farm with an account, two tokens, changed settings, a tagged board with an odometer and a tested slot. */
async function sourceFarm() {
  const { server } = await authServer();
  const cookie = await firstRun(server);
  const laptop = await createToken(server, cookie, "laptop-claude");
  const ci = await createToken(server, cookie, "ci-runner");
  const patch = (path: string, body: unknown) => call(server, path, { method: "PATCH", origin: "same", cookie, body });
  const settings = { maxDuration: 3600, leaseLimitPerToken: 2, longLeaseLimitPerChip: 1 };
  expect((await patch("/api/v1/settings", settings)).status).toBe(200);
  expect((await patch("/api/v1/settings/logs", { maxAgeDays: 7, longLeaseMaxBytes: 500_000_000 })).status).toBe(200);
  expect((await patch("/api/v1/settings/host", { diskUsagePercent: 80, versionCheck: false })).status).toBe(200);
  insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
  server.repo.db
    .update(boardSettings)
    .set({ tags: ["psram", "bme280@i2c"], cleanup: "reset", note: "on the left" })
    .where(eq(boardSettings.boardId, "c6-aaaaaa"))
    .run();
  server.repo.db
    .insert(boardHealth)
    .values({
      boardId: "c6-aaaaaa",
      scope: "fingerprint",
      since: new Date("2026-11-01T00:00:00Z"),
      leases: 7,
      cleanups: 9,
      flashWrites: 5,
      failures: { verify: 1 },
      eraseRegions: [{ offset: 0, size: 65536, cycles: 12 }],
      lastVerifyAt: VERIFIED_AT,
      lastVerifyOk: true,
    })
    .run();
  server.repo.db
    .update(slot)
    .set({ powerBackend: "none", powerVerdict: "none", powerVerdictAt: VERIFIED_AT })
    .where(eq(slot.id, "1-2:1"))
    .run();
  return { server, cookie, laptop, ci };
}

async function exportFrom(server: RunningServer, cookie: string): Promise<Backup> {
  const answer = await call(server, "/api/v1/backup", { cookie });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  expect(answer.headers["content-disposition"]).toMatch(/^attachment; filename="boardyard-backup-.+\.json"$/);
  expect(answer.headers["cache-control"]).toBe("no-store");
  return BackupSchema.parse(answer.body);
}

const post = (server: RunningServer, path: string, body: unknown, cookie?: string) =>
  call(server, path, { method: "POST", origin: "same", body, ...(cookie === undefined ? {} : { cookie }) });

const actions = (changes: { section: string; target: string; action: string }[]) =>
  changes.map((each) => `${each.section} ${each.target} ${each.action}`);

describe("backup export and import", () => {
  it("restores an empty install from an export, and the imported tokens authenticate", async () => {
    const source = await sourceFarm();
    const backup = await exportFrom(source.server, source.cookie);
    expect(backup).toMatchObject({ format: "boardyard-backup", schemaVersion: BACKUP_SCHEMA_VERSION });
    expect(backup.account).toMatchObject({ email: OWNER_EMAIL });
    expect(JSON.stringify(backup)).not.toContain(source.laptop);
    expect(JSON.stringify(backup)).not.toContain(OWNER_PASSWORD);

    const { server } = await authServer();
    expect((await call(server, "/api/v1/first-run")).body).toEqual({ needed: true });
    const answer = await post(server, "/api/v1/first-run/restore", backup);
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    const restored = FirstRunRestoreResultSchema.parse(answer.body);
    expect(restored.user.email).toBe(OWNER_EMAIL);
    expect((await call(server, "/api/v1/first-run")).body).toEqual({ needed: false });

    // The account signs in with its old password.
    const signIn = await post(server, SIGN_IN, { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    expect(signIn.status, JSON.stringify(signIn.body)).toBe(200);
    const cookie = sessionCookie(signIn);

    // Settings.
    const settings = LeaseSettingsSchema.parse((await call(server, "/api/v1/settings", { cookie })).body);
    expect(settings).toMatchObject({ maxDuration: 3600, leaseLimitPerToken: 2 });
    expect(settings.longLeaseLimitPerChip).toBe(1);
    expect((await call(server, "/api/v1/settings/logs", { cookie })).body).toMatchObject({
      maxAgeDays: 7,
      longLeaseMaxBytes: 500_000_000,
    });
    expect((await call(server, "/api/v1/settings/host", { cookie })).body).toMatchObject({
      diskUsagePercent: 80,
      versionCheck: false,
    });

    // The board, offline until it is plugged in, with its tags, settings and odometer.
    const row = server.repo.db.select().from(board).where(eq(board.id, "c6-aaaaaa")).get();
    expect(row).toMatchObject({ status: "offline", fingerprintKind: "mac", fingerprintValue: "mac-c6-aaaaaa" });
    expect(row?.needsCleanup).toBe(true);
    const tagged = server.repo.db.select().from(boardSettings).where(eq(boardSettings.boardId, "c6-aaaaaa")).get();
    expect(tagged).toMatchObject({ tags: ["psram", "bme280@i2c"], cleanup: "reset", note: "on the left" });
    const health = server.repo.db.select().from(boardHealth).where(eq(boardHealth.boardId, "c6-aaaaaa")).get();
    expect(health).toMatchObject({ leases: 7, cleanups: 9, flashWrites: 5, failures: { verify: 1 } });
    expect(health?.eraseRegions).toEqual([{ offset: 0, size: 65536, cycles: 12 }]);
    expect(health?.lastVerifyAt).toEqual(VERIFIED_AT);

    // The power test result of the slot.
    const port = server.repo.db.select().from(slot).where(eq(slot.id, "1-2:1")).get();
    expect(port).toMatchObject({ powerBackend: "none", powerVerdict: "none", powerVerdictAt: VERIFIED_AT });

    // Open pages and event clients heard of the board.
    const added = server.repo.db.select().from(event).where(eq(event.type, "board.added")).all();
    expect(added.map((each) => each.boardId)).toEqual(["c6-aaaaaa"]);

    // A second export of the restored farm, before the tokens are used, holds what the first did.
    const again = await exportFrom(server, cookie);
    expect({ ...again, exportedAt: "" }).toEqual({ ...backup, exportedAt: "" });

    // Both tokens authenticate on the new install, and list as they did.
    for (const key of [source.laptop, source.ci]) {
      const leases = await call(server, "/api/v1/leases", { token: key });
      expect(leases.status, JSON.stringify(leases.body)).toBe(200);
    }
    const tokens = (await call(server, "/api/v1/tokens", { cookie })).body as { tokens: { name: string }[] };
    expect(tokens.tokens.map((each) => each.name)).toEqual(["laptop-claude", "ci-runner"]);
  });

  it("previews a first-run restore without writing anything", async () => {
    const source = await sourceFarm();
    const backup = await exportFrom(source.server, source.cookie);
    const { server } = await authServer();
    const answer = await post(server, "/api/v1/first-run/restore/preview", backup);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const preview = BackupPreviewSchema.parse(answer.body);
    expect(actions(preview.changes)).toEqual([
      `account ${OWNER_EMAIL} add`,
      "settings maxDuration update",
      "settings leaseLimitPerToken update",
      "settings longLeaseLimitPerChip update",
      "settings logs.maxAgeDays update",
      "settings logs.longLeaseMaxBytes update",
      "settings host.diskUsagePercent update",
      "settings host.versionCheck update",
      "boards c6-aaaaaa add",
      "slots 1-2:1 add",
      "tokens laptop-claude add",
      "tokens ci-runner add",
    ]);
    expect(preview.changes.find((each) => each.target === "maxDuration")?.detail).toBe("7200 → 3600");
    expect(preview.exportedAt).toBe(backup.exportedAt);
    // Nothing was written.
    expect(server.repo.db.select().from(user).all()).toEqual([]);
    expect(server.repo.db.select().from(apikey).all()).toEqual([]);
    expect(server.repo.db.select().from(board).all()).toEqual([]);
    expect((await call(server, "/api/v1/first-run")).body).toEqual({ needed: true });
  });

  it("refuses a file from a newer schema version, and a file that is no backup", async () => {
    const source = await sourceFarm();
    const backup = await exportFrom(source.server, source.cookie);
    const newer = { ...backup, schemaVersion: BACKUP_SCHEMA_VERSION + 1, server: "9.0.0", extra: true };
    for (const path of ["/api/v1/backup/preview", "/api/v1/backup/import"]) {
      const answer = await post(source.server, path, newer, source.cookie);
      expect(answer.status).toBe(400);
      expect(errorOf(answer)).toMatchObject({
        code: "invalid_request",
        reason: "newer_schema_version",
        message: `This backup was written by boardyard 9.0.0 with schema version ${BACKUP_SCHEMA_VERSION + 1}; this server reads backups up to schema version ${BACKUP_SCHEMA_VERSION}.`,
      });
    }
    const { server } = await authServer();
    const refused = await post(server, "/api/v1/first-run/restore", newer);
    expect(errorOf(refused)).toMatchObject({ code: "invalid_request", reason: "newer_schema_version" });
    expect((await call(server, "/api/v1/first-run")).body).toEqual({ needed: true });

    const other = await post(server, "/api/v1/first-run/restore/preview", { leases: [] });
    expect(other.status).toBe(400);
    expect(errorOf(other)).toMatchObject({ code: "invalid_request", reason: "not_a_backup" });
    const broken = await post(server, "/api/v1/first-run/restore/preview", { ...backup, boards: "none" });
    expect(errorOf(broken)).toMatchObject({ code: "invalid_request", details: { target: "json" } });
    expect(errorOf(broken).message).toContain("boards");
  });

  it("refuses a first-run restore once the account exists, and backup routes to agent tokens", async () => {
    const source = await sourceFarm();
    const backup = await exportFrom(source.server, source.cookie);
    const answer = await post(source.server, "/api/v1/first-run/restore", backup);
    expect(answer.status).toBe(403);
    expect(errorOf(answer).code).toBe("forbidden");
    const byToken = await call(source.server, "/api/v1/backup", { token: source.laptop });
    expect(byToken.status).toBe(403);
  });

  it("merges into a running farm, leaving its account, its tokens and its active leases untouched", async () => {
    const source = await sourceFarm();
    const backup = await exportFrom(source.server, source.cookie);

    const { server } = await authServer();
    const created = await post(server, "/api/v1/first-run", { email: "farm@example.com", password: "farm password 1" });
    expect(created.status).toBe(201);
    const cookie = sessionCookie(created);
    const ownId = (created.body as { user: { id: string } }).user.id;
    // A token named like one of the backup's, holding a lease on the board the backup knows too.
    const ownLaptop = await createToken(server, cookie, "laptop-claude");
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    server.repo.db
      .insert(boardHealth)
      .values({ boardId: "c6-aaaaaa", scope: "fingerprint", since: new Date("2026-11-20T00:00:00Z"), leases: 10 })
      .run();
    const held = await call(server, "/api/v1/leases", {
      method: "POST",
      token: ownLaptop,
      body: { selector: { boardId: "c6-aaaaaa", allowEfuseWritable: true } },
    });
    expect(held.status, JSON.stringify(held.body)).toBe(201);
    const leaseId = (held.body as { lease: { id: string } }).lease.id;
    const leasesBefore = server.repo.db.select().from(lease).all();

    const preview = BackupPreviewSchema.parse((await post(server, "/api/v1/backup/preview", backup, cookie)).body);
    const result = await post(server, "/api/v1/backup/import", backup, cookie);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const imported = BackupPreviewSchema.parse(result.body);
    expect(imported.changes).toEqual(preview.changes);
    expect(actions(imported.changes)).toEqual([
      `account ${OWNER_EMAIL} skip`,
      "settings maxDuration update",
      "settings leaseLimitPerToken update",
      "settings longLeaseLimitPerChip update",
      "settings logs.maxAgeDays update",
      "settings logs.longLeaseMaxBytes update",
      "settings host.diskUsagePercent update",
      "settings host.versionCheck update",
      "boards c6-aaaaaa update",
      "slots 1-2:1 update",
      "tokens laptop-claude skip",
      "tokens ci-runner add",
    ]);

    // The account is the farm's own.
    expect(server.repo.db.select({ id: user.id, email: user.email }).from(user).all()).toEqual([
      { id: ownId, email: "farm@example.com" },
    ]);
    expect((await post(server, SIGN_IN, { email: "farm@example.com", password: "farm password 1" })).status).toBe(200);
    expect((await post(server, SIGN_IN, { email: OWNER_EMAIL, password: OWNER_PASSWORD })).status).toBe(401);

    // The lease is as it was, and still the farm's own token's.
    expect(server.repo.db.select().from(lease).all()).toEqual(leasesBefore);
    expect(server.engine.getLease(leaseId)?.ended).toBeNull();
    expect((await call(server, `/api/v1/leases/${leaseId}`, { token: ownLaptop })).status).toBe(200);
    // The backup's token of the same name is not imported; its other token is, and works.
    expect((await call(server, "/api/v1/leases", { token: source.laptop })).status).toBe(401);
    expect((await call(server, "/api/v1/leases", { token: source.ci })).status).toBe(200);
    const rows = server.repo.db.select({ name: apikey.name, referenceId: apikey.referenceId }).from(apikey).all();
    expect(rows).toEqual([
      { name: "laptop-claude", referenceId: ownId },
      { name: "ci-runner", referenceId: ownId },
    ]);

    // The leased board took the backup's settings, and the higher count of each counter.
    const tagged = server.repo.db.select().from(boardSettings).where(eq(boardSettings.boardId, "c6-aaaaaa")).get();
    expect(tagged?.tags).toEqual(["psram", "bme280@i2c"]);
    const health = server.repo.db.select().from(boardHealth).where(eq(boardHealth.boardId, "c6-aaaaaa")).get();
    expect(health).toMatchObject({ leases: 10, cleanups: 9, since: new Date("2026-11-01T00:00:00Z") });
    expect(server.repo.db.select().from(board).where(eq(board.id, "c6-aaaaaa")).get()?.status).toBe("leased");

    // A second import changes nothing.
    const repeat = BackupPreviewSchema.parse((await post(server, "/api/v1/backup/import", backup, cookie)).body);
    expect(repeat.changes.filter((each) => each.action !== "skip")).toEqual([]);
  });

  it("merges odometers counter by counter, keeping the newest tests", () => {
    const base = {
      scope: "fingerprint" as const,
      since: "2026-11-10T00:00:00.000Z",
      eraseRegions: [{ offset: 0, size: 4096, cycles: 3 }],
      flashWrites: 4,
      leases: 2,
      leasedSeconds: 100,
      poweredSeconds: 1000,
      cleanups: 2,
      resets: 1,
      powerCycles: 0,
      failures: { verify: 1 },
      lastVerify: { at: "2026-11-11T00:00:00.000Z", ok: true },
      lastSelfTest: null,
      lastDeepTest: null,
      flashWarnings: [],
    };
    const merged = mergeOdometer(base, {
      ...base,
      since: "2026-11-01T00:00:00.000Z",
      eraseRegions: [
        { offset: 0, size: 4096, cycles: 1 },
        { offset: 65536, size: 4096, cycles: 5 },
      ],
      leases: 9,
      failures: { no_heartbeat: 2 },
      lastVerify: { at: "2026-11-12T00:00:00.000Z", ok: false },
    });
    expect(merged).toMatchObject({
      since: "2026-11-01T00:00:00.000Z",
      leases: 9,
      cleanups: 2,
      failures: { verify: 1, no_heartbeat: 2 },
      lastVerify: { at: "2026-11-12T00:00:00.000Z", ok: false },
    });
    expect(merged.eraseRegions).toEqual([
      { offset: 0, size: 4096, cycles: 3 },
      { offset: 65536, size: 4096, cycles: 5 },
    ]);
  });
});

/** A running farm with its own account (`farm@example.com`); its session cookie. */
async function runningFarm(options: Parameters<typeof authServer>[0] = {}) {
  const { server } = await authServer(options);
  const created = await post(server, "/api/v1/first-run", { email: "farm@example.com", password: "farm password 1" });
  expect(created.status).toBe(201);
  return { server, cookie: sessionCookie(created) };
}

async function importInto(server: RunningServer, cookie: string, backup: unknown) {
  const answer = await post(server, "/api/v1/backup/import", backup, cookie);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return BackupPreviewSchema.parse(answer.body);
}

const settingsOf = (server: RunningServer, id: string) =>
  server.repo.db.select().from(boardSettings).where(eq(boardSettings.boardId, id)).get();
const statusOf = (server: RunningServer, id: string) =>
  server.repo.db.select({ status: board.status }).from(board).where(eq(board.id, id)).get()?.status;

describe("backup import edges", () => {
  it("keeps the eFuse protection of a leased board until the board is free", async () => {
    const source = await sourceFarm();
    const backup = await exportFrom(source.server, source.cookie);
    const unprotected = structuredClone(backup);
    (unprotected.boards[0] as Backup["boards"][number]).settings.efuseProtection = false;

    const { server, cookie } = await runningFarm();
    const key = await createToken(server, cookie, "holder");
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const held = await call(server, "/api/v1/leases", {
      method: "POST",
      token: key,
      body: { selector: { boardId: "c6-aaaaaa", allowEfuseWritable: true } },
    });
    expect(held.status, JSON.stringify(held.body)).toBe(201);
    const leaseId = (held.body as { lease: { id: string } }).lease.id;

    const leased = await importInto(server, cookie, unprotected);
    const rows = leased.changes.filter((each) => each.section === "boards");
    expect(rows.map((each) => each.action)).toEqual(["update", "skip"]);
    expect(rows[0]?.detail).not.toContain("eFuse");
    expect(rows[1]?.detail).toBe(
      "eFuse protection stays on while the board is leased by token holder (the backup has it off); import the file again once the board has been cleaned.",
    );
    expect(settingsOf(server, "c6-aaaaaa")).toMatchObject({ efuseProtection: true, tags: ["psram", "bme280@i2c"] });

    expect((await call(server, `/api/v1/leases/${leaseId}`, { method: "DELETE", token: key })).status).toBe(200);
    await eventually(() => statusOf(server, "c6-aaaaaa") === "free");
    const free = await importInto(server, cookie, unprotected);
    expect(free.changes.find((each) => each.section === "boards")).toMatchObject({
      action: "update",
      detail: "eFuse protection: true → false",
    });
    expect(settingsOf(server, "c6-aaaaaa")?.efuseProtection).toBe(false);
  });

  it("keeps the eFuse protection of a board whose cleanup is still due, and counts it as left out only", async () => {
    const source = await sourceFarm();
    const backup = await exportFrom(source.server, source.cookie);
    const { server, cookie } = await runningFarm();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    await importInto(server, cookie, backup);
    // Unplugged after a lease, before its cleanup ran.
    server.repo.db.update(board).set({ status: "offline", needsCleanup: true }).where(eq(board.id, "c6-aaaaaa")).run();
    const unprotected = structuredClone(backup);
    (unprotected.boards[0] as Backup["boards"][number]).settings.efuseProtection = false;

    const same = BackupPreviewSchema.parse((await post(server, "/api/v1/backup/preview", backup, cookie)).body);
    const pinned = await importInto(server, cookie, unprotected);
    expect(pinned.changes.filter((each) => each.section === "boards")).toEqual([
      {
        section: "boards",
        target: "c6-aaaaaa",
        action: "skip",
        detail:
          "eFuse protection stays on while the board is waiting for its cleanup (the backup has it off); import the file again once the board has been cleaned.",
      },
    ]);
    expect(pinned.unchanged).toBe(same.unchanged - 1);
    expect(settingsOf(server, "c6-aaaaaa")?.efuseProtection).toBe(true);
  });

  it("matches an imported board when it is plugged in, and cleans it before it is free", async () => {
    const source = await sourceFarm();
    const backup = structuredClone(await exportFrom(source.server, source.cookie));
    const fingerprint = { kind: "mac" as const, value: "7c:df:a1:00:00:01" };
    const id = boardIdFor("esp", "esp32c6", fingerprint);
    const imported = backup.boards[0] as Backup["boards"][number];
    Object.assign(imported, { id, fingerprint });

    // A farm with no board plugged in yet.
    const devices = FakeDeviceSource.uh720();
    const driver = new FakeDriver().answer("1-2.2", { chip: "esp32c6", mac: "7c:df:a1:00:00:01" });
    const transports = new FakeTransports();
    const { server, cookie } = await runningFarm({
      devices,
      drivers: [driver],
      openTransport: (options, handlers) => transports.open(options, handlers),
    });
    await server.boards.settled();
    await importInto(server, cookie, backup);
    expect(server.repo.db.select().from(board).get()).toMatchObject({ id, status: "offline", needsCleanup: true });

    devices.plug({ usbPath: "1-2.2", vid: "303a", pid: "1001", tty: "ttyACM0", serial: "7C:DF:A1:00:00:01" });
    await server.boards.settled();
    await eventually(() => statusOf(server, id) === "free", 5000);
    const rows = server.repo.db.select().from(board).all();
    expect(rows.map((row) => row.id)).toEqual([id]);
    expect(rows[0]?.needsCleanup).toBe(false);
    expect(settingsOf(server, id)?.tags).toEqual(["psram", "bme280@i2c"]);
    const health = server.repo.db.select().from(boardHealth).where(eq(boardHealth.boardId, id)).get();
    expect(health?.leases).toBe(7);
    expect(health?.cleanups).toBeGreaterThanOrEqual(9);
  });

  it("leaves out an LED pin the board's chip refuses, and imports its other settings", async () => {
    const source = await sourceFarm();
    const backup = structuredClone(await exportFrom(source.server, source.cookie));
    const imported = backup.boards[0] as Backup["boards"][number];
    imported.settings.led = "gpio:12";
    imported.settings.note = "by the window";
    const { server, cookie } = await runningFarm();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const result = await importInto(server, cookie, backup);
    const rows = result.changes.filter((each) => each.section === "boards");
    expect(rows.map((each) => each.action)).toEqual(["update", "skip"]);
    expect(rows[0]?.detail).not.toContain("LED");
    expect(rows[1]?.detail).toMatch(/^LED gpio:12 is refused on this board \(it stays auto\): GPIO12 is /);
    expect(settingsOf(server, "c6-aaaaaa")).toMatchObject({ led: "auto", note: "by the window" });
    // The settings changed as the owner's change does: with a board.settings event.
    const events = server.repo.db.select().from(event).where(eq(event.type, "board.settings")).all();
    expect(events.map((each) => each.boardId)).toEqual(["c6-aaaaaa"]);
  });

  it("takes a free board out of the pool and puts it back, as disable and enable do", async () => {
    const source = await sourceFarm();
    const backup = await exportFrom(source.server, source.cookie);
    const { server, cookie } = await runningFarm();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const excluded = structuredClone(backup);
    (excluded.boards[0] as Backup["boards"][number]).settings.excluded = true;
    await importInto(server, cookie, excluded);
    expect(statusOf(server, "c6-aaaaaa")).toBe("disabled");
    expect(settingsOf(server, "c6-aaaaaa")?.excluded).toBe(true);
    await importInto(server, cookie, backup);
    expect(statusOf(server, "c6-aaaaaa")).toBe("free");
    expect(settingsOf(server, "c6-aaaaaa")?.excluded).toBe(false);
  });

  it("leaves out what does not fit the farm, each with its reason", async () => {
    const source = await sourceFarm();
    const backup = structuredClone(await exportFrom(source.server, source.cookie));
    const { server, cookie } = await runningFarm();
    const ownKey = await createToken(server, cookie, "own");
    const own = server.repo.db.select().from(apikey).where(eq(apikey.name, "own")).get();
    // Another board with the backup board's ID, and another hub at the backup slot's hub path.
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    server.repo.db.update(board).set({ fingerprintValue: "mac-other" }).where(eq(board.id, "c6-aaaaaa")).run();
    (backup.slots[0] as Backup["slots"][number]).hub.vid = "1a40";
    // A board known by its slot on a hub this farm has never seen.
    backup.boards.push({
      ...(backup.boards[0] as Backup["boards"][number]),
      id: "serial-0f9e8d",
      family: "generic-serial",
      chip: null,
      fingerprint: { kind: "slot", value: "3-1:2:1a86:7523" },
    });
    const [laptop, ci] = backup.tokens as [Backup["tokens"][number], Backup["tokens"][number]];
    laptop.expiresAt = "2026-01-01T00:00:00.000Z";
    ci.id = own?.id as string;

    const preview = await importInto(server, cookie, backup);
    expect(preview.changes.filter((each) => each.section !== "settings" && each.section !== "account")).toEqual([
      {
        section: "boards",
        target: "c6-aaaaaa",
        action: "skip",
        detail: "Board ID c6-aaaaaa belongs to another board here, with another fingerprint.",
      },
      {
        section: "boards",
        target: "serial-0f9e8d",
        action: "skip",
        detail:
          "Its fingerprint is its slot (3-1:2:1a86:7523), and this farm has no hub at 3-1: plugged in here, it is a new board.",
      },
      {
        section: "slots",
        target: "1-2:1",
        action: "skip",
        detail: "Another hub (0bda:5411) is at 1-2 here; the result holds for the hub it was taken on (1a40:5411).",
      },
      {
        section: "tokens",
        target: "laptop-claude",
        action: "skip",
        detail: "It expired at 2026-01-01T00:00:00.000Z.",
      },
      {
        section: "tokens",
        target: "ci-runner",
        action: "skip",
        detail: `A token with ID ${own?.id} exists here with another key.`,
      },
    ]);
    expect(server.repo.db.select().from(board).all()).toHaveLength(1);
    expect((await call(server, "/api/v1/leases", { token: ownKey })).status).toBe(200);
  });

  it("leaves out tokens on a farm without an account", async () => {
    const source = await sourceFarm();
    const backup = await exportFrom(source.server, source.cookie);
    const { server } = await startTestServer();
    const answer = await post(server, "/api/v1/backup/preview", backup);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const tokens = BackupPreviewSchema.parse(answer.body).changes.filter((each) => each.section === "tokens");
    expect(tokens.map((each) => each.detail)).toEqual([
      "This farm has no account to own it.",
      "This farm has no account to own it.",
    ]);
  });

  it("puts an imported token with an expiry on the expiry schedule", async () => {
    const source = await sourceFarm();
    const backup = structuredClone(await exportFrom(source.server, source.cookie));
    const clock = new FakeClock(new Date());
    const { server, cookie } = await runningFarm({ clock });
    (backup.tokens[1] as Backup["tokens"][number]).expiresAt = new Date(
      clock.now().getTime() + 10 * 60_000,
    ).toISOString();
    await importInto(server, cookie, backup);
    expect((await call(server, "/api/v1/leases", { token: source.ci })).status).toBe(200);
    clock.advance(11 * 60_000);
    expect(server.repo.db.select().from(apikey).where(eq(apikey.name, "ci-runner")).get()).toBeUndefined();
    expect((await call(server, "/api/v1/leases", { token: source.ci })).status).toBe(401);
  });

  it("refuses a body over the limit before reading it, also on the public routes", async () => {
    const { server } = await authServer();
    const big = { format: "boardyard-backup", padding: "x".repeat(MAX_BACKUP_BYTES) };
    const answer = await post(server, "/api/v1/first-run/restore/preview", big);
    expect(answer.status).toBe(413);
    expect(errorOf(answer)).toMatchObject({ code: "payload_too_large", details: { limit: MAX_BACKUP_BYTES } });
  });

  it("refuses to export a farm whose backup would not import", async () => {
    const source = await sourceFarm();
    source.server.repo.setSetting("maxDuration", 10_000_000, new Date());
    const answer = await call(source.server, "/api/v1/backup", { cookie: source.cookie });
    expect(answer.status).toBe(500);
    expect(errorOf(answer).message).toMatch(
      /^The backup of this farm would not import \(settings\.lease\.maxDuration: /,
    );
  });
});
