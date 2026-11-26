import { defineConfig } from "vitest/config";

// One Vitest project per package. The documentation tooling in scripts/ is tested with node:test
// instead (docs/decisions/docs.md), so it is not a project here.
export default defineConfig({
  test: {
    projects: ["packages/*"],
    passWithNoTests: true,
  },
});
