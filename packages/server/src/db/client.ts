// Opening the database: the SQLite file in the data directory, its pragmas, the migrations, and the Drizzle
// handle (plan U3, KTD2). Documented in docs/features/server-technical.md.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { BACKUP_DIR } from "./backup.ts";
import { type MigrationResult, migrateDatabase } from "./migrate.ts";
import * as schema from "./schema.ts";

/** File name of the database in the data directory. */
export const DATABASE_FILE = "boardyard.db";

/** How long a statement waits for a lock held by another connection (the admin CLI, a backup) before failing. */
export const BUSY_TIMEOUT_MS = 5000;

export type Database = BetterSQLite3Database<typeof schema>;

export type OpenDatabase = {
  /** The Drizzle handle the repository layer uses. */
  db: Database;
  /** The underlying connection, for pragmas and backups. */
  sqlite: BetterSqlite3.Database;
  path: string;
  migration: MigrationResult;
  close: () => void;
};

/**
 * Opens a SQLite file with the server's pragmas: a busy timeout first, so the switch to WAL waits for a lock too;
 * WAL, so readers never block the writer and a power loss cannot corrupt the file, refused when SQLite cannot
 * switch (a network file system, an in-memory database); `synchronous = FULL`, so a committed transaction (a lease
 * ID handed to an agent) survives a power loss (plan KTD2); and foreign keys on.
 */
export function openSqlite(path: string): BetterSqlite3.Database {
  const sqlite = new BetterSqlite3(path);
  try {
    sqlite.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const mode = sqlite.pragma("journal_mode = WAL", { simple: true });
    if (mode !== "wal") {
      throw new Error(
        `SQLite could not switch ${path} to WAL mode (journal mode is ${String(mode)}); the data directory must be ` +
          "on a local file system.",
      );
    }
    sqlite.pragma("synchronous = FULL");
    sqlite.pragma("foreign_keys = ON");
  } catch (error) {
    sqlite.close();
    throw error;
  }
  return sqlite;
}

/**
 * Opens `<dataDir>/boardyard.db`, creating the directory and the file when missing, and applies pending
 * migrations after backing the database up to `<dataDir>/backups/` (migrateDatabase). Throws a MigrationError
 * when migrating fails; the caller reports its message and exits.
 */
export async function openDatabase(options: {
  dataDir: string;
  now?: () => Date;
  migrationsFolder?: string;
}): Promise<OpenDatabase> {
  mkdirSync(options.dataDir, { recursive: true });
  const path = join(options.dataDir, DATABASE_FILE);
  const sqlite = openSqlite(path);
  try {
    const migration = await migrateDatabase(sqlite, {
      backupDir: join(options.dataDir, BACKUP_DIR),
      now: (options.now ?? (() => new Date()))(),
      ...(options.migrationsFolder === undefined ? {} : { migrationsFolder: options.migrationsFolder }),
    });
    return { db: drizzle(sqlite, { schema }), sqlite, path, migration, close: () => sqlite.close() };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}
