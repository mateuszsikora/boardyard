import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BACKUP_DIR, KEPT_BACKUPS, listBackups } from "../../src/db/backup.ts";
import { DATABASE_FILE, openDatabase, openSqlite } from "../../src/db/client.ts";
import { MIGRATIONS_FOLDER, MIGRATIONS_TABLE, MigrationError } from "../../src/db/migrate.ts";
import { migrationsWith, tempDir } from "./helpers.ts";

const TABLES = [
  "account",
  "apikey",
  "board",
  "board_health",
  "board_interface",
  "board_settings",
  "event",
  "hub",
  "idempotency_key",
  "lease",
  "lease_item",
  "log_segment",
  "operation",
  "resource",
  "session",
  "setting",
  "sim_board",
  "slot",
  "ticket",
  "ticket_item",
  "user",
  "verification",
];

const at = (iso: string) => () => new Date(iso);

/** The number of migrations the server ships: the schema version of a new database. */
const SHIPPED = (
  JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as { entries: unknown[] }
).entries.length;
/** The name of a backup taken at `time` (compact UTC) of a database at schema version `version`. */
const backupName = (time: string, version: number) => `boardyard-${time}-schema${version}.db`;

function tables(path: string): string[] {
  const sqlite = openSqlite(path);
  try {
    return (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
  } finally {
    sqlite.close();
  }
}

function columns(path: string, table: string): string[] {
  const sqlite = openSqlite(path);
  try {
    return (sqlite.pragma(`table_info(${table})`) as { name: string }[]).map((column) => column.name);
  } finally {
    sqlite.close();
  }
}

function settingKeys(path: string): string[] {
  const sqlite = openSqlite(path);
  try {
    return (sqlite.prepare("SELECT key FROM setting ORDER BY key").all() as { key: string }[]).map((row) => row.key);
  } finally {
    sqlite.close();
  }
}

function schemaVersion(path: string): number {
  const sqlite = openSqlite(path);
  try {
    return (sqlite.prepare(`SELECT count(*) AS n FROM "${MIGRATIONS_TABLE}"`).get() as { n: number }).n;
  } finally {
    sqlite.close();
  }
}

/** Creates the database with the shipped migrations and one setting row, then closes it cleanly. */
async function databaseAtCurrentVersion(dataDir: string): Promise<string> {
  const opened = await openDatabase({ dataDir, now: at("2026-11-01T00:00:00Z") });
  opened.sqlite.prepare("INSERT INTO setting (key, value, updated_at) VALUES ('maxDuration', '7200', 0)").run();
  opened.close();
  return opened.path;
}

/**
 * Runs one migration per day in `days` (November 2026), each server shipping one more migration than the last,
 * so each run backs up once. `shipped` counts the extra migrations already applied. Returns the opened handles.
 */
async function backUpOnDays(dataDir: string, days: number[], shipped = 0) {
  const results = [];
  for (const [i, day] of days.entries()) {
    const count = shipped + i + 1;
    const steps = Array.from({ length: count }, (_, n) => `CREATE TABLE \`t${n}\` (\`a\` integer);`);
    const opened = await openDatabase({
      dataDir,
      migrationsFolder: migrationsWith(...steps),
      now: at(`2026-11-${String(day).padStart(2, "0")}T00:00:00Z`),
    });
    opened.close();
    results.push(opened);
  }
  return results;
}

describe("openDatabase", () => {
  it("creates the database in WAL mode with all tables on an empty data directory", async () => {
    const dataDir = join(tempDir(), "data");
    const opened = await openDatabase({ dataDir });
    try {
      expect(opened.path).toBe(join(dataDir, DATABASE_FILE));
      expect(opened.sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(opened.sqlite.pragma("synchronous", { simple: true })).toBe(2); // FULL
      expect(opened.sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(opened.migration).toEqual({ applied: SHIPPED, schemaVersion: SHIPPED, backupPath: null });
    } finally {
      opened.close();
    }
    expect(tables(opened.path)).toEqual([MIGRATIONS_TABLE, ...TABLES].sort());
    expect(existsSync(join(dataDir, BACKUP_DIR))).toBe(false);
  });

  it("backs up before applying pending migrations, and the copy has the old schema", async () => {
    const dataDir = tempDir();
    const path = await databaseAtCurrentVersion(dataDir);
    const next = migrationsWith("ALTER TABLE `setting` ADD `scope` text;");

    const opened = await openDatabase({ dataDir, migrationsFolder: next, now: at("2026-11-27T10:15:00.123Z") });
    opened.close();

    const backup = join(dataDir, BACKUP_DIR, backupName("20261127T101500123Z", SHIPPED));
    expect(opened.migration).toEqual({ applied: 1, schemaVersion: SHIPPED + 1, backupPath: backup });
    expect(await listBackups(join(dataDir, BACKUP_DIR))).toEqual([backupName("20261127T101500123Z", SHIPPED)]);
    expect(columns(backup, "setting")).not.toContain("scope");
    expect(schemaVersion(backup)).toBe(SHIPPED);
    expect(settingKeys(backup)).toEqual(["maxDuration"]);
    // Version N+1 opens the database of version N with its data.
    expect(columns(path, "setting")).toContain("scope");
    expect(schemaVersion(path)).toBe(SHIPPED + 1);
    expect(settingKeys(path)).toEqual(["maxDuration"]);
  });

  it("takes no backup when no migration is pending", async () => {
    const dataDir = tempDir();
    await databaseAtCurrentVersion(dataDir);
    const opened = await openDatabase({ dataDir });
    opened.close();
    expect(opened.migration).toEqual({ applied: 0, schemaVersion: SHIPPED, backupPath: null });
    expect(await listBackups(join(dataDir, BACKUP_DIR))).toEqual([]);
  });

  it("backs up a transaction that is committed only in the WAL file", async () => {
    const dataDir = tempDir();
    const crashed = await openDatabase({ dataDir });
    crashed.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    crashed.sqlite.pragma("wal_autocheckpoint = 0");
    crashed.sqlite.prepare("INSERT INTO setting (key, value, updated_at) VALUES ('inWalOnly', '1', 0)").run();
    // The connection stays open, as after a power loss, so the WAL is never checkpointed into the main file.
    try {
      const mainFileOnly = join(tempDir(), DATABASE_FILE);
      copyFileSync(crashed.path, mainFileOnly);
      expect(settingKeys(mainFileOnly)).toEqual([]);

      const opened = await openDatabase({
        dataDir,
        migrationsFolder: migrationsWith("CREATE TABLE `extra` (`a` integer);"),
      });
      opened.close();
      expect(opened.migration.backupPath).not.toBeNull();
      expect(settingKeys(opened.migration.backupPath as string)).toEqual(["inWalOnly"]);
    } finally {
      crashed.close();
    }
  });

  it("rolls a failing migration back and names the backup in the error", async () => {
    const dataDir = tempDir();
    const path = await databaseAtCurrentVersion(dataDir);
    const broken = migrationsWith(
      "CREATE TABLE `half_done` (`a` integer);\n--> statement-breakpoint\nINSERT INTO `nope` VALUES (1);",
    );

    const failure = await openDatabase({ dataDir, migrationsFolder: broken, now: at("2026-11-27T10:15:00Z") }).then(
      () => undefined,
      (error: unknown) => error,
    );

    const backup = join(dataDir, BACKUP_DIR, backupName("20261127T101500000Z", SHIPPED));
    expect(failure).toBeInstanceOf(MigrationError);
    expect((failure as MigrationError).backupPath).toBe(backup);
    expect((failure as MigrationError).message).toBe(
      "Database migration failed: no such table: nope. The database was left as it was; a copy taken before " +
        `the migration is ${backup}.`,
    );
    expect(tables(path)).not.toContain("half_done");
    expect(schemaVersion(path)).toBe(SHIPPED);
    expect(settingKeys(path)).toEqual(["maxDuration"]);
    expect(tables(backup)).toEqual(tables(path));

    // The same server version starts again on the untouched database.
    const reopened = await openDatabase({ dataDir });
    reopened.close();
    expect(reopened.migration).toEqual({ applied: 0, schemaVersion: SHIPPED, backupPath: null });
  });

  it("rolls back a migration that leaves a foreign key dangling", async () => {
    const dataDir = tempDir();
    const path = await databaseAtCurrentVersion(dataDir);
    const dangling = migrationsWith("INSERT INTO `board_settings` (`board_id`, `updated_at`) VALUES ('c6-a1b2c3', 0);");
    await expect(openDatabase({ dataDir, migrationsFolder: dangling })).rejects.toThrow(
      /^Database migration failed: foreign key check failed after migrating: .*board_settings/,
    );
    expect(schemaVersion(path)).toBe(SHIPPED);
  });

  it("refuses a database migrated by a newer server", async () => {
    const dataDir = tempDir();
    const opened = await openDatabase({
      dataDir,
      migrationsFolder: migrationsWith("CREATE TABLE `extra` (`a` integer);"),
    });
    opened.close();
    await expect(openDatabase({ dataDir })).rejects.toThrow(
      `The database ${opened.path} was migrated by a newer boardyard (schema version ${SHIPPED + 1}; this server knows ${SHIPPED}). ` +
        `Run the newer version, or restore a backup from ${join(dataDir, BACKUP_DIR)}.`,
    );
  });

  it(`keeps the newest ${KEPT_BACKUPS} backups`, async () => {
    const dataDir = tempDir();
    await databaseAtCurrentVersion(dataDir);
    await backUpOnDays(dataDir, [21]);
    // What SQLite leaves next to a backup someone opened read-only.
    const oldest = join(dataDir, BACKUP_DIR, backupName("20261121T000000000Z", SHIPPED));
    for (const suffix of ["-wal", "-shm"]) writeFileSync(`${oldest}${suffix}`, "");
    await backUpOnDays(dataDir, [22, 23, 24], 1);
    expect(await listBackups(join(dataDir, BACKUP_DIR))).toEqual([
      backupName("20261122T000000000Z", SHIPPED + 1),
      backupName("20261123T000000000Z", SHIPPED + 2),
      backupName("20261124T000000000Z", SHIPPED + 3),
    ]);
    expect(existsSync(`${oldest}-wal`)).toBe(false);
    expect(existsSync(`${oldest}-shm`)).toBe(false);
  });

  it("keeps the backup just written when the clock is behind the older backups", async () => {
    const dataDir = tempDir();
    await databaseAtCurrentVersion(dataDir);
    await backUpOnDays(dataDir, [22, 23, 24]);
    // After a power loss the RPi's clock lags until NTP syncs (plan KTD3), so the new name sorts first.
    const [opened] = await backUpOnDays(dataDir, [20], 3);
    expect(opened?.migration.backupPath).toBe(
      join(dataDir, BACKUP_DIR, backupName("20261120T000000000Z", SHIPPED + 3)),
    );
    expect(existsSync(opened?.migration.backupPath as string)).toBe(true);
    expect(await listBackups(join(dataDir, BACKUP_DIR))).toEqual([
      backupName("20261120T000000000Z", SHIPPED + 3),
      backupName("20261123T000000000Z", SHIPPED + 1),
      backupName("20261124T000000000Z", SHIPPED + 2),
    ]);
  });

  it("removes the .partial file of an interrupted backup on the next backup and leaves other files alone", async () => {
    const dataDir = tempDir();
    await databaseAtCurrentVersion(dataDir);
    const backups = join(dataDir, BACKUP_DIR);
    mkdirSync(backups);
    writeFileSync(join(backups, `${backupName("20261101T000000000Z", SHIPPED)}.partial`), "half a copy");
    writeFileSync(join(backups, "notes.txt"), "mine");

    await backUpOnDays(dataDir, [27]);

    expect(existsSync(join(backups, `${backupName("20261101T000000000Z", SHIPPED)}.partial`))).toBe(false);
    expect(readFileSync(join(backups, "notes.txt"), "utf8")).toBe("mine");
    expect(await listBackups(backups)).toEqual([backupName("20261127T000000000Z", SHIPPED)]);
  });

  it("removes old .partial files before backing up, so they cannot make the backup fail", async () => {
    const dataDir = tempDir();
    const path = await databaseAtCurrentVersion(dataDir);
    const backups = join(dataDir, BACKUP_DIR);
    mkdirSync(backups);
    writeFileSync(join(backups, `${backupName("20261101T000000000Z", SHIPPED)}.partial`), "half a copy");
    // A non-empty directory where the new backup goes makes this backup fail after the cleanup.
    mkdirSync(join(backups, backupName("20261127T000000000Z", SHIPPED), "blocker"), { recursive: true });

    await expect(
      openDatabase({
        dataDir,
        migrationsFolder: migrationsWith("CREATE TABLE `extra` (`a` integer);"),
        now: at("2026-11-27T00:00:00Z"),
      }),
    ).rejects.toThrow(/^Database backup before migration failed: /);

    expect(existsSync(join(backups, `${backupName("20261101T000000000Z", SHIPPED)}.partial`))).toBe(false);
    expect(existsSync(join(backups, `${backupName("20261127T000000000Z", SHIPPED)}.partial`))).toBe(false);
    expect(schemaVersion(path)).toBe(SHIPPED);
  });

  it("applies nothing when the backup fails, and says so", async () => {
    const dataDir = tempDir();
    const path = await databaseAtCurrentVersion(dataDir);
    writeFileSync(join(dataDir, BACKUP_DIR), "a file where the backups directory should be");

    const failure = await openDatabase({
      dataDir,
      migrationsFolder: migrationsWith("CREATE TABLE `extra` (`a` integer);"),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(MigrationError);
    expect((failure as MigrationError).backupPath).toBeNull();
    expect((failure as MigrationError).message).toMatch(
      /^Database backup before migration failed: .+\. No migration was applied; the database was left as it was\.$/,
    );
    expect(schemaVersion(path)).toBe(SHIPPED);
    expect(tables(path)).not.toContain("extra");
  });

  it("rebuilds a parent table without deleting its children through ON DELETE CASCADE", async () => {
    const dataDir = tempDir();
    const path = await databaseAtCurrentVersion(dataDir);
    const sqlite = openSqlite(path);
    sqlite.exec(`
      INSERT INTO hub (path, vid, pid, first_seen_at) VALUES ('1-2', '1a40', '0101', 0);
      INSERT INTO slot (id, hub_path, port, first_seen_at) VALUES ('1-2:1', '1-2', 1, 0);
      INSERT INTO board (id, family, chip, fingerprint_kind, fingerprint_value, status, first_seen_at, last_seen_at)
        VALUES ('c6-a1b2c3', 'esp', 'esp32c6', 'mac', '40:4c:ca:00:00:01', 'free', 0, 0);
      INSERT INTO board_settings (board_id, tags, updated_at) VALUES ('c6-a1b2c3', '["psram"]', 0);
      INSERT INTO board_interface (board_id, type, slot_id, vid, pid, last_seen_at)
        VALUES ('c6-a1b2c3', 'uart', '1-2:1', '10c4', 'ea60', 0);
    `);
    sqlite.close();

    // The statements drizzle-kit generates when SQLite cannot ALTER a column of `board`.
    const create = /CREATE TABLE `board` \([^;]*?\n\);/.exec(
      readFileSync(join(MIGRATIONS_FOLDER, "0000_initial.sql"), "utf8"),
    )?.[0];
    expect(create).toBeDefined();
    const cols = [...(create as string).matchAll(/^\t`(\w+)`/gm)].map((match) => `\`${match[1]}\``).join(", ");
    const rebuild = [
      "PRAGMA foreign_keys=OFF;",
      (create as string).replace("CREATE TABLE `board`", "CREATE TABLE `__new_board`"),
      `INSERT INTO \`__new_board\`(${cols}) SELECT ${cols} FROM \`board\`;`,
      "DROP TABLE `board`;",
      "ALTER TABLE `__new_board` RENAME TO `board`;",
      "PRAGMA foreign_keys=ON;",
      "CREATE UNIQUE INDEX `board_fingerprint` ON `board` (`fingerprint_kind`,`fingerprint_value`);",
    ].join("\n--> statement-breakpoint\n");

    const opened = await openDatabase({ dataDir, migrationsFolder: migrationsWith(rebuild) });
    try {
      expect(opened.migration.applied).toBe(1);
      expect(opened.sqlite.prepare("SELECT board_id, tags FROM board_settings").all()).toEqual([
        { board_id: "c6-a1b2c3", tags: '["psram"]' },
      ]);
      expect(opened.sqlite.prepare("SELECT board_id, type FROM board_interface").all()).toEqual([
        { board_id: "c6-a1b2c3", type: "uart" },
      ]);
      expect(opened.sqlite.pragma("foreign_key_list(board_settings)")).toMatchObject([
        { table: "board", from: "board_id", to: "id", on_delete: "CASCADE" },
      ]);
    } finally {
      opened.close();
    }
  });
});

describe("openSqlite", () => {
  it("refuses a database SQLite cannot switch to WAL mode", () => {
    expect(() => openSqlite(":memory:")).toThrow(
      "SQLite could not switch :memory: to WAL mode (journal mode is memory); the data directory must be on a local " +
        "file system.",
    );
  });
});
