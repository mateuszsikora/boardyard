// Shared helpers of the database tests: temporary data directories and migration folders with extra migrations.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { MIGRATIONS_FOLDER } from "../../src/db/migrate.ts";

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh directory under the OS temp directory, removed after the test. */
export function tempDir(prefix = "boardyard-db-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

type Journal = { entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[] };

/**
 * A copy of the shipped migrations plus one SQL migration per entry of `extra`, each newer than the last, as the
 * next version of the server would ship them. Returns the folder.
 */
export function migrationsWith(...extra: string[]): string {
  const folder = join(tempDir("boardyard-migrations-"), "drizzle");
  cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
  for (const statements of extra) {
    const last = journal.entries.at(-1);
    if (last === undefined) throw new Error("the shipped journal has no entries");
    const idx = last.idx + 1;
    const tag = `${String(idx).padStart(4, "0")}_test`;
    writeFileSync(join(folder, `${tag}.sql`), statements);
    journal.entries.push({ idx, version: last.version, when: last.when + 1000, tag, breakpoints: true });
  }
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return folder;
}
