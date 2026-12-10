// @vitest-environment jsdom
// The Authorize page, where the owner approves a sign-in of `by`, rendered into jsdom against a fake server behind
// `fetch`: the code is looked up first, the request shows what the server checked apart from what the client says,
// a replacing sign-in keeps the replaced token's name, and a wrong code or a closed request says so.

import type { DeviceAuthRequest } from "@boardyard/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthorizePage, CLOSED, localInputValue } from "../src/routes/authorize.tsx";

const REQUEST: DeviceAuthRequest = {
  userCode: "WDJB-MJHT",
  state: "pending",
  client: { hostname: "laptop.local", version: "0.3.0", platform: "darwin" },
  ip: "192.168.1.7",
  forwardedIgnored: true,
  startedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  suggestedName: "by-laptop",
  replaces: null,
};

type Sent = { path: string; body: unknown };

function fakeServer(lookup: { status: number; body: unknown }) {
  const sent: Sent[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://boardyard.local").pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    sent.push({ path, body });
    const answer = path.endsWith("/lookup")
      ? lookup
      : {
          status: 200,
          body: { ...(lookup.body as DeviceAuthRequest), state: path.endsWith("/approve") ? "approved" : "denied" },
        };
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  });
  return { sent, fetch };
}

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function render(server: ReturnType<typeof fakeServer>) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("fetch", server.fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(AuthorizePage)));
  });
  return container;
}

/** Types `code` and submits it. */
async function enter(container: HTMLElement, code: string) {
  const input = container.querySelector("#device-code") as HTMLInputElement;
  input.value = code;
  await act(async () => {
    (container.querySelector("form") as HTMLFormElement).requestSubmit();
  });
  await settle();
}

const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find((each) => each.textContent === label) as HTMLButtonElement;

describe("the Authorize page", () => {
  it("looks the code up, then approves with the name the owner gives", async () => {
    const server = fakeServer({ status: 200, body: REQUEST });
    const container = await render(server);
    await enter(container, "wdjb-mjht");
    expect(server.sent).toEqual([{ path: "/api/v1/device-auth/lookup", body: { userCode: "wdjb-mjht" } }]);
    const checked = container.querySelector("[data-testid=device-auth-checked]")?.textContent ?? "";
    expect(checked).toContain("192.168.1.7");
    expect(checked).toContain("which were ignored");
    expect(container.querySelector("[data-testid=device-auth-reported]")?.textContent).toContain("laptop.local");
    const name = container.querySelector("#device-auth-name") as HTMLInputElement;
    expect(name.value).toBe("by-laptop");
    name.value = "laptop-claude";
    await act(async () => button(container, "Authorize").click());
    await settle();
    expect(server.sent[1]).toEqual({
      path: "/api/v1/device-auth/approve",
      body: { userCode: "WDJB-MJHT", name: "laptop-claude" },
    });
    expect(container.querySelector("[role=status]")?.textContent).toContain("Go back to the terminal");
  });

  it("keeps the replaced token's name and expiry, and flags a last use from another address", async () => {
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString().replace(/:\d\d\.\d{3}Z$/, ":00.000Z");
    const server = fakeServer({
      status: 200,
      body: {
        ...REQUEST,
        forwardedIgnored: false,
        replaces: {
          name: "by-laptop",
          activeLeases: ["l1"],
          expiresAt,
          lastUsedAt: new Date(Date.now() - 180_000).toISOString(),
          lastIp: "192.168.1.20",
        },
      },
    });
    const container = await render(server);
    await enter(container, "WDJB-MJHT");
    expect(container.querySelector("#device-auth-name")).toBeNull();
    expect(container.querySelector("[data-testid=device-auth-replaces]")?.textContent).toContain(
      "Replaces the token by-laptop, with 1 active lease",
    );
    expect(container.querySelector("[data-testid=device-auth-last-use]")?.textContent).toContain(
      "The farm last saw it used from 192.168.1.20, 3 min ago, not the address this sign-in comes from",
    );
    expect((container.querySelector("input[name=expiresAt]") as HTMLInputElement).value).toBe(
      localInputValue(expiresAt),
    );
    await act(async () => button(container, "Authorize").click());
    await settle();
    // No name, the expiry the form holds.
    expect(server.sent[1]?.body).toEqual({ userCode: "WDJB-MJHT", expiresAt });
  });

  it("says when the expiry the new token would keep is near", async () => {
    const server = fakeServer({
      status: 200,
      body: {
        ...REQUEST,
        replaces: {
          name: "by-laptop",
          activeLeases: [],
          expiresAt: new Date(Date.now() + 2 * 86_400_000 + 60_000).toISOString(),
          lastUsedAt: null,
          lastIp: null,
        },
      },
    });
    const container = await render(server);
    await enter(container, "WDJB-MJHT");
    expect(container.querySelector("[data-testid=device-auth-expiry-soon]")?.textContent).toContain(
      "The replaced token expires in 2 d",
    );
    // A later date replaces the inherited one, and the warning goes.
    const field = container.querySelector("input[name=expiresAt]") as HTMLInputElement;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setValue?.call(field, "2099-01-01T12:00");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector("[data-testid=device-auth-expiry-soon]")).toBeNull();
    // Unticked and ticked again, the field holds the inherited date again, and so does the warning.
    const box = container.querySelector("input[type=checkbox]") as HTMLInputElement;
    await act(async () => box.click());
    await act(async () => box.click());
    expect(container.querySelector("[data-testid=device-auth-expiry-soon]")).not.toBeNull();
  });

  it("sends no expiry for a replaced token that had none", async () => {
    const server = fakeServer({
      status: 200,
      body: {
        ...REQUEST,
        replaces: { name: "by-laptop", activeLeases: [], expiresAt: null, lastUsedAt: null, lastIp: null },
      },
    });
    const container = await render(server);
    await enter(container, "WDJB-MJHT");
    expect(container.querySelector("[data-testid=device-auth-last-use]")?.textContent).toBe(
      "The farm has not seen this token used yet.",
    );
    await act(async () => button(container, "Authorize").click());
    await settle();
    expect(server.sent[1]?.body).toEqual({ userCode: "WDJB-MJHT", expiresAt: null });
  });

  it("denies", async () => {
    const server = fakeServer({ status: 200, body: REQUEST });
    const container = await render(server);
    await enter(container, "WDJB-MJHT");
    await act(async () => button(container, "Deny").click());
    await settle();
    expect(server.sent[1]).toEqual({ path: "/api/v1/device-auth/deny", body: { userCode: "WDJB-MJHT" } });
    expect(container.querySelector("[role=status]")?.textContent).toContain("Denied.");
  });

  it("shows a wrong code's error, and a request decided or expired already", async () => {
    const server = fakeServer({
      status: 404,
      body: { error: { code: "not_found", message: "No sign-in request has this code.", retryable: false } },
    });
    const container = await render(server);
    await enter(container, "BBBB-BBBB");
    expect(container.querySelector("[role=alert]")?.textContent).toContain("No sign-in request has this code.");

    const expired = fakeServer({ status: 200, body: { ...REQUEST, state: "expired" } });
    const again = await render(expired);
    await enter(again, "WDJB-MJHT");
    expect(again.querySelector("[role=status]")?.textContent).toBe(CLOSED.expired);
    expect(button(again, "Authorize")).toBeUndefined();
  });
});
