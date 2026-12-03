// The web UI's Vitest project (docs/guides/testing.md): the Vite configuration (React's JSX transform) with the
// tests' settings. The tests run in Node: they drive the live layer and the router without rendering a page.

import { defineProject, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

export default mergeConfig(
  viteConfig,
  defineProject({
    test: {
      name: "@boardyard/web",
      environment: "node",
    },
  }),
);
