// Vite configuration of the web UI (docs/features/web-ui-technical.md, docs/guides/development.md). `vite build`
// writes the SPA to dist/, which the server serves; `vite` serves it with hot reload and passes /api and /healthz to
// the server named by BOARDYARD_DEV_SERVER (http://localhost:8080 by default), WebSockets included.

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const server = process.env.BOARDYARD_DEV_SERVER ?? "http://localhost:8080";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // No inline scripts or data: URLs, so the server's Content-Security-Policy (default-src 'self') allows the build.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    // One bundle of about 600 kB (190 kB compressed), React and zod included, served over the home network.
    chunkSizeWarningLimit: 1024,
  },
  server: {
    proxy: {
      "/api": { target: server, ws: true },
      "/healthz": { target: server },
    },
  },
});
