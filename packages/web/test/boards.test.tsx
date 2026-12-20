// @vitest-environment jsdom
// The views of plan U25, rendered with React into jsdom on a memory history, against a fake farm behind `fetch` and
// fake event and preview sockets: what the owner sees and what each action sends.

import type {
  Board,
  BoardDetail,
  BoardLeaseHistoryEntry,
  BoardSettings,
  FarmEvent,
  Holder,
  HostStatus,
  Lease,
  Notification,
  Slot,
  Ticket,
  Token,
} from "@boardyard/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveSocket } from "../src/api/live.ts";
import { PREVIEW_GIVE_UP, PreviewConnection } from "../src/api/preview.ts";
import { createWebApp } from "../src/app.ts";
import { describePreview, SerialPreview } from "../src/components/serial-preview.tsx";
import { LogBuffer } from "../src/lib/log-buffer.ts";
import { holderDetail } from "../src/routes/boards.tsx";
import { checkThreshold, describeVersionCheck } from "../src/routes/settings.tsx";

// Each test renders the whole app in jsdom; while the rest of the suite runs in parallel that may take seconds.
vi.setConfig({ testTimeout: 30_000 });

const NOW = "2026-12-03T10:00:00.000Z";

/** A socket the test opens and sends to by hand. */
class FakeSocket implements LiveSocket {
  onopen: LiveSocket["onopen"] = null;
  onmessage: LiveSocket["onmessage"] = null;
  onclose: LiveSocket["onclose"] = null;
  onerror: LiveSocket["onerror"] = null;
  closed = false;
  /** What the page would write to the socket: the views never write, so a test can check it stays empty. */
  readonly send = vi.fn();
  readonly url: string;
  constructor(url = "") {
    this.url = url;
  }
  open() {
    this.onopen?.({});
  }
  /** A frame from the server. */
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  close() {
    this.closed = true;
  }
}

function slot(port: number): Slot {
  return {
    id: `1-1:${port}`,
    hub: { vid: "1a86", pid: "8091", path: "1-1" },
    port,
    usb3Twin: null,
    power: { backend: "none", verdict: "unverified", state: "unknown" },
    boardId: null,
  };
}

function board(id: string, port: number, extra: Partial<Board> = {}): Board {
  return {
    id,
    family: "esp",
    chip: "esp32c6",
    status: "free",
    unavailableReason: null,
    fingerprint: { kind: "mac", value: `mac-${id}` },
    slot: `1-1:${port}`,
    interfaces: [
      {
        type: "usb-serial-jtag",
        slot: `1-1:${port}`,
        vid: "303a",
        pid: "1001",
        serial: null,
        tty: `/dev/ttyACM${port}`,
        present: true,
      },
    ],
    recoverable: false,
    capabilities: {
      serial: true,
      reset: true,
      bootloader: true,
      flash: true,
      power: false,
      power_cycle: "emulated",
      jtag: false,
      efuse_writable: false,
    },
    power: { backend: "none", verdict: "unverified", state: "unknown" },
    tags: [],
    note: null,
    cleanup: "full",
    flashSize: 4_194_304,
    hardware: null,
    holder: null,
    queueLength: 0,
    health: {
      flashWear: { estimatedPercent: 0.01, ratedCycles: 100_000, lowerBound: true },
      lastVerify: null,
      lastSelfTest: null,
      lastDeepTest: null,
      odometer: {
        scope: "fingerprint",
        since: NOW,
        leases: 3,
        leasedSeconds: 5400,
        poweredSeconds: 7200,
        flashWrites: 4,
        eraseCycles: 2,
        cleanups: 3,
        resets: 6,
        powerCycles: 0,
        failures: { verify: 1 },
      },
    },
    ...extra,
  };
}

const LEASED = board("c6-a1b2c3", 1, {
  status: "leased",
  unavailableReason: { code: "leased", message: "Leased by laptop-claude." },
  holder: {
    owner: { kind: "token", name: "laptop-claude" },
    leaseId: "l-1",
    mode: "normal",
    since: NOW,
    idleExpiresAt: "2099-01-01T00:00:00.000Z",
    hardExpiresAt: "2099-01-01T01:00:00.000Z",
    until: null,
    note: null,
    label: null,
  },
});

const TOKEN: Token = {
  id: "t-1",
  name: "laptop-claude",
  start: "by_abc",
  createdAt: NOW,
  lastUsedAt: NOW,
  lastIp: "192.168.1.30",
  expiresAt: null,
  activeLeases: ["l-1", "l-2"],
};

const TICKET: Ticket = {
  id: "tk-1",
  state: "waiting",
  owner: { kind: "token", name: "ci-runner" },
  items: [{ chip: "esp32c6", tags: ["psram"] }],
  mode: "normal",
  idleTimeout: 600,
  until: null,
  label: "nightly",
  createdAt: NOW,
  position: 1,
  heartbeatExpiresAt: "2099-01-01T00:00:00.000Z",
  leaseId: null,
  ended: null,
};

const ENDED_LEASE: Lease = {
  id: "l-0",
  state: "ended",
  mode: "normal",
  owner: { kind: "token", name: "laptop-claude" },
  label: null,
  session: null,
  note: null,
  createdAt: NOW,
  claimedAt: NOW,
  idleTimeout: 600,
  idleExpiresAt: null,
  hardExpiresAt: null,
  until: null,
  items: [
    {
      board: {
        id: LEASED.id,
        family: LEASED.family,
        chip: LEASED.chip,
        slot: LEASED.slot,
        interfaces: LEASED.interfaces,
        recoverable: LEASED.recoverable,
        capabilities: LEASED.capabilities,
        tags: LEASED.tags,
        cleanup: LEASED.cleanup,
        hardware: LEASED.hardware,
      },
      selector: { chip: "esp32c6" },
      interface: "usb-serial-jtag",
      tunnelConnected: false,
      logCursor: "c_0",
    },
  ],
  operation: null,
  ended: { reason: "revoked_by_user", detail: "token_expired", boardId: null, at: NOW },
};

/** A long lease still running: its Ended cell holds the state and the End button. */
const LONG_LEASE: Lease = {
  ...ENDED_LEASE,
  id: "l-long",
  state: "active",
  mode: "long",
  owner: { kind: "token", name: "soak-runner" },
  until: "2099-01-01T00:00:00.000Z",
  ended: null,
};

const HISTORY: BoardLeaseHistoryEntry = {
  leaseId: "l-0",
  owner: { kind: "token", name: "laptop-claude" },
  mode: "normal",
  createdAt: NOW,
  endedAt: NOW,
  endReason: "revoked_by_user",
};

/** A request the web UI sent: `path` without the query, which `search` holds when there is one (`?owner=all`). */
type Request = { method: string; path: string; search?: string; body: unknown };

function defaultSettings(boardId: string): BoardSettings {
  return {
    boardId,
    scope: "fingerprint",
    tags: [],
    note: null,
    efuseProtection: true,
    keepPowered: false,
    cleanup: "full",
    excluded: false,
    led: "auto",
    autoLedPins: [8],
    updatedAt: NOW,
  };
}

/** A farm of seven slots on one hub with boards in ports 1, 2 and 5, answering the routes the views call. */
function fakeFarm() {
  const state = {
    slots: [1, 2, 3, 4, 5, 6, 7].map((port) =>
      port === 2 ? { ...slot(port), power: { backend: "none", verdict: "none", state: "unknown" } } : slot(port),
    ),
    boards: [LEASED, board("c6-d4e5f6", 2), board("c3-2f0e35", 5, { chip: "esp32c3" })],
    notifications: [] as Notification[],
    host: {
      diskUsagePercent: 90,
      temperatureCelsius: 80,
      versionCheck: true,
      disk: { usedPercent: 42.1, freeBytes: 17_000_000_000, totalBytes: 30_000_000_000 },
      temperature: 51.2,
      latestVersion: null,
      versionCheckedAt: null,
    } as HostStatus,
    settings: new Map<string, BoardSettings>(),
    requests: [] as Request[],
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://boardyard.local");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    state.requests.push({ method, path: url.pathname, ...(url.search === "" ? {} : { search: url.search }), body });
    const path = url.pathname;
    if (path === "/api/v1/first-run") return json(200, { needed: false });
    if (path === "/api/v1/auth/get-session") {
      return json(200, {
        user: { id: "u-1", email: "owner@example.com", name: "Owner" },
        session: { expiresAt: "2099-01-02T10:00:00.000Z" },
      });
    }
    if (path === "/api/v1/boards") return json(200, { boards: state.boards });
    if (path === "/api/v1/settings") {
      return json(200, { maxDuration: 7200, ticketTtl: 60, leaseLimitPerToken: 4, starvationTimeout: 300 });
    }
    if (path === "/api/v1/settings/logs") {
      return json(200, { maxAgeDays: 30, maxBytes: 2_000_000_000, totalBytes: 1_000, freeBytes: 17_000_000_000 });
    }
    if (path === "/api/v1/settings/host") {
      if (method === "PATCH") state.host = { ...state.host, ...(body as object) };
      return json(200, state.host);
    }
    if (path === "/api/v1/notifications") {
      const limit = Number(url.searchParams.get("limit") ?? "50");
      return json(200, {
        notifications: state.notifications.slice(0, limit),
        total: state.notifications.length,
        unread: state.notifications.filter((each) => !each.read).length,
      });
    }
    if (path === "/api/v1/notifications/read-all" && method === "POST") {
      const marked = state.notifications.filter((each) => !each.read).length;
      for (const each of state.notifications) each.read = true;
      return json(200, { marked, unread: 0 });
    }
    const readOne = /^\/api\/v1\/notifications\/([^/]+)\/read$/.exec(path);
    if (readOne && method === "POST") {
      const found = state.notifications.find((each) => each.id === readOne[1]) as Notification;
      found.read = true;
      return json(200, found);
    }
    if (path === "/api/v1/slots") return json(200, { slots: state.slots });
    // As the server answers: every owner's queue only with owner=all, else the owner's own tickets, here none.
    if (path === "/api/v1/tickets") {
      return json(200, { tickets: url.searchParams.get("owner") === "all" ? [TICKET] : [] });
    }
    if (path === "/api/v1/leases") return json(200, { leases: [ENDED_LEASE, LONG_LEASE] });
    const detail = /^\/api\/v1\/boards\/([^/]+)$/.exec(path);
    if (detail) {
      const found = state.boards.find((each) => each.id === detail[1]);
      return found === undefined
        ? json(404, { error: { code: "not_found", message: `No board ${detail[1]}.`, retryable: false, hint: "" } })
        : json(200, { ...found, recentLeases: [HISTORY] } satisfies BoardDetail);
    }
    const release = /^\/api\/v1\/leases\/([^/]+)\/force-release$/.exec(path);
    if (release && method === "POST") {
      return json(200, {
        id: release[1],
        state: "ended",
        mode: "normal",
        owner: { kind: "token", name: "laptop-claude" },
        label: null,
        ticketId: null,
        boards: ["c6-a1b2c3"],
        createdAt: NOW,
        idleExpiresAt: null,
        hardExpiresAt: null,
        until: null,
        ended: { reason: "revoked_by_user", detail: "force_release", boardId: null, at: NOW },
      });
    }
    if (path === "/api/v1/tokens" && method === "GET") return json(200, { tokens: [TOKEN] });
    if (path === "/api/v1/tokens" && method === "POST") {
      return json(200, {
        token: { ...TOKEN, id: "t-2", name: (body as { name: string }).name, activeLeases: [] },
        key: `by_${"a".repeat(64)}`,
        servers: ["http://boardyard.local", "http://192.168.1.20"],
        configCommand: "mkdir -p ~/.config/boardyard && printf … > ~/.config/boardyard/config.toml",
      });
    }
    if (path === `/api/v1/tokens/${TOKEN.id}` && method === "DELETE") {
      return json(200, { token: TOKEN, endedLeases: TOKEN.activeLeases, cancelledTickets: [] });
    }
    const settings = /^\/api\/v1\/boards\/([^/]+)\/settings$/.exec(path);
    if (settings) {
      const current = state.settings.get(settings[1] as string) ?? defaultSettings(settings[1] as string);
      if (method === "GET") return json(200, current);
      const update = body as Partial<BoardSettings>;
      if (update.led === "gpio:7") {
        return json(400, {
          error: {
            code: "invalid_request",
            message: "led=gpio:7 is refused: GPIO7 is a flash pin on esp32: driving it would hang the idle firmware.",
            retryable: false,
            hint: "Pick another pin, or none for a board whose LED pin drives an attached peripheral.",
          },
        });
      }
      const saved = { ...current, ...update, updatedAt: "2026-12-03T10:00:01.000Z" };
      state.settings.set(current.boardId, saved);
      return json(200, saved);
    }
    const hold = /^\/api\/v1\/boards\/([^/]+)\/hold$/.exec(path);
    if (hold && method === "POST") {
      const found = state.boards.find((each) => each.id === hold[1]) as Board;
      return json(200, {
        id: "l-hold",
        state: "active",
        mode: "hold",
        owner: { kind: "owner", name: "owner" },
        label: null,
        note: (body as { note?: string } | undefined)?.note ?? null,
        createdAt: NOW,
        claimedAt: NOW,
        idleTimeout: null,
        idleExpiresAt: null,
        hardExpiresAt: null,
        until: null,
        items: [
          {
            board: {
              id: found.id,
              family: found.family,
              chip: found.chip,
              slot: found.slot,
              interfaces: found.interfaces,
              recoverable: found.recoverable,
              capabilities: found.capabilities,
              tags: found.tags,
            },
            selector: { boardId: found.id },
            interface: "uart",
            tunnelConnected: false,
            logCursor: "c_0",
          },
        ],
        operation: null,
        ended: null,
      });
    }
    const action = /^\/api\/v1\/boards\/([^/]+)\/(clean|identify)$/.exec(path);
    if (action && method === "POST") {
      const found = state.boards.find((each) => each.id === action[1]) as Board;
      if (action[2] === "clean") return json(200, { ...found, status: "cleaning" });
      const on = (body as { on: boolean }).on;
      return json(200, { boardId: found.id, identify: on ? "on" : "off", led: "auto", slot: found.slot });
    }
    return json(404, {
      error: { code: "not_found", message: `No route ${method} ${path}.`, retryable: false, hint: "" },
    });
  });
  return { state, fetch };
}

let eventId = 1;
function event(type: string, data: unknown): FarmEvent {
  return { id: String(eventId++), at: NOW, level: "info", type, data } as FarmEvent;
}

type Page = {
  container: HTMLElement;
  history: ReturnType<typeof createMemoryHistory>;
  root: Root;
  live: FakeSocket[];
  previews: FakeSocket[];
  farm: ReturnType<typeof fakeFarm>;
};

const pages: Page[] = [];

/** Renders the app at `path` against a fake farm. */
async function render(path: string, prepare: (farm: ReturnType<typeof fakeFarm>) => void = () => {}): Promise<Page> {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.scrollTo = () => {};
  const farm = fakeFarm();
  prepare(farm);
  const history = createMemoryHistory({ initialEntries: [path] });
  vi.stubGlobal("fetch", farm.fetch);
  const live: FakeSocket[] = [];
  const previews: FakeSocket[] = [];
  const { router, queryClient } = createWebApp({
    history,
    connect: () => {
      const socket = new FakeSocket();
      live.push(socket);
      return socket;
    },
    connectPreview: (url) => {
      const socket = new FakeSocket(url);
      previews.push(socket);
      return socket;
    },
  });
  queryClient.setDefaultOptions({ queries: { retry: false } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(RouterProvider, { router })));
  });
  const page = { container, history, root, live, previews, farm };
  pages.push(page);
  return page;
}

/** Polls the page until `check` holds, for what React renders after a promise or a timer. Not on Date, which a test fakes. */
async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > end) throw new Error(`condition not met; page: ${document.body.textContent}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function button(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find((each) => each.textContent?.trim() === text);
  if (found === undefined) throw new Error(`no button "${text}" in: ${scope.textContent}`);
  return found;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => element.click());
}

/** Delivers `frame` on the live socket. */
async function live(page: Page, frame: FarmEvent): Promise<void> {
  const socket = page.live.at(-1);
  if (socket === undefined) throw new Error("no live socket");
  await act(async () => socket.deliver(frame));
}

/** Changes a board's status on the fake farm and sends its `board.status`, so a refetch reads the same. */
async function setStatus(page: Page, boardId: string, status: Board["status"]): Promise<void> {
  const found = page.farm.state.boards.find((each) => each.id === boardId) as Board;
  const previous = found.status;
  found.status = status;
  await live(page, event("board.status", { boardId, status, previous, unavailableReason: null }));
}

beforeEach(() => {
  eventId = 1;
});

afterEach(async () => {
  for (const page of pages.splice(0)) {
    await act(async () => page.root.unmount());
    page.container.remove();
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the layout", () => {
  it("opens the narrow-screen menu with the navigation and closes it on any change of page or Escape", async () => {
    const page = await render("/");
    await until(() => page.container.querySelector("[aria-controls=layout-menu]") !== null);
    const toggle = page.container.querySelector<HTMLButtonElement>("[aria-controls=layout-menu]") as HTMLButtonElement;
    const menu = () => page.container.querySelector("#layout-menu");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(menu()).toBeNull();

    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Close menu");
    const links = [...(menu()?.querySelectorAll("nav a") ?? [])].map((link) => link.textContent);
    expect(links).toEqual(["Boards", "Queue", "Sessions", "Tokens", "Settings"]);
    expect(menu()?.querySelector("fieldset[aria-label=Theme]")).not.toBeNull();
    expect(menu()?.textContent).toContain("owner@example.com");
    expect(menu()?.textContent).toContain("Sign out");

    await act(async () => menu()?.querySelector<HTMLAnchorElement>('a[href="/queue"]')?.click());
    await until(() => menu() === null);

    // Any change of page closes it, here the logo, outside the menu, back to the Boards page.
    await act(async () => toggle.click());
    expect(menu()).not.toBeNull();
    await act(async () => page.container.querySelector<HTMLAnchorElement>("header > div > a")?.click());
    await until(() => menu() === null && page.container.querySelectorAll("[data-slot-id]").length === 7);

    await act(async () => toggle.click());
    menu()?.querySelector<HTMLAnchorElement>('a[href="/tokens"]')?.focus();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(menu()).toBeNull();
    expect(toggle.getAttribute("aria-label")).toBe("Open menu");
    expect(document.activeElement).toBe(toggle);
  });

  it("leaves the menu to an Escape of the notifications or a dialog, and closes it when the window widens", async () => {
    // The window's width, which the test widens past `md` (48rem).
    const wide = { matches: false, listeners: new Set<() => void>() };
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      media: query,
      get matches() {
        return wide.matches;
      },
      addEventListener: (_type: string, listener: () => void) => wide.listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => wide.listeners.delete(listener),
    })) as unknown as typeof window.matchMedia;
    try {
      const page = await render("/");
      await until(() => page.container.querySelectorAll("[data-slot-id]").length === 7);
      const toggle = page.container.querySelector<HTMLButtonElement>(
        "[aria-controls=layout-menu]",
      ) as HTMLButtonElement;
      const menu = () => page.container.querySelector("#layout-menu");
      const escapeFrom = (element: Element) =>
        act(async () => {
          element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
      await click(toggle);

      await click(page.container.querySelector<HTMLElement>('[aria-label="Notifications"]') as HTMLElement);
      await until(() => document.querySelector("[data-radix-popper-content-wrapper]") !== null);
      await escapeFrom(document.querySelector("[data-radix-popper-content-wrapper]") as Element);
      expect(menu()).not.toBeNull();

      await click(button(page.container.querySelector('[data-slot-id="1-1:1"]') as HTMLElement, "Force release"));
      await until(() => document.querySelector("dialog[open]") !== null);
      await escapeFrom(document.querySelector("dialog[open]") as Element);
      expect(menu()).not.toBeNull();

      wide.matches = true;
      await act(async () => {
        for (const listener of wide.listeners) listener();
      });
      expect(menu()).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });
});

describe("the Boards view", () => {
  it("renders the hub's seven slots and shows an empty slot as empty", async () => {
    const page = await render("/");
    await until(() => page.container.querySelectorAll("[data-slot-id]").length === 7);
    const cards = [...page.container.querySelectorAll<HTMLElement>("[data-slot-id]")];
    expect(cards.map((card) => card.getAttribute("aria-label"))).toEqual([
      "Port 1",
      "Port 2",
      "Port 3",
      "Port 4",
      "Port 5",
      "Port 6",
      "Port 7",
    ]);
    const empty = cards.filter((card) => card.dataset.empty === "true").map((card) => card.dataset.slotId);
    expect(empty).toEqual(["1-1:3", "1-1:4", "1-1:6", "1-1:7"]);
    expect(cards[2]?.textContent).toContain("Empty");
    const leased = cards[0] as HTMLElement;
    expect(leased.textContent).toContain("c6-a1b2c3");
    expect(leased.textContent).toContain("esp32c6");
    expect(leased.querySelector("[data-status]")?.getAttribute("data-status")).toBe("leased");
    expect(leased.querySelector("[data-field=holder]")?.textContent).toMatch(
      /^laptop-claude · ends in \d+:\d\d:\d\d at most$/,
    );
    expect(leased.querySelector("header [data-status]")?.getAttribute("data-status")).toBe("leased");
    expect(leased.querySelector("[data-field=power]")?.textContent).toBe("unverified");
    expect(cards[2]?.querySelector("[data-field=power]")?.textContent).toBe("unverified");
    expect(cards[4]?.textContent).toContain("esp32c3");
    // A slot whose test found that its port keeps VBUS on, as on the UH720.
    expect(cards[1]?.querySelector("[data-field=power]")?.textContent).toBe("not available");
  });

  it("shows the label of the lease that holds a board, on its card and in the Board view", async () => {
    const labelled = (farm: ReturnType<typeof fakeFarm>) => {
      farm.state.boards[0] = { ...LEASED, holder: { ...(LEASED.holder as Holder), label: "uart-tout-c6" } };
    };
    const page = await render("/", labelled);
    await until(() => page.container.querySelector('[data-slot-id="1-1:1"] [data-field=holder]') !== null);
    expect(page.container.querySelector('[data-slot-id="1-1:1"] [data-field=holder]')?.textContent).toMatch(
      /^laptop-claude \(uart-tout-c6\) · ends in /,
    );
    const detail = await render("/boards/c6-a1b2c3", labelled);
    await until(() => detail.container.textContent?.includes("uart-tout-c6") === true);
    expect(detail.container.textContent).toContain("Labeluart-tout-c6");
    // The label and a mode other than normal share one pair of parentheses.
    const holder = LEASED.holder as Holder;
    expect(holderDetail(holder)).toBe("");
    expect(holderDetail({ ...holder, mode: "long" })).toBe(" (long)");
    expect(holderDetail({ ...holder, label: "soak", mode: "long" })).toBe(" (soak, long)");
  });

  it("marks the statuses that need attention and colours each card by its board's status", async () => {
    const page = await render("/");
    await until(() => page.container.querySelectorAll("[data-slot-id]").length === 7);
    const tone = (slotId: string) =>
      page.container.querySelector<HTMLElement>(`[data-slot-id="${slotId}"]`)?.dataset.tone;
    expect([tone("1-1:1"), tone("1-1:2"), tone("1-1:3"), tone("1-1:5")]).toEqual(["leased", "free", undefined, "free"]);
    await setStatus(page, "c3-2f0e35", "tainted");
    const badge = () => page.container.querySelector('[data-slot-id="1-1:5"] [data-status]');
    await until(() => badge()?.getAttribute("data-status") === "tainted");
    expect(badge()?.getAttribute("data-attention")).toBe("true");
    expect(tone("1-1:5")).toBe("attention");
    expect(page.container.querySelector('[data-slot-id="1-1:2"] [data-status]')?.hasAttribute("data-attention")).toBe(
      false,
    );
    await setStatus(page, "c3-2f0e35", "cleaning");
    await until(() => tone("1-1:5") === "passing");
  });

  it("shows a simulated board under its own heading, its card headed by its ID, without a power row", async () => {
    const page = await render("/", (farm) => {
      farm.state.boards.push(board("s3-5a11e0", 0, { chip: "esp32s3", slot: null, interfaces: [] }));
    });
    await until(() => page.container.querySelector('[data-board="s3-5a11e0"]') !== null);
    const sim = page.container.querySelector<HTMLElement>('[data-board="s3-5a11e0"]') as HTMLElement;
    expect(sim.parentElement?.closest("section")?.getAttribute("aria-label")).toBe("Simulated boards");
    expect(sim.querySelector("header")?.textContent).toContain("s3-5a11e0");
    expect(sim.querySelector("header")?.textContent).toContain("esp32s3");
    expect(sim.querySelector("header [data-status]")?.getAttribute("data-status")).toBe("free");
    expect(sim.dataset.tone).toBe("free");
    expect(sim.querySelector("[data-field=power]")).toBeNull();
    expect(sim.querySelector("[data-field=queue]")?.textContent).toBe("0");
  });

  it("force releases a lease only after confirmation", async () => {
    const page = await render("/");
    await until(() => page.container.querySelectorAll("[data-slot-id]").length === 7);
    const card = page.container.querySelector<HTMLElement>('[data-slot-id="1-1:1"]') as HTMLElement;
    await click(button(card, "Force release"));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.textContent).toContain("revoked_by_user");
    expect(page.farm.state.requests.some((each) => each.path.endsWith("/force-release"))).toBe(false);
    await click(button(dialog, "Force release"));
    await until(() => page.farm.state.requests.some((each) => each.path === "/api/v1/leases/l-1/force-release"));
    expect(page.farm.state.requests.find((each) => each.path.endsWith("/force-release"))?.method).toBe("POST");
    await until(() => document.querySelector("dialog[open]") === null);
  });
});

function notification(id: string, extra: Partial<Notification> = {}): Notification {
  return {
    id,
    type: "board.status",
    level: "error",
    text: "c6-d4e5f6: tainted, eFuse changed after a lease",
    at: NOW,
    lastAt: NOW,
    count: 1,
    read: false,
    boardId: "c6-d4e5f6",
    leaseId: null,
    url: null,
    ...extra,
  };
}

/** The counter on the notification icon, or null when it shows none. */
function unreadCount(page: Page): string | null {
  return page.container.querySelector("[data-unread-count]")?.textContent ?? null;
}

describe("the notifications", () => {
  it("say there are none, without a counter", async () => {
    const page = await render("/");
    await until(() => page.farm.state.requests.some((each) => each.path === "/api/v1/notifications"));
    await click(page.container.querySelector<HTMLElement>('[aria-label="Notifications"]') as HTMLElement);
    await until(() => document.body.textContent?.includes("No notifications.") === true);
    expect(unreadCount(page)).toBeNull();
  });

  it("count the unread, list the newest with level, count and text, and open a clicked one's board as read", async () => {
    const page = await render("/", (farm) => {
      farm.state.notifications = [
        notification("12", { count: 3 }),
        notification("9", {
          type: "server.host_health",
          level: "warning",
          text: "The data partition is 91% full (threshold 90%).",
          boardId: null,
        }),
        notification("4", { read: true, level: "info", text: "Old news", boardId: null }),
      ];
    });
    await until(() => unreadCount(page) === "2");
    await click(page.container.querySelector<HTMLElement>('[aria-label="Notifications, 2 unread"]') as HTMLElement);
    await until(() => document.body.querySelectorAll("[data-notification-id]").length === 3);
    const items = [...document.body.querySelectorAll<HTMLElement>("[data-notification-id]")];
    expect(items.map((item) => item.dataset.notificationId)).toEqual(["12", "9", "4"]);
    expect(items[0]?.textContent).toContain("c6-d4e5f6: tainted, eFuse changed after a lease×3");
    expect(items[0]?.querySelector('[aria-label="Error"]')).not.toBeNull();
    expect(items[1]?.querySelector('[aria-label="Warning"]')).not.toBeNull();

    await click(items[0] as HTMLElement);
    await until(() => page.history.location.pathname === "/boards/c6-d4e5f6");
    expect(page.farm.state.requests).toContainEqual({
      method: "POST",
      path: "/api/v1/notifications/12/read",
      body: undefined,
    });
    await until(() => unreadCount(page) === "1");
  });

  it("mark all read, which clears the counter", async () => {
    const page = await render("/", (farm) => {
      farm.state.notifications = [notification("2"), notification("1")];
    });
    await until(() => unreadCount(page) === "2");
    await click(page.container.querySelector<HTMLElement>('[aria-label="Notifications, 2 unread"]') as HTMLElement);
    await until(() => document.body.querySelectorAll("[data-notification-id]").length === 2);
    await click(button(document.body, "Mark all read"));
    await until(() => unreadCount(page) === null);
    expect(page.farm.state.requests.some((each) => each.path === "/api/v1/notifications/read-all")).toBe(true);
  });

  it("show 50 at first and 50 more on Show more", async () => {
    const page = await render("/", (farm) => {
      farm.state.notifications = Array.from({ length: 60 }, (_, i) => notification(String(100 - i), { read: true }));
    });
    await click(page.container.querySelector<HTMLElement>('[aria-label="Notifications"]') as HTMLElement);
    await until(() => document.body.querySelectorAll("[data-notification-id]").length === 50);
    await click(button(document.body, "Show more"));
    await until(() => document.body.querySelectorAll("[data-notification-id]").length === 60);
    expect(document.body.textContent).not.toContain("Show more");
  });

  it("read the list again when a board is taken out of the pool", async () => {
    const page = await render("/");
    await until(() => page.live.length === 1);
    await act(async () => page.live[0]?.open());
    await until(() => page.container.querySelectorAll("[data-slot-id]").length === 7);
    page.farm.state.notifications = [notification("30")];
    await setStatus(page, "c6-d4e5f6", "tainted");
    await until(() => unreadCount(page) === "1");
  });
});

describe("the Board view", () => {
  it("runs the chosen cleanup on a free board and shows cleaning, then free", async () => {
    const page = await render("/boards/c6-d4e5f6");
    await until(() => page.container.textContent?.includes("Cleanup by hand") === true);
    const select = page.container.querySelector<HTMLSelectElement>("select[aria-label=Cleanup]") as HTMLSelectElement;
    await act(async () => {
      select.value = "reset";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button(page.container, "Run cleanup"));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    await click(button(dialog, "Clean"));
    await until(() => page.farm.state.requests.some((each) => each.path.endsWith("/clean")));
    expect(page.farm.state.requests.find((each) => each.path.endsWith("/clean"))?.body).toEqual({ mode: "reset" });

    const status = () => page.container.querySelector("header [data-status]")?.getAttribute("data-status");
    await setStatus(page, "c6-d4e5f6", "cleaning");
    await until(() => status() === "cleaning");
    await setStatus(page, "c6-d4e5f6", "free");
    await until(() => status() === "free");
  });

  it("toggles identify: blinking after the first click, off after the second or when the blink ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    const page = await render("/boards/c6-d4e5f6");
    await until(() => page.container.querySelector("[data-identify]") !== null);
    await click(button(page.container, "Identify"));
    await until(() => page.container.querySelector("[data-identify=on]") !== null);
    expect(page.container.textContent).toContain("Blinking, 1:00 left");
    expect(page.farm.state.requests.find((each) => each.path.endsWith("/identify"))?.body).toEqual({
      on: true,
      seconds: 60,
    });

    await click(button(page.container, "Stop blinking"));
    await until(() => page.container.querySelector("[data-identify=off]") !== null);
    expect(page.farm.state.requests.filter((each) => each.path.endsWith("/identify")).at(-1)?.body).toEqual({
      on: false,
    });

    // On again once the button takes clicks (it is disabled while a request runs), then the blink's 60 s pass: the
    // toggle turns itself off.
    await until(() => !button(page.container, "Identify").disabled);
    await click(button(page.container, "Identify"));
    await until(() => page.container.querySelector("[data-identify=on]") !== null);
    vi.setSystemTime(new Date(new Date(NOW).getTime() + 61_000));
    // The page reads the clock once a second; a loaded machine may take longer.
    await until(() => page.container.querySelector("[data-identify=off]") !== null, 10_000);
  });

  it("lights the board's port up when it is unplugged during the unplug check", async () => {
    const page = await render("/boards/c3-2f0e35");
    await until(() => page.container.querySelector("[data-port]") !== null);
    const mine = () => page.container.querySelector<HTMLElement>("[data-mine]");
    expect(mine()?.dataset.port).toBe("5");
    expect(page.container.querySelectorAll("[data-port]")).toHaveLength(7);
    await click(button(page.container, "Unplug check"));
    expect(mine()?.dataset.found).toBeUndefined();
    const started = performance.now();
    await live(page, event("board.removed", { boardId: "c3-2f0e35" }));
    await until(() => mine()?.dataset.found === "true", 1000);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(page.container.querySelector("[data-unplug=found]")?.textContent).toContain("disappeared from port 5");
  });

  it("holds a free board for the owner with a note", async () => {
    const page = await render("/boards/c6-d4e5f6");
    await until(() => page.container.textContent?.includes("Hold for me") === true);
    await click(button(page.container, "Hold for me"));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    const note = dialog.querySelector<HTMLInputElement>("input") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(note, "on my desk");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button(dialog, "Hold"));
    await until(() => page.farm.state.requests.some((each) => each.path.endsWith("/hold")));
    expect(page.farm.state.requests.find((each) => each.path.endsWith("/hold"))).toMatchObject({
      method: "POST",
      path: "/api/v1/boards/c6-d4e5f6/hold",
      body: { note: "on my desk", forceRelease: false },
    });
  });

  it("offers force release and hold, or a ticket, on a board an agent leases", async () => {
    const page = await render("/boards/c6-a1b2c3");
    await until(() => page.container.textContent?.includes("Force release and hold") === true);
    expect(button(page.container, "Queue for this board")).toBeDefined();
    await click(button(page.container, "Force release and hold"));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.textContent).toContain("laptop-claude");
    // The button waits for the board list, which names the lease's other boards.
    await until(() => !button(dialog, "Force release and hold").disabled);
    await click(button(dialog, "Force release and hold"));
    await until(() => page.farm.state.requests.some((each) => each.path.endsWith("/hold")));
    expect(page.farm.state.requests.find((each) => each.path.endsWith("/hold"))?.body).toEqual({ forceRelease: true });
  });

  it("names the other boards of the lease that force release and hold ends", async () => {
    const page = await render("/boards/c6-a1b2c3");
    const other = page.farm.state.boards.find((each) => each.id === "c6-d4e5f6") as Board;
    other.status = "leased";
    other.holder = LEASED.holder;
    await until(() => page.container.textContent?.includes("Force release and hold") === true);
    await click(button(page.container, "Force release and hold"));
    await until(() => document.querySelector("dialog[open] [data-other-boards]") !== null);
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.querySelector("[data-other-boards]")?.textContent).toBe("c6-d4e5f6");
    expect(dialog.textContent).toContain("it ends on that board too");
  });

  it("greys out eFuse protection on a board an agent leases", async () => {
    const page = await render("/boards/c6-a1b2c3");
    await until(() => page.container.querySelector("form[aria-label='Board settings']") !== null);
    const form = page.container.querySelector("form[aria-label='Board settings']") as HTMLFormElement;
    const protection = [...form.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].find((each) =>
      each.closest("label")?.textContent?.includes("Protection against permanent damage"),
    );
    expect(protection?.disabled).toBe(true);
    expect(form.textContent).toContain("It cannot change while the board is leased (not held).");
  });

  it("saves only the settings that changed, and shows the pins led=auto drives", async () => {
    const page = await render("/boards/c6-d4e5f6");
    await until(() => page.container.querySelector("form[aria-label='Board settings']") !== null);
    const form = page.container.querySelector("form[aria-label='Board settings']") as HTMLFormElement;
    expect(form.textContent).toContain("auto drives GPIO8 on this chip.");
    const tags = form.querySelector<HTMLInputElement>("input[id$=-tags]") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(tags, "bme280@i2c, psram");
      tags.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => form.requestSubmit());
    await until(() => page.farm.state.requests.some((each) => each.method === "PATCH"));
    expect(page.farm.state.requests.find((each) => each.method === "PATCH")).toMatchObject({
      path: "/api/v1/boards/c6-d4e5f6/settings",
      body: { tags: ["bme280@i2c", "psram"] },
    });
  });

  it("shows the server's refusal of an LED pin", async () => {
    const page = await render("/boards/c6-d4e5f6");
    await until(() => page.container.querySelector("form[aria-label='Board settings']") !== null);
    const form = page.container.querySelector("form[aria-label='Board settings']") as HTMLFormElement;
    const kind = form.querySelector<HTMLSelectElement>("select[id$=-led]") as HTMLSelectElement;
    await act(async () => {
      kind.value = "gpio";
      kind.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const pin = form.querySelector<HTMLInputElement>("input[aria-label='LED pin']") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(pin, "07");
      pin.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => form.requestSubmit());
    await until(() => document.body.textContent?.includes("GPIO7 is a flash pin on esp32") === true);
    expect(page.farm.state.requests.find((each) => each.method === "PATCH")?.body).toEqual({ led: "gpio:7" });
  });

  it("shows a placeholder instead of the preview for a board that is not plugged in", async () => {
    const page = await render("/boards/c3-2f0e35");
    await until(() => page.container.querySelector("[role=log]") !== null);
    expect(page.previews.at(-1)?.url).toBe("ws://localhost:3000/api/v1/boards/c3-2f0e35/preview");
    await live(page, event("board.removed", { boardId: "c3-2f0e35" }));
    await until(() => page.container.querySelector("[data-testid=preview-placeholder]") !== null);
    expect(page.previews.at(-1)?.closed).toBe(true);
  });
});

/** Types `text` into the input with ID `id`, as React sees typing. */
async function typeInto(id: string, text: string): Promise<void> {
  const input = document.getElementById(id) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the Settings view's host health", () => {
  it("shows the readings, refuses both thresholds at once, and sends only what changed", async () => {
    const page = await render("/settings");
    await until(() => document.getElementById("host-disk") !== null);
    expect(page.container.textContent).toContain("The data partition is 42.1% full");
    expect(page.container.textContent).toContain("The Raspberry Pi is at 51.2 °C.");
    expect(page.container.textContent).toContain("No version check has answered yet.");
    const section = document.getElementById("host-disk")?.closest("form") as HTMLFormElement;

    await typeInto("host-disk", "100");
    await typeInto("host-temperature", "39");
    await click(button(section, "Save"));
    expect(section.querySelector('[role="alert"]')?.textContent).toBe(
      "Disk: A whole number from 50 to 99. Temperature: A whole number from 40 to 100.",
    );
    expect(page.farm.state.requests.some((each) => each.method === "PATCH")).toBe(false);

    await typeInto("host-disk", "85");
    await typeInto("host-temperature", "80");
    await click(document.getElementById("host-version-check") as HTMLElement);
    await click(button(section, "Save"));
    await until(() => page.farm.state.requests.some((each) => each.method === "PATCH"));
    expect(page.farm.state.requests.filter((each) => each.method === "PATCH")).toEqual([
      { method: "PATCH", path: "/api/v1/settings/host", body: { diskUsagePercent: 85, versionCheck: false } },
    ]);
  });

  it("checks a threshold within its bounds and says what the version check found", () => {
    expect(checkThreshold("diskUsagePercent", "50")).toEqual({ value: 50 });
    expect(checkThreshold("diskUsagePercent", "49")).toEqual({ error: "A whole number from 50 to 99." });
    expect(checkThreshold("temperatureCelsius", "80.5")).toEqual({ error: "A whole number from 40 to 100." });
    expect(checkThreshold("temperatureCelsius", " ")).toEqual({ error: "A whole number from 40 to 100." });
    expect(describeVersionCheck({ latestVersion: null, versionCheckedAt: null })).toBe(
      "No version check has answered yet.",
    );
    expect(describeVersionCheck({ latestVersion: null, versionCheckedAt: NOW })).toMatch(
      /^The last check found no release \(checked .+\)\.$/,
    );
    expect(describeVersionCheck({ latestVersion: "0.4.0", versionCheckedAt: NOW })).toMatch(
      /^The newest release is 0\.4\.0 \(checked .+\)\.$/,
    );
  });
});

describe("the Queue view", () => {
  it("asks for every owner's tickets with owner=all, since GET /tickets alone answers the owner's own", async () => {
    const page = await render("/queue");
    const asked = () => page.farm.state.requests.filter((each) => each.path === "/api/v1/tickets");
    await until(() => asked().length > 0);
    expect(asked().map((each) => each.search)).toEqual(asked().map(() => "?owner=all"));
    await until(() => page.container.textContent?.includes("ci-runner") === true);
  });
});

describe("the Tokens view", () => {
  it("shows a new token once and closes only after the owner says it is saved", async () => {
    const page = await render("/tokens");
    await until(() => page.container.querySelector("[data-token=laptop-claude]") !== null);
    await click(button(page.container, "New token"));
    const dialog = () => document.querySelector("dialog[open]") as HTMLElement;
    const name = dialog().querySelector<HTMLInputElement>("input[name=name]") as HTMLInputElement;
    name.value = "ci runner";
    await act(async () => dialog().querySelector("form")?.requestSubmit());
    expect(dialog().querySelector("[role=alert]")?.textContent).toContain("Not a token name");
    expect(page.farm.state.requests.some((each) => each.method === "POST")).toBe(false);

    name.value = "ci-runner";
    await act(async () => dialog().querySelector("form")?.requestSubmit());
    await until(() => document.querySelector("[data-testid=token-reveal]") !== null);
    expect(page.farm.state.requests.find((each) => each.method === "POST")?.body).toEqual({ name: "ci-runner" });
    const reveal = dialog();
    expect(reveal.querySelector<HTMLInputElement>("input[aria-label=Token]")?.value).toBe(`by_${"a".repeat(64)}`);
    expect(reveal.textContent).toContain("~/.config/boardyard/config.toml");
    // Neither Escape nor a close button ends the reveal before the acknowledgement.
    expect(reveal.querySelector("button[aria-label=Close]")).toBeNull();
    await act(async () => reveal.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(document.querySelector("[data-testid=token-reveal]")).not.toBeNull();
    const close = button(reveal, "Close");
    expect(close.disabled).toBe(true);
    await click(reveal.querySelector<HTMLInputElement>("input[type=checkbox]") as HTMLInputElement);
    expect(close.disabled).toBe(false);
    await click(close);
    await until(() => document.querySelector("dialog[open]") === null);
  });

  it("says how many active leases a revocation ends before it revokes", async () => {
    const page = await render("/tokens");
    await until(() => page.container.querySelector("[data-token=laptop-claude]") !== null);
    await click(button(page.container, "Revoke"));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.querySelector("[data-testid=revoke-leases]")?.textContent).toBe("It ends 2 active leases");
    expect(page.farm.state.requests.some((each) => each.method === "DELETE")).toBe(false);
    await click(button(dialog, "Revoke"));
    await until(() => page.farm.state.requests.some((each) => each.method === "DELETE"));
    expect(page.farm.state.requests.find((each) => each.method === "DELETE")?.path).toBe("/api/v1/tokens/t-1");
  });
});

describe("the tables that turn into cards on a phone", () => {
  // Below md, index.css shows each row of a stacked-table as a card, each cell under its column's name from its
  // data-label (jsdom has no layout, so this checks what the cards are made of, not the breakpoint).
  it.each([
    ["/queue", "Token", "ci-runner"],
    ["/sessions", "End reason", "revoked_by_user (token_expired)"],
    ["/tokens", "Name", "laptop-claude"],
    ["/settings", "Hub, port", "1-1, port 1"],
    ["/boards/c6-a1b2c3", "End reason", "revoked_by_user"],
  ])("%s names every cell after its column, and leaves only the actions unnamed", async (path, label, value) => {
    const page = await render(path);
    await until(() => page.container.querySelector("table.stacked-table tbody td") !== null);
    const cells: HTMLTableCellElement[] = [];
    for (const table of page.container.querySelectorAll("table.stacked-table")) {
      const headers = [...table.querySelectorAll("thead th")];
      for (const row of table.querySelectorAll("tbody tr")) {
        const rowCells = [...row.querySelectorAll<HTMLTableCellElement>(":scope > td")];
        expect(rowCells).toHaveLength(headers.length);
        rowCells.forEach((cell, index) => {
          const header = headers[index] as HTMLTableCellElement;
          if (header.querySelector(".sr-only") !== null) {
            expect(cell.dataset.label).toBeUndefined();
            return;
          }
          expect(cell.dataset.label).toBe(header.textContent);
          // One child, so the value stays beside its name in the card's two columns.
          expect(cell.childNodes.length).toBeLessThanOrEqual(1);
          cells.push(cell);
        });
      }
    }
    expect(cells.filter((cell) => cell.dataset.label === label).map((cell) => cell.textContent)).toContain(value);
    if (path === "/sessions") {
      // The most involved cell: an active long lease's state with its End button, still one child.
      const ended = page.container.querySelector('[data-mode="long"] td[data-label="Ended"]');
      expect(ended?.childNodes.length).toBe(1);
      expect(ended?.querySelector("button")?.textContent).toBe("End");
    }
  });
});

describe("the serial preview", () => {
  it("stops after sockets that never open, says so, and starts again on Retry", async () => {
    const buffer = new LogBuffer();
    const sockets: FakeSocket[] = [];
    const connection = new PreviewConnection({
      boardId: "c6-gone00",
      buffer,
      retryDelaysMs: [1],
      connect: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        // Refused before the upgrade: the browser reports a close without opening.
        setTimeout(() => socket.onclose?.({ code: 1006, reason: "" }), 0);
        return socket;
      },
    });
    connection.start();
    await until(() => connection.snapshot().connection === "ended");
    expect(sockets).toHaveLength(PREVIEW_GIVE_UP);
    expect(describePreview(connection.snapshot())).toBe(
      "The preview stopped: the server refused it or did not answer.",
    );
    connection.retry();
    await until(() => connection.snapshot().connection === "ended" && sockets.length === 2 * PREVIEW_GIVE_UP);
    connection.stop();
  });

  it("keeps the rows in view where they are while paused and the oldest lines are dropped", async () => {
    const { container, frame } = await preview(40);
    const log = container.querySelector<HTMLElement>("[role=log]") as HTMLElement;
    let top = 0;
    Object.defineProperty(log, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => 40 * 20 + 1000 });
    Object.defineProperty(log, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = value;
      },
    });
    await frame(Array.from({ length: 30 }, (_, i) => `line ${i + 1}\n`).join(""));
    top = 300;
    await act(async () => log.dispatchEvent(new Event("scroll")));
    expect(log.dataset.follow).toBe("false");
    // 20 more lines: the buffer keeps 40, so the 10 oldest go, and the view moves up by 10 rows.
    await frame(Array.from({ length: 20 }, (_, i) => `line ${i + 31}\n`).join(""));
    expect(top).toBe(100);
  });

  async function preview(maxLines?: number) {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const buffer = new LogBuffer({ notifyMs: 0, ...(maxLines === undefined ? {} : { maxLines }) });
    const sockets: FakeSocket[] = [];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const connect = (url: string) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    };
    await act(async () => root.render(createElement(SerialPreview, { boardId: "c6-d4e5f6", buffer, connect })));
    pages.push({ container, history: createMemoryHistory(), root, live: [], previews: sockets, farm: fakeFarm() });
    const socket = sockets[0] as FakeSocket;
    await act(async () => socket.open());
    const frame = async (text: string) => {
      await act(async () => socket.deliver({ type: "data", at: NOW, text }));
      await act(async () => buffer.flush());
    };
    return { container, buffer, socket, frame };
  }

  it("shows ESP-IDF colours without escape characters and redraws a \\r progress line in place", async () => {
    const { container, socket, frame } = await preview();
    await act(async () => socket.deliver({ type: "source", source: "console", reason: null }));
    expect(container.querySelector("[data-testid=preview-status]")?.textContent).toContain("read from its port");
    await frame("\u001b[0;32mI (290) cpu_start: Starting scheduler.\u001b[0m\r\n\u001b[0;33mW (300) wifi");
    await frame(": no AP\u001b[0m\r\n");
    await frame("Writing at 0x00010000 (10 %)\r");
    await frame("Writing at 0x00020000 (60 %)\r");
    await frame("Writing at 0x00030000 (100 %)\r\nDone.\r\n");
    const rows = [...container.querySelectorAll("[data-line]")];
    const texts = rows.map((row) => row.lastElementChild?.textContent);
    expect(texts).toEqual([
      "I (290) cpu_start: Starting scheduler.",
      "W (300) wifi: no AP",
      "Writing at 0x00030000 (100 %)",
      "Done.",
    ]);
    expect(container.textContent).not.toContain("\u001b");
    expect(container.textContent).not.toContain("[0;32m");
    const green = rows[0]?.lastElementChild?.firstElementChild as HTMLElement;
    expect(green.style.color).toBe("rgb(13, 188, 121)");
    const yellow = rows[1]?.lastElementChild?.firstElementChild as HTMLElement;
    expect(yellow.style.color).toBe("rgb(229, 229, 16)");
    expect(yellow.textContent).toBe("W (300) wifi: no AP");
  });

  it("pauses autoscroll while scrolled up, keeps taking lines, and resumes at the bottom", async () => {
    const { container, frame } = await preview();
    const log = container.querySelector<HTMLElement>("[role=log]") as HTMLElement;
    let top = 0;
    Object.defineProperty(log, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(log, "scrollHeight", {
      configurable: true,
      get: () => container.querySelectorAll("[data-line]").length * 20 + 1000,
    });
    Object.defineProperty(log, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = value;
      },
    });
    const lines = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => `line ${from + i}\n`).join("");
    await frame(lines(1, 30));
    expect(log.dataset.follow).toBe("true");
    expect(top).toBeGreaterThan(0);

    // The owner scrolls up: autoscroll stops, and new lines arrive without moving the view.
    top = 0;
    await act(async () => log.dispatchEvent(new Event("scroll")));
    expect(log.dataset.follow).toBe("false");
    await frame(lines(31, 5));
    expect(top).toBe(0);
    expect(button(container, "5 new lines, resume autoscroll")).toBeDefined();

    // Back at the bottom: autoscroll resumes.
    top = log.scrollHeight - log.clientHeight;
    await act(async () => log.dispatchEvent(new Event("scroll")));
    expect(log.dataset.follow).toBe("true");
    await frame(lines(36, 1));
    expect(top).toBe(log.scrollHeight);
    expect([...container.querySelectorAll("button")].some((each) => each.textContent?.includes("resume"))).toBe(false);
  });

  it("finds lines with the search and never writes to the socket", async () => {
    const { container, socket, frame } = await preview();
    await frame("boot ok\nheartbeat 1\nheartbeat 2\nidle\n");
    const search = container.querySelector<HTMLInputElement>("input[type=search]") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(search, "HEARTBEAT");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([...container.querySelectorAll("[data-line] mark")].map((each) => each.textContent)).toEqual([
      "heartbeat",
      "heartbeat",
    ]);
    expect(container.querySelector("[data-testid=preview-matches]")?.textContent).toBe("2 of 4 lines");
    expect(socket.send).not.toHaveBeenCalled();
  });
});
