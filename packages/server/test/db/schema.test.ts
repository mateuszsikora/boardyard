import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateSQLiteDrizzleJson, generateSQLiteMigration } from "drizzle-kit/api";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../../src/db/migrate.ts";
import * as schema from "../../src/db/schema.ts";

describe("schema", () => {
  it("matches the last migration, so no change to schema.ts lacks its migration", async () => {
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as {
      entries: { idx: number }[];
    };
    const last = journal.entries.at(-1);
    expect(last).toBeDefined();
    const snapshotFile = `${String(last?.idx).padStart(4, "0")}_snapshot.json`;
    const snapshot = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta", snapshotFile), "utf8"));

    const statements = await generateSQLiteMigration(snapshot, await generateSQLiteDrizzleJson(schema));

    expect(statements, "run `pnpm --filter @boardyard/server db:generate` and commit drizzle/").toEqual([]);
  });
});
