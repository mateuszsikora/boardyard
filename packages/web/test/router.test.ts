// @vitest-environment jsdom
// The router runs as in a browser: it follows redirects only where a document exists.

import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveSocket } from "../src/api/live.ts";
import { createWebApp } from "../src/app.ts";
import { safeRedirect } from "../src/lib/redirect.ts";

type Farm = { owner: boolean; signedIn: boolean };

/** A fetch that answers the account routes as a server in `farm`'s state would. */
function serverFetch(farm: Farm) {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  return vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/v1/first-run") return json(200, { needed: !farm.owner });
    if (path === "/api/v1/auth/get-session") {
      return farm.signedIn
        ? json(200, {
            user: { id: "u-1", email: "owner@example.com", name: "Owner" },
            session: { expiresAt: "2027-01-02T10:00:00.000Z" },
          })
        : json(401, {
            error: { code: "unauthorized", message: "Authentication required.", retryable: false, hint: "" },
          });
    }
    if (path === "/api/v1/boards") return json(200, { boards: [] });
    return json(404, { error: { code: "not_found", message: `No route GET ${path}.`, retryable: false, hint: "" } });
  });
}

/** Loads `path` in a fresh app on a memory history and returns where the router ended. */
async function visit(path: string, farm: Farm): Promise<string> {
  vi.stubGlobal("fetch", serverFetch(farm));
  const connect = () => ({ close() {} }) as unknown as LiveSocket;
  const { router } = createWebApp({ history: createMemoryHistory({ initialEntries: [path] }), connect });
  await router.load();
  return router.state.location.href;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("routes", () => {
  it("send a visit without a session to setup while the owner account does not exist", async () => {
    for (const path of ["/", "/login", "/setup", "/boards/c6-a1b2c3"]) {
      expect(await visit(path, { owner: false, signedIn: false }), path).toBe("/setup");
    }
  });

  it("send a visit without a session to login once the owner exists, keeping where it was going", async () => {
    expect(await visit("/", { owner: true, signedIn: false })).toBe("/login");
    expect(await visit("/setup", { owner: true, signedIn: false })).toBe("/login");
    expect(await visit("/login", { owner: true, signedIn: false })).toBe("/login");
    const away = await visit("/boards/c6-a1b2c3?tab=log", { owner: true, signedIn: false });
    const url = new URL(away, "http://boardyard.local");
    expect(url.pathname).toBe("/login");
    expect(url.searchParams.get("redirect")).toBe("/boards/c6-a1b2c3?tab=log");
    const authorize = new URL(await visit("/authorize", { owner: true, signedIn: false }), "http://boardyard.local");
    expect(authorize.searchParams.get("redirect")).toBe("/authorize");
  });

  it("let a signed-in owner in, and send the login page on to the app", async () => {
    expect(await visit("/", { owner: true, signedIn: true })).toBe("/");
    expect(await visit("/authorize", { owner: true, signedIn: true })).toBe("/authorize");
    expect(await visit("/login", { owner: true, signedIn: true })).toBe("/");
    expect(await visit("/setup", { owner: true, signedIn: true })).toBe("/");
  });
});

/** Polls the page until `check` holds, for what React renders after a promise settles. */
async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`condition not met; page: ${document.body.textContent}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe("a route whose checks fail", () => {
  it("shows the shared error with Retry, which loads the page once the server answers", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // jsdom has no scrolling; the router restores scroll positions on navigation.
    window.scrollTo = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    const connect = () => ({ close() {} }) as unknown as LiveSocket;
    const { router, queryClient } = createWebApp({ history: createMemoryHistory({ initialEntries: ["/"] }), connect });
    queryClient.setDefaultOptions({ queries: { retry: false } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router })),
      );
    });
    try {
      await until(() => container.textContent?.includes("The boardyard server did not answer.") === true);
      expect(container.querySelector("[role=alert]")?.textContent).toContain(
        "Check that the server is running and this computer can reach it, then try again.",
      );

      vi.stubGlobal("fetch", serverFetch({ owner: true, signedIn: false }));
      const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
      expect(retry).toBeDefined();
      await act(async () => retry?.click());
      await until(() => router.state.location.pathname === "/login" && router.state.status === "idle");
      await until(() => container.textContent?.includes("Sign in with the farm owner's email and password.") === true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("safeRedirect", () => {
  it("returns paths of this app and / for anything else", () => {
    expect(safeRedirect("/boards/c6-a1b2c3?tab=log#x")).toBe("/boards/c6-a1b2c3?tab=log#x");
    for (const target of [
      "https://evil.example/",
      "//evil.example/x",
      "/\\evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "boards",
      undefined,
      7,
    ]) {
      expect(safeRedirect(target), String(target)).toBe("/");
    }
  });
});
