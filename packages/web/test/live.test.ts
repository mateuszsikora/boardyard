import type { Board, BoardDetail, BoardList, FarmEvent, Slot, SlotList } from "@boardyard/shared";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTH_ENDED_CODE,
  applyEvent,
  changesNotifications,
  eventsUrl,
  LiveEvents,
  type LiveSocket,
} from "../src/api/live.ts";
import { boardQuery, boardsQuery, queryKeys } from "../src/api/queries.ts";

/** A socket the test opens, sends to and drops by hand. */
class FakeSocket implements LiveSocket {
  onopen: LiveSocket["onopen"] = null;
  onmessage: LiveSocket["onmessage"] = null;
  onclose: LiveSocket["onclose"] = null;
  onerror: LiveSocket["onerror"] = null;
  closed: { code?: number; reason?: string } | undefined;

  open() {
    this.onopen?.({});
  }
  send(event: unknown) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  drop(code = 1006, reason = "") {
    this.onerror?.({});
    this.onclose?.({ code, reason });
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
}

const NOW = "2026-12-03T10:00:00.000Z";

function board(id: string, extra: Partial<Board> = {}): Board {
  return {
    id,
    family: "esp",
    chip: "esp32c6",
    status: "free",
    unavailableReason: null,
    fingerprint: { kind: "mac", value: `mac-${id}` },
    slot: "1-2:1",
    interfaces: [],
    recoverable: true,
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
    power: null,
    tags: [],
    note: null,
    cleanup: "full",
    flashSize: null,
    holder: null,
    queueLength: 0,
    health: {
      flashWear: null,
      lastVerify: null,
      lastSelfTest: null,
      lastDeepTest: null,
      odometer: {
        scope: "fingerprint",
        since: NOW,
        leases: 0,
        leasedSeconds: 0,
        poweredSeconds: 0,
        flashWrites: 0,
        eraseCycles: 0,
        cleanups: 0,
        resets: 0,
        powerCycles: 0,
        failures: {},
      },
    },
    ...extra,
  } as Board;
}

let eventId = 1;
function statusEvent(boardId: string, status: Board["status"], previous: Board["status"]): FarmEvent {
  return {
    id: String(eventId++),
    type: "board.status",
    at: NOW,
    level: "info",
    data: { boardId, status, previous, unavailableReason: null },
  };
}

/**
 * A query client whose board list comes from `fetchBoards`, watched as a page would, and a live layer on fakes. With
 * `detailOf`, the page is that board's Board view opened by its URL: it watches only the board's detail, which comes
 * from `fetchBoard`, and no list.
 */
function setup({ detailOf }: { detailOf?: string } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let boards: Board[] = [board("c6-a1b2c3"), board("c6-d4e5f6")];
  const fetchBoards = vi.fn(async (): Promise<BoardList> => ({ boards: structuredClone(boards) }));
  const fetchBoard = vi.fn(async (): Promise<BoardDetail> => ({ ...board(detailOf ?? ""), recentLeases: [] }));
  queryClient.setQueryDefaults(queryKeys.boards, { queryFn: fetchBoards });
  const observer =
    detailOf === undefined
      ? new QueryObserver(queryClient, { ...boardsQuery, queryFn: fetchBoards })
      : new QueryObserver(queryClient, { ...boardQuery(detailOf), queryFn: fetchBoard });
  const unsubscribe = observer.subscribe(() => {});
  const sockets: FakeSocket[] = [];
  const onAuthEnded = vi.fn();
  const live = new LiveEvents({
    queryClient,
    connect: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onAuthEnded,
  });
  const cached = () => queryClient.getQueryData<BoardList>(queryKeys.boards);
  return {
    queryClient,
    live,
    sockets,
    fetchBoards,
    fetchBoard,
    cached,
    onAuthEnded,
    setBoards: (next: Board[]) => {
      boards = next;
    },
    cleanup: () => {
      unsubscribe();
      live.stop();
      queryClient.clear();
    },
  };
}

let current: ReturnType<typeof setup> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  current?.cleanup();
  current = undefined;
  vi.useRealTimers();
});

/** Lets the query client's promises and the timers they start settle. */
async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

describe("the live layer", () => {
  it("writes a board.status event into the cached board list without a refetch", async () => {
    current = setup();
    const { live, sockets, fetchBoards, cached } = current;
    await settle();
    expect(fetchBoards).toHaveBeenCalledTimes(1);
    live.start();
    sockets[0]?.open();
    await settle();
    const fetchesAfterOpen = fetchBoards.mock.calls.length;

    sockets[0]?.send(statusEvent("c6-d4e5f6", "error", "free"));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(cached()?.boards.map((each) => [each.id, each.status])).toEqual([
      ["c6-a1b2c3", "free"],
      ["c6-d4e5f6", "error"],
    ]);
    expect(fetchBoards).toHaveBeenCalledTimes(fetchesAfterOpen);
    expect(live.snapshot()).toEqual({ state: "live", downSince: null });
  });

  it("shows a lease at once and refetches for its holder, which board.status does not carry", async () => {
    current = setup();
    const { live, sockets, fetchBoards, cached } = current;
    live.start();
    sockets[0]?.open();
    await settle();
    const before = fetchBoards.mock.calls.length;

    sockets[0]?.send(statusEvent("c6-d4e5f6", "leased", "free"));
    expect(cached()?.boards.find((each) => each.id === "c6-d4e5f6")?.status).toBe("leased");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchBoards).toHaveBeenCalledTimes(before + 1);

    sockets[0]?.send(statusEvent("c6-d4e5f6", "cleaning", "leased"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchBoards).toHaveBeenCalledTimes(before + 2);
  });

  it("refetches for an event that arrives while the list is being fetched, whose answer may predate it", async () => {
    current = setup();
    const { live, sockets, fetchBoards, cached, setBoards } = current;
    live.start();
    sockets[0]?.open();
    await settle();
    // The server answers the next request slowly, with the state from before the event.
    let answer: (list: BoardList) => void = () => {};
    fetchBoards.mockImplementationOnce(() => new Promise<BoardList>((resolve) => (answer = resolve)));
    void current.queryClient.invalidateQueries({ queryKey: queryKeys.boards });
    await settle();
    const before = fetchBoards.mock.calls.length;
    setBoards([board("c6-a1b2c3"), board("c6-d4e5f6", { status: "error" })]);
    sockets[0]?.send(statusEvent("c6-d4e5f6", "error", "free"));
    answer({ boards: [board("c6-a1b2c3"), board("c6-d4e5f6")] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchBoards).toHaveBeenCalledTimes(before + 1);
    expect(cached()?.boards.find((each) => each.id === "c6-d4e5f6")?.status).toBe("error");
  });

  it("refetches the lists once when its socket opens, so nothing that happened before it is missed", async () => {
    current = setup();
    const { live, sockets, fetchBoards } = current;
    await settle();
    expect(fetchBoards).toHaveBeenCalledTimes(1);
    live.start();
    expect(live.snapshot().state).toBe("connecting");
    sockets[0]?.open();
    await settle();
    expect(fetchBoards).toHaveBeenCalledTimes(2);
  });

  it("reconnects a dropped socket and refetches the lists once", async () => {
    current = setup();
    const { live, sockets, fetchBoards, cached, setBoards } = current;
    live.start();
    sockets[0]?.open();
    await settle();
    const before = fetchBoards.mock.calls.length;

    sockets[0]?.drop();
    expect(live.snapshot().state).toBe("reconnecting");
    // While no socket listens, a board is unplugged; no event will ever tell this tab.
    setBoards([board("c6-a1b2c3")]);
    await vi.advanceTimersByTimeAsync(600);
    expect(sockets).toHaveLength(2);
    expect(fetchBoards).toHaveBeenCalledTimes(before);

    sockets[1]?.open();
    await settle();
    expect(live.snapshot()).toEqual({ state: "live", downSince: null });
    expect(fetchBoards).toHaveBeenCalledTimes(before + 1);
    expect(cached()?.boards.map((each) => each.id)).toEqual(["c6-a1b2c3"]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchBoards).toHaveBeenCalledTimes(before + 1);
  });

  it("turns stale when it cannot reconnect, and live again when it can", async () => {
    current = setup();
    const { live, sockets } = current;
    const states: string[] = [];
    live.subscribe(() => states.push(live.snapshot().state));
    live.start();
    sockets[0]?.open();
    sockets[0]?.drop();
    const downSince = live.snapshot().downSince;
    expect(downSince).not.toBeNull();
    // Every attempt fails at once; the waits between them grow.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(2_000);
      sockets.at(-1)?.drop();
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(live.snapshot()).toEqual({ state: "stale", downSince });
    const attempts = sockets.length;
    expect(attempts).toBeGreaterThan(3);
    expect(attempts).toBeLessThan(10);

    await vi.advanceTimersByTimeAsync(10_000);
    sockets.at(-1)?.open();
    expect(live.snapshot()).toEqual({ state: "live", downSince: null });
    expect(states).toEqual(["live", "reconnecting", "stale", "live"]);
  });

  it("stops and reports the session's end when the server closes the socket for it", async () => {
    current = setup();
    const { live, sockets, onAuthEnded } = current;
    live.start();
    sockets[0]?.open();
    sockets[0]?.drop(AUTH_ENDED_CODE, "The session or token that opened this socket has ended.");
    expect(onAuthEnded).toHaveBeenCalledTimes(1);
    expect(live.snapshot().state).toBe("stale");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });

  it("refetches once for a burst of events it cannot patch, and for an event it cannot read", async () => {
    current = setup();
    const { live, sockets, fetchBoards } = current;
    live.start();
    sockets[0]?.open();
    await settle();
    const before = fetchBoards.mock.calls.length;
    const socket = sockets[0] as FakeSocket;
    socket.send({ id: "90", type: "ticket.expired", at: NOW, level: "info", data: { ticketId: "t-1" } });
    socket.send({ id: "91", type: "board.flash_health", at: NOW, level: "warning", data: { boardId: "c6-a1b2c3" } });
    socket.send({ id: "92", type: "board.future_thing", at: NOW, level: "info", data: {} });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchBoards).toHaveBeenCalledTimes(before + 1);
  });

  it("reads the notifications again, and nothing else, after a board.status that may have stored one", async () => {
    current = setup();
    const { live, sockets, fetchBoards, queryClient } = current;
    const fetchNotifications = vi.fn(async () => ({ notifications: [], total: 0, unread: 0 }));
    const notifications = new QueryObserver(queryClient, {
      queryKey: queryKeys.notificationList(50),
      queryFn: fetchNotifications,
      staleTime: Number.POSITIVE_INFINITY,
    });
    const unsubscribe = notifications.subscribe(() => {});
    live.start();
    sockets[0]?.open();
    await settle();
    const boardsBefore = fetchBoards.mock.calls.length;
    const notificationsBefore = fetchNotifications.mock.calls.length;

    sockets[0]?.send(statusEvent("c6-d4e5f6", "cleaning", "free"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchNotifications).toHaveBeenCalledTimes(notificationsBefore);
    sockets[0]?.send(statusEvent("c6-d4e5f6", "tainted", "cleaning"));
    sockets[0]?.send(statusEvent("c6-a1b2c3", "error", "free"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchNotifications).toHaveBeenCalledTimes(notificationsBefore + 1);
    expect(fetchBoards).toHaveBeenCalledTimes(boardsBefore);
    unsubscribe();
  });

  it("fetches a Board view opened without the list again once for a lease, which board.status does not carry", async () => {
    current = setup({ detailOf: "c6-d4e5f6" });
    const { live, sockets, fetchBoard, fetchBoards, queryClient } = current;
    live.start();
    sockets[0]?.open();
    await vi.advanceTimersByTimeAsync(1_000);
    const before = fetchBoard.mock.calls.length;

    sockets[0]?.send(statusEvent("c6-d4e5f6", "leased", "free"));
    expect(queryClient.getQueryData<BoardDetail>(queryKeys.board("c6-d4e5f6"))?.status).toBe("leased");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchBoard).toHaveBeenCalledTimes(before + 1);

    sockets[0]?.send(statusEvent("c6-d4e5f6", "free", "cleaning"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchBoard).toHaveBeenCalledTimes(before + 1);
    expect(fetchBoards).not.toHaveBeenCalled();
  });

  it("closes its socket and stops reconnecting on stop", async () => {
    current = setup();
    const { live, sockets } = current;
    live.start();
    sockets[0]?.open();
    live.stop();
    expect(sockets[0]?.closed?.code).toBe(1000);
    sockets[0]?.drop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });
});

describe("applyEvent", () => {
  it("refetches a Board view opened without the list when its board is leased or released", () => {
    // Opened by its URL or reloaded, the Board view caches only the board's detail: the holder that a lease brings
    // is not in board.status, so it needs the refetch as much as the list does.
    const queryClient = new QueryClient();
    queryClient.setQueryData<BoardDetail>(queryKeys.board("c6-d4e5f6"), { ...board("c6-d4e5f6"), recentLeases: [] });
    expect(applyEvent(queryClient, statusEvent("c6-d4e5f6", "leased", "free"))).toBe("refetch");
    expect(queryClient.getQueryData<BoardDetail>(queryKeys.board("c6-d4e5f6"))?.status).toBe("leased");
    expect(applyEvent(queryClient, statusEvent("c6-d4e5f6", "cleaning", "leased"))).toBe("refetch");
    expect(applyEvent(queryClient, statusEvent("c6-d4e5f6", "free", "cleaning"))).toBe("ignored");
    expect(applyEvent(queryClient, statusEvent("c6-a1b2c3", "leased", "free"))).toBe("ignored");
  });

  it("adds, replaces and removes boards, and moves a holder's deadlines", () => {
    const queryClient = new QueryClient();
    const holder = {
      owner: { kind: "token", name: "laptop" },
      leaseId: "l-1",
      mode: "exclusive",
      since: NOW,
      idleExpiresAt: NOW,
      hardExpiresAt: null,
      until: null,
    } as unknown as NonNullable<Board["holder"]>;
    queryClient.setQueryData<BoardList>(queryKeys.boards, { boards: [board("c6-a1b2c3", { holder })] });
    const event = (type: string, data: unknown) => ({ id: "1", at: NOW, level: "info", type, data }) as FarmEvent;

    expect(applyEvent(queryClient, event("board.added", { board: board("c6-d4e5f6") }))).toBe("patched");
    expect(applyEvent(queryClient, event("board.added", { board: board("c6-d4e5f6", { chip: "esp32" }) }))).toBe(
      "patched",
    );
    const later = "2026-12-03T10:05:00.000Z";
    expect(applyEvent(queryClient, event("lease.renewed", { leaseId: "l-1", idleExpiresAt: later, until: null }))).toBe(
      "patched",
    );
    expect(
      queryClient.getQueryData<BoardList>(queryKeys.boards)?.boards.find((each) => each.id === "c6-a1b2c3")?.holder
        ?.idleExpiresAt,
    ).toBe(later);
    // An unplugged board stays, as GET /boards keeps it, with every interface absent; its status and its slot's
    // power come with the refetch.
    queryClient.setQueryData<BoardList>(queryKeys.boards, (list) =>
      list === undefined
        ? list
        : {
            boards: list.boards.map((each) =>
              each.id === "c6-a1b2c3"
                ? {
                    ...each,
                    interfaces: [
                      {
                        type: "uart",
                        slot: "1-2:1",
                        vid: "1a86",
                        pid: "55d3",
                        serial: null,
                        tty: "/dev/ttyACM0",
                        present: true,
                      },
                    ],
                  }
                : each,
            ),
          },
    );
    expect(applyEvent(queryClient, event("board.removed", { boardId: "c6-a1b2c3" }))).toBe("refetch");
    const list = queryClient.getQueryData<BoardList>(queryKeys.boards);
    expect(list?.boards.map((each) => [each.id, each.chip])).toEqual([
      ["c6-a1b2c3", "esp32c6"],
      ["c6-d4e5f6", "esp32"],
    ]);
    expect(list?.boards[0]?.interfaces).toEqual([
      { type: "uart", slot: "1-2:1", vid: "1a86", pid: "55d3", serial: null, tty: null, present: false },
    ]);

    // A status of a board the list does not hold: the list is behind, read it again.
    expect(applyEvent(queryClient, statusEvent("c6-999999", "free", "probing"))).toBe("refetch");
    expect(applyEvent(queryClient, event("lease.ended", { leaseId: "l-1" }))).toBe("refetch");
    expect(applyEvent(queryClient, event("ticket.queued", { ticketId: "t-1" }))).toBe("refetch");
    expect(applyEvent(queryClient, event("lease.operation.started", { leaseId: "l-1" }))).toBe("ignored");
  });

  it("refetches when a board is added in a slot the cached slot list lacks, a hub plugged in since", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<BoardList>(queryKeys.boards, { boards: [board("c6-a1b2c3")] });
    const slot = (id: string): Slot => ({
      id,
      hub: { vid: "0bda", pid: "5411", path: id.slice(0, id.lastIndexOf(":")) },
      port: Number(id.slice(id.lastIndexOf(":") + 1)),
      usb3Twin: null,
      power: { backend: "none", verdict: "unverified", state: "unknown" },
      boardId: null,
    });
    const added = (extra: Partial<Board>) =>
      ({
        id: "1",
        at: NOW,
        level: "info",
        type: "board.added",
        data: { board: board("c6-d4e5f6", extra) },
      }) as FarmEvent;

    // Without a cached slot list there is nothing to compare with.
    expect(applyEvent(queryClient, added({ slot: "1-3.1:3" }))).toBe("patched");
    queryClient.setQueryData<SlotList>(queryKeys.slots, { slots: [slot("1-2:1"), slot("1-2:2")] });
    expect(applyEvent(queryClient, added({ slot: "1-2:2" }))).toBe("patched");
    expect(applyEvent(queryClient, added({ slot: "1-3.1:3" }))).toBe("refetch");
    const second = {
      type: "usb-serial-jtag",
      slot: "1-3.1:4",
      vid: "303a",
      pid: "1001",
      serial: null,
      tty: "/dev/ttyACM1",
      present: true,
    } as const;
    expect(applyEvent(queryClient, added({ slot: "1-2:2", interfaces: [second] }))).toBe("refetch");
    expect(applyEvent(queryClient, added({ slot: "1-2:2", interfaces: [{ ...second, present: false }] }))).toBe(
      "patched",
    );
  });

  it("leaves an uncached board list alone", () => {
    const queryClient = new QueryClient();
    expect(applyEvent(queryClient, statusEvent("c6-a1b2c3", "leased", "free"))).toBe("ignored");
    expect(queryClient.getQueryData(queryKeys.boards)).toBeUndefined();
  });
});

describe("changesNotifications", () => {
  it("is true for the events that may store a notification or mark one read", () => {
    expect(changesNotifications(statusEvent("c6-a1b2c3", "unreachable", "cleaning"))).toBe(true);
    expect(changesNotifications(statusEvent("c6-a1b2c3", "free", "cleaning"))).toBe(false);
    const at = { id: "1", at: NOW, level: "warning" } as const;
    expect(
      changesNotifications({
        ...at,
        type: "server.host_health",
        data: { kind: "disk", value: 91, threshold: 90, message: "" },
      }),
    ).toBe(true);
    expect(changesNotifications({ ...at, type: "notification.read", data: { notificationId: null, unread: 0 } })).toBe(
      true,
    );
    expect(changesNotifications({ ...at, type: "ticket.queued", data: { ticketId: "t-1" } })).toBe(false);
  });
});

describe("eventsUrl", () => {
  it("opens the socket on the page's host, over TLS when the page came over TLS", () => {
    expect(eventsUrl({ protocol: "http:", host: "boardyard.local" })).toBe("ws://boardyard.local/api/v1/events");
    expect(eventsUrl({ protocol: "https:", host: "farm.lan:8443" })).toBe("wss://farm.lan:8443/api/v1/events");
  });
});
