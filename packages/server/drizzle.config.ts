// drizzle-kit configuration: `pnpm --filter @boardyard/server db:generate` writes a migration for every change
// to src/db/schema.ts into drizzle/ (docs/features/server-technical.md).

import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
