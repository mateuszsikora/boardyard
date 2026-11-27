// Migrations at startup, preceded by a backup (plan U3, R28). Documented in docs/features/server-technical.md.
//
// The migrations are the SQL files drizzle-kit writes to packages/server/drizzle/, read with drizzle's own
// reader and recorded in drizzle's table (`__drizzle_migrations`), so drizzle-kit and this runner agree on what
// is applied. The runner is ours rather than drizzle's `migrate()` so it can back up first, keep foreign keys off
// while a table is rebuilt (SQLite ignores `PRAGMA foreign_keys` inside a transaction), and check them before
// committing. With foreign keys off, `ON DELETE CASCADE` does not fire inside a migration either: a data
// migration that deletes parent rows deletes their children itself, or the foreign key check rolls it back.

import { fileURLToPath } from "node:url";
import type BetterSqlite3 from "better-sqlite3";
import { type MigrationMeta, readMigrationFiles } from "drizzle-orm/migrator";
import { backupDatabase } from "./backup.ts";

/** The migrations shipped with the server. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** drizzle's table of applied migrations: one row per migration, `created_at` is the journal's `when`. */
export const MIGRATIONS_TABLE = "__drizzle_migrations";

export type MigrationOptions = {
  /** Folder with `meta/_journal.json` and the SQL files; MIGRATIONS_FOLDER by default. */
  migrationsFolder?: string;
  /** Where backups go. */
  backupDir: string;
  now: Date;
};

export type MigrationResult = {
  /** Migrations applied by this run. */
  applied: number;
  /** Migrations applied to the database in total, after this run. */
  schemaVersion: number;
  /** The backup taken before migrating; null when nothing was pending or the database was empty. */
  backupPath: string | null;
};

/** A migration failed and was rolled back, or the database is newer than this server. */
export class MigrationError extends Error {
  readonly backupPath: string | null;

  constructor(message: string, options: { backupPath: string | null; cause?: unknown }) {
    super(message, { cause: options.cause });
    this.name = "MigrationError";
    this.backupPath = options.backupPath;
  }
}

type Applied = { count: number; lastCreatedAt: number | null };

function appliedMigrations(sqlite: BetterSqlite3.Database): Applied {
  const table = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(MIGRATIONS_TABLE) as unknown;
  if (table === undefined) return { count: 0, lastCreatedAt: null };
  const row = sqlite
    .prepare(`SELECT count(*) AS count, max(CAST(created_at AS INTEGER)) AS last FROM "${MIGRATIONS_TABLE}"`)
    .get() as { count: number; last: number | null };
  return { count: row.count, lastCreatedAt: row.last };
}

function isEmpty(sqlite: BetterSqlite3.Database): boolean {
  const row = sqlite.prepare("SELECT count(*) AS count FROM sqlite_master").get() as { count: number };
  return row.count === 0;
}

/** Same rule as drizzle's migrator: a migration is pending when it is newer than the last one applied. */
function pendingAfter(applied: Applied, migrations: MigrationMeta[]): MigrationMeta[] {
  const { lastCreatedAt } = applied;
  return migrations.filter((migration) => lastCreatedAt === null || migration.folderMillis > lastCreatedAt);
}

/** The migrations of `migrations` that the database has not applied yet. */
export function pendingMigrations(sqlite: BetterSqlite3.Database, migrations: MigrationMeta[]): MigrationMeta[] {
  return pendingAfter(appliedMigrations(sqlite), migrations);
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Applies the pending migrations in one transaction. When something is pending and the database is not empty,
 * it is first backed up with backupDatabase; a failed backup throws a MigrationError before anything is applied.
 * The applied set is read again under the write lock, so a database another process migrated in the meantime is
 * not migrated twice. A failure rolls the transaction back, so the database stays as it was, and throws a
 * MigrationError that names the backup.
 */
export async function migrateDatabase(
  sqlite: BetterSqlite3.Database,
  options: MigrationOptions,
): Promise<MigrationResult> {
  const migrations = readMigrationFiles({ migrationsFolder: options.migrationsFolder ?? MIGRATIONS_FOLDER });
  const applied = appliedMigrations(sqlite);
  const known = migrations.at(-1)?.folderMillis ?? 0;
  const refuseNewer = (current: Applied, backupPath: string | null) => {
    if (current.lastCreatedAt !== null && current.lastCreatedAt > known) {
      throw new MigrationError(
        `The database ${sqlite.name} was migrated by a newer boardyard (schema version ${current.count}; this ` +
          `server knows ${migrations.length}). Run the newer version, or restore a backup from ${options.backupDir}.`,
        { backupPath },
      );
    }
  };
  refuseNewer(applied, null);
  if (pendingAfter(applied, migrations).length === 0) {
    return { applied: 0, schemaVersion: applied.count, backupPath: null };
  }

  let backupPath: string | null = null;
  if (!isEmpty(sqlite)) {
    try {
      backupPath = await backupDatabase(sqlite, {
        dir: options.backupDir,
        schemaVersion: applied.count,
        now: options.now,
      });
    } catch (error) {
      throw new MigrationError(
        `Database backup before migration failed: ${describe(error)}. No migration was applied; the database was ` +
          "left as it was.",
        { backupPath: null, cause: error },
      );
    }
  }

  let result: MigrationResult;
  sqlite.pragma("foreign_keys = OFF");
  try {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      // Read again under the write lock: the backup awaited, and another process may have migrated meanwhile.
      const current = appliedMigrations(sqlite);
      refuseNewer(current, backupPath);
      const pending = pendingAfter(current, migrations);
      if (pending.length === 0) {
        sqlite.exec("ROLLBACK");
        return { applied: 0, schemaVersion: current.count, backupPath };
      }
      sqlite.exec(
        `CREATE TABLE IF NOT EXISTS "${MIGRATIONS_TABLE}" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`,
      );
      const record = sqlite.prepare(`INSERT INTO "${MIGRATIONS_TABLE}" ("hash", "created_at") VALUES (?, ?)`);
      for (const migration of pending) {
        for (const statement of migration.sql) {
          if (statement.trim() !== "") sqlite.exec(statement);
        }
        record.run(migration.hash, migration.folderMillis);
      }
      const violations = sqlite.pragma("foreign_key_check") as unknown[];
      if (violations.length > 0) {
        throw new Error(`foreign key check failed after migrating: ${JSON.stringify(violations.slice(0, 5))}`);
      }
      sqlite.exec("COMMIT");
      result = { applied: pending.length, schemaVersion: current.count + pending.length, backupPath };
    } catch (error) {
      if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    const cause = describe(error);
    const kept =
      backupPath === null
        ? "The database was left as it was."
        : `The database was left as it was; a copy taken before the migration is ${backupPath}.`;
    throw new MigrationError(`Database migration failed: ${cause}. ${kept}`, { backupPath, cause: error });
  } finally {
    sqlite.pragma("foreign_keys = ON");
  }
  return result;
}
