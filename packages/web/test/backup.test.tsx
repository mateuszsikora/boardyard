// @vitest-environment jsdom
// The backup import of plan U31 in the web UI, rendered into jsdom against a fake server behind `fetch`: a chosen file
// is previewed before anything is imported, an import runs only on its button, and a file that is not JSON or that
// the server refuses shows its error inline.

import type { BackupPreview } from "@boardyard/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackupImport, NOT_JSON, readBackupFile } from "../src/routes/backup.tsx";

const PREVIEW: BackupPreview = {
  exportedAt: "2026-12-03T10:00:00.000Z",
  server: "0.4.0",
  changes: [
    { section: "settings", target: "maxDuration", action: "update", detail: "7200 → 3600" },
    { section: "tokens", target: "laptop-claude", action: "skip", detail: "A token named laptop-claude exists here." },
  ],
  unchanged: 3,
};

const NEWER = {
  error: {
    code: "invalid_request",
    reason: "newer_schema_version",
    message:
      "This backup was written by boardyard 9.0.0 with schema version 2; this server reads backups up to schema version 1.",
    retryable: false,
    hint: "Update this server to the version that wrote the backup or a newer one, then import it again.",
  },
};

type Sent = { method: string; path: string; body: unknown };

function fakeServer(preview: { status: number; body: unknown }) {
  const sent: Sent[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://boardyard.local").pathname;
    const method = init?.method ?? "GET";
    sent.push({ method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const answer = path.endsWith("/preview") ? preview : { status: 200, body: PREVIEW };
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

async function render(server: ReturnType<typeof fakeServer>, onImported = vi.fn()) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("fetch", server.fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client }, createElement(BackupImport, { mode: "merge", onImported })),
    );
  });
  return { container, onImported };
}

/** Chooses `text` as the backup file and waits for the preview. */
async function choose(container: HTMLElement, text: string) {
  const input = container.querySelector("input[type=file]") as HTMLInputElement;
  const file = new File([text], "boardyard-backup.json", { type: "application/json" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find((each) => each.textContent === label);

describe("backup import in the web UI", () => {
  it("refuses a file that is not JSON before it reaches the server", async () => {
    await expect(readBackupFile(new Blob(["not json"]))).rejects.toThrow(NOT_JSON);
    const server = fakeServer({ status: 200, body: PREVIEW });
    const { container } = await render(server);
    await choose(container, "{ not json");
    expect(container.querySelector("[role=alert]")?.textContent).toContain(NOT_JSON);
    expect(server.sent).toEqual([]);
  });

  it("previews the changes, then imports only when the owner confirms", async () => {
    const server = fakeServer({ status: 200, body: PREVIEW });
    const { container, onImported } = await render(server);
    await choose(container, JSON.stringify({ format: "boardyard-backup", schemaVersion: 1 }));
    expect(server.sent).toEqual([
      { method: "POST", path: "/api/v1/backup/preview", body: { format: "boardyard-backup", schemaVersion: 1 } },
    ]);
    expect(container.textContent).toContain("Written by boardyard 0.4.0");
    expect(container.textContent).toContain("1 change; 3 already match this farm.");
    const rows = [...container.querySelectorAll("tbody tr")].map((row) => row.getAttribute("data-action"));
    expect(rows).toEqual(["update", "skip"]);
    expect(container.textContent).toContain("7200 → 3600");

    await act(async () => button(container, "Import")?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(server.sent.map((each) => each.path)).toEqual(["/api/v1/backup/preview", "/api/v1/backup/import"]);
    expect(onImported).toHaveBeenCalledWith(PREVIEW);
    // The form is ready for another file.
    expect(container.querySelector("tbody")).toBeNull();
  });

  it("cancels a preview without importing", async () => {
    const server = fakeServer({ status: 200, body: PREVIEW });
    const { container } = await render(server);
    await choose(container, "{}");
    await act(async () => button(container, "Cancel")?.click());
    expect(container.querySelector("tbody")).toBeNull();
    expect(server.sent.map((each) => each.path)).toEqual(["/api/v1/backup/preview"]);
  });

  it("shows the server's refusal of a newer schema version inline, with nothing to import", async () => {
    const server = fakeServer({ status: 400, body: NEWER });
    const { container } = await render(server);
    await choose(container, JSON.stringify({ format: "boardyard-backup", schemaVersion: 2 }));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("schema version 2");
    expect(button(container, "Import")).toBeUndefined();
  });
});
