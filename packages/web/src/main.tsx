// The web UI's entry point (plan U24; docs/features/web-ui-technical.md): starts the theme, then renders the app into
// #root.

// First, before any module that builds a zod schema.
import "./zod-config.ts";

import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createWebApp } from "./app.ts";
import { startTheme } from "./lib/theme.ts";
import "./index.css";

startTheme();
const { queryClient, router } = createWebApp();
const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
