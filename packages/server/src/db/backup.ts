// Pre-migration backups of the database (plan U3, R28). Documented in docs/features/server-technical.md.

import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type BetterSqlite3 from "better-sqlite3";

/** Directory under the data directory that holds the backups. */
export const BACKUP_DIR = "backups";

/** How many backups are kept; older ones are deleted after a new one is written. */
export const KEPT_BACKUPS = 3;

/** `boardyard-<UTC time>-schema<N>.db`; the time comes first, so names sort oldest first. */
const BACKUP_NAME = /^boardyard-\d{8}T\d{9}Z-schema\d+\.db$/;

/** A backup that was still being written when the process died. */
const PARTIAL_NAME = /^boardyard-\d{8}T\d{9}Z-schema\d+\.db\.partial$/;

/** `boardyard-20261127T101500123Z-schema1.db` for schema version 1 at 2026-11-27T10:15:00.123Z. */
export function backupFileName(schemaVersion: number, at: Date): string {
  const stamp = at.toISOString().replace(/[-:.]/g, "");
  return `boardyard-${stamp}-schema${schemaVersion}.db`;
}

/**
 * Copies the database with SQLite's online backup, which reads through the connection and so includes
 * transactions committed to the WAL file but not yet checkpointed; a copy of the main file would miss them.
 * The copy is written under a temporary name and renamed when complete. `.partial` files an interrupted backup
 * left behind are deleted first, so they cannot fill the disk this backup needs; one server owns a data
 * directory, so none is being written now. Returns the backup's path, which pruning never deletes, even when a
 * clock that is behind (no RTC, plan KTD3) names it older than the others.
 */
export async function backupDatabase(
  sqlite: BetterSqlite3.Database,
  options: { dir: string; schemaVersion: number; now: Date },
): Promise<string> {
  // A directory created now is only durable once its parent's entry is flushed too.
  if ((await mkdir(options.dir, { recursive: true })) !== undefined) await syncDirectory(dirname(options.dir));
  for (const name of (await fileNames(options.dir)).filter((file) => PARTIAL_NAME.test(file))) {
    await rm(join(options.dir, name), { force: true });
  }
  const path = join(options.dir, backupFileName(options.schemaVersion, options.now));
  const partial = `${path}.partial`;
  try {
    await sqlite.backup(partial);
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  try {
    await syncDirectory(options.dir);
  } catch (error) {
    // The caller reports no backup, so none may stay behind under a final name.
    await rm(path, { force: true });
    throw error;
  }
  await pruneBackups(options.dir, KEPT_BACKUPS, { protect: basename(path) });
  return path;
}

/**
 * Flushes `dir` itself, so the rename that made the backup final survives a power loss before the migration
 * commits. Platforms that cannot open or fsync a directory (Windows, some file systems) skip it.
 */
async function syncDirectory(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(dir, "r");
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EISDIR" && code !== "EPERM" && code !== "EINVAL" && code !== "ENOTSUP") throw error;
  } finally {
    await handle?.close();
  }
}

/** The file names in `dir`; none when it does not exist. */
async function fileNames(dir: string): Promise<string[]> {
  return readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

/** Backups in `dir`, oldest first, as file names. Files that are not backups are ignored. */
export async function listBackups(dir: string): Promise<string[]> {
  return (await fileNames(dir)).filter((name) => BACKUP_NAME.test(name)).sort();
}

/**
 * Deletes all but the newest `keep` backups in `dir`, by name. With `protect`, that backup is kept whatever its
 * name, together with the newest `keep - 1` of the others. A deleted backup's `-wal` and `-shm` files, which
 * SQLite creates when someone opens the backup, are deleted with it. Other files stay.
 */
export async function pruneBackups(dir: string, keep: number, options: { protect?: string } = {}): Promise<void> {
  const names = await listBackups(dir);
  const protect = options.protect !== undefined && names.includes(options.protect) ? options.protect : undefined;
  const others = names.filter((name) => name !== protect);
  const room = Math.max(0, protect === undefined ? keep : keep - 1);
  const stale = others.slice(0, Math.max(0, others.length - room));
  for (const name of stale) {
    for (const file of [name, `${name}-wal`, `${name}-shm`]) await rm(join(dir, file), { force: true });
  }
}
