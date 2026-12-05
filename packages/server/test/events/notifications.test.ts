import { type HostStatus, type Notification, NotificationListSchema, NotificationSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { EVENT_RETENTION_MS } from "../../src/db/repository.ts";
import { board } from "../../src/db/schema.ts";
import { HostHealth } from "../../src/events/host-health.ts";
import { NOTIFICATION_REPEAT_WINDOW_MS, notificationText, POWER_CYCLE_FAILED } from "../../src/events/notifications.ts";
import { apiSetup } from "../api/helpers.ts";
import { AGENT, flush } from "../leases/helpers.ts";

const DAY = 24 * 60 * 60 * 1000;
const C6 = { selector: { chip: "esp32c6" } };

async function notificationSetup() {
  const t = await apiSetup();
  const list = async (limit?: number) => {
    const res = await t.call("GET", `/notifications${limit === undefined ? "" : `?limit=${limit}`}`, { as: "owner" });
    expect(res.status).toBe(200);
    return NotificationListSchema.parse(res.body);
  };
  const read = async (id: string) => t.call("POST", `/notifications/${id}/read`, { as: "owner" });
  return { ...t, list, read };
}

describe("notifications", () => {
  it("stores one unread notification when a board becomes tainted", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-a1b2c3" });
    t.engine.setBoardStatus("c6-a1b2c3", "tainted");

    const { notifications, unread, total } = await t.list();
    expect(unread).toBe(1);
    expect(total).toBe(1);
    expect(notifications).toEqual([
      expect.objectContaining({
        type: "board.status",
        level: "error",
        text: "c6-a1b2c3: tainted, eFuse changed after a lease",
        count: 1,
        read: false,
        boardId: "c6-a1b2c3",
        leaseId: null,
      }),
    ]);
  });

  it("gives an unreachable board the instruction for its interface", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-0000aa", recoverable: false, interfaces: ["usb-serial-jtag"] });
    t.addBoard({ id: "c3-0000bb", recoverable: true });
    t.engine.setBoardStatus("c6-0000aa", "unreachable", "download_mode");
    t.engine.setBoardStatus("c3-0000bb", "unreachable", "download_mode");

    const { notifications } = await t.list();
    const text = (boardId: string) => notifications.find((n) => n.boardId === boardId)?.text;
    expect(text("c6-0000aa")).toContain("hold BOOT and press reset");
    expect(text("c3-0000bb")).toContain("release EN and GPIO0");
    expect(notifications.every((n) => n.level === "warning")).toBe(true);
  });

  it("does not notify of a board that is merely cleaned or freed", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001" });
    t.engine.setBoardStatus("c6-000001", "cleaning");
    t.engine.setBoardStatus("c6-000001", "free");
    expect((await t.list()).total).toBe(0);
  });

  it("counts a repeat within an hour on one item, and starts a new one after the hour or once it was read", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001" });
    const fail = () => {
      t.engine.setBoardStatus("c6-000001", "error", "no_heartbeat");
      t.engine.setBoardStatus("c6-000001", "cleaning");
    };
    fail();
    t.clock.advance(20 * 60_000);
    fail();
    t.clock.advance(50 * 60_000);
    fail();

    let { notifications, unread } = await t.list();
    expect(unread).toBe(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      count: 3,
      at: "2026-11-27T10:00:00.000Z",
      lastAt: "2026-11-27T11:10:00.000Z",
    });
    // Every repeat is still an event of its own.
    const events = await t.call("GET", "/events", { as: "owner" });
    const errors = (events.body as { events: { type: string; data: { status?: string } }[] }).events.filter(
      (event) => event.type === "board.status" && event.data.status === "error",
    );
    expect(errors).toHaveLength(3);

    t.clock.advance(NOTIFICATION_REPEAT_WINDOW_MS + 1);
    fail();
    ({ notifications, unread } = await t.list());
    expect(notifications.map((n) => n.count)).toEqual([1, 3]);
    expect(unread).toBe(2);

    await t.read(notifications[0]?.id ?? "");
    fail();
    ({ notifications, unread } = await t.list());
    expect(notifications.map((n) => [n.count, n.read])).toEqual([
      [1, false],
      [1, true],
      [3, false],
    ]);
    expect(unread).toBe(2);
  });

  it("keeps different events of one board, and the same event of different boards, apart", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    t.engine.setBoardStatus("c6-000001", "error");
    t.engine.setBoardStatus("c6-000001", "tainted");
    t.engine.setBoardStatus("c6-000002", "tainted");
    const { notifications } = await t.list();
    expect(notifications.map((n) => [n.boardId, n.count])).toEqual([
      ["c6-000002", 1],
      ["c6-000001", 1],
      ["c6-000001", 1],
    ]);
  });

  it("keeps two causes of one status apart, so a repeat never hides another cause", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001", recoverable: true });
    // The same board unreachable with another instruction (its interface changed in between) is another item.
    t.engine.setBoardStatus("c6-000001", "unreachable", "download_mode");
    t.engine.setBoardStatus("c6-000001", "cleaning");
    t.repo.db.update(board).set({ recoverable: false }).run();
    t.engine.setBoardStatus("c6-000001", "unreachable", "download_mode");
    const { notifications } = await t.list();
    expect(notifications.map((n) => n.count)).toEqual([1, 1]);
    expect(notifications[0]?.text).toContain("hold BOOT");
    expect(notifications[1]?.text).toContain("release EN and GPIO0");
  });

  it("stores one item for one incident: a worn flash, and a failed power cycle", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001" });
    t.engine.setBoardStatus("c6-000001", "error", "flash_worn");
    expect((await t.list()).total).toBe(0);

    t.addBoard({ id: "c6-000002" });
    const leased = t.engine.requestLease(AGENT, { selector: { boardId: "c6-000002" } });
    if (leased.kind !== "lease") throw new Error("expected a lease");
    t.engine.setBoardStatus("c6-000002", "error", POWER_CYCLE_FAILED);
    t.engine.endLease(leased.lease.id, "board_error", { boardId: "c6-000002", detail: POWER_CYCLE_FAILED });
    await flush();
    expect((await t.list()).notifications.map((n) => n.text)).toEqual([
      `c6-000002: did not come back after a power cycle; lease ${leased.lease.id} ended`,
    ]);
  });

  it("tells other tabs that notifications were read, once per change", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    t.engine.setBoardStatus("c6-000001", "tainted");
    t.engine.setBoardStatus("c6-000002", "tainted");
    const first = (await t.list()).notifications[0] as Notification;
    await t.read(first.id);
    await t.read(first.id);
    await t.call("POST", "/notifications/read-all", { as: "owner" });
    await t.call("POST", "/notifications/read-all", { as: "owner" });
    expect(t.events.filter((event) => event.type === "notification.read").map((event) => event.data)).toEqual([
      { notificationId: first.id, unread: 1 },
      { notificationId: null, unread: 0 },
    ]);
  });

  it("marks one read, which lowers the counter and names the board to open", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    t.engine.setBoardStatus("c6-000001", "tainted");
    t.engine.setBoardStatus("c6-000002", "tainted");
    const before = await t.list();
    expect(before.unread).toBe(2);
    const target = before.notifications.find((n) => n.boardId === "c6-000001") as Notification;

    const res = await t.read(target.id);
    expect(res.status).toBe(200);
    const read = NotificationSchema.parse(res.body);
    expect(read).toMatchObject({ id: target.id, read: true, boardId: "c6-000001" });
    expect((await t.list()).unread).toBe(1);
    // Marking it again changes nothing.
    expect((await t.read(target.id)).status).toBe(200);
    expect((await t.list()).unread).toBe(1);
  });

  it("answers not_found for an ID that is no notification", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001" });
    t.engine.setBoardStatus("c6-000001", "cleaning");
    const event = (await t.call("GET", "/events", { as: "owner" })).body as { events: { id: string }[] };
    for (const id of [event.events[0]?.id ?? "1", "999999", "abc", "0"]) {
      const res = await t.read(id);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: "not_found" } });
    }
  });

  it("marks every notification read", async () => {
    const t = await notificationSetup();
    for (const id of ["c6-000001", "c6-000002", "c6-000003"]) {
      t.addBoard({ id });
      t.engine.setBoardStatus(id, "tainted");
    }
    const res = await t.call("POST", "/notifications/read-all", { as: "owner" });
    expect(res).toEqual({ status: 200, body: { marked: 3, unread: 0 } });
    const { notifications, unread } = await t.list();
    expect(unread).toBe(0);
    expect(notifications.every((n) => n.read)).toBe(true);
  });

  it("lists the newest first, by the last repeat, up to the limit, with the total", async () => {
    const t = await notificationSetup();
    for (const id of ["c6-000001", "c6-000002", "c6-000003"]) {
      t.addBoard({ id });
      t.engine.setBoardStatus(id, "error");
      t.engine.setBoardStatus(id, "cleaning");
      t.clock.advance(60_000);
    }
    // A repeat moves c6-000001 to the top.
    t.engine.setBoardStatus("c6-000001", "error");
    const { notifications, total } = await t.list(2);
    expect(total).toBe(3);
    expect(notifications.map((n) => n.boardId)).toEqual(["c6-000001", "c6-000003"]);
    const defaults = await t.call("GET", "/notifications?limit=0", { as: "owner" });
    expect(defaults.status).toBe(400);
  });

  it("notifies of a lease its board ended, such as a board pulled mid-lease, but not of a release", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const first = t.engine.requestLease(AGENT, C6);
    const second = t.engine.requestLease(AGENT, C6);
    if (first.kind !== "lease" || second.kind !== "lease") throw new Error("expected leases");
    t.engine.releaseLease(AGENT, first.lease.id);
    await flush();
    const pulled = second.lease.items[0]?.boardId as string;
    t.engine.endLease(second.lease.id, "board_removed", { boardId: pulled });
    await flush();

    const { notifications, unread } = await t.list();
    expect(unread).toBe(1);
    expect(notifications).toEqual([
      expect.objectContaining({
        type: "lease.ended",
        level: "warning",
        text: `${pulled}: unplugged during lease ${second.lease.id}, which ended`,
        boardId: pulled,
        leaseId: second.lease.id,
      }),
    ]);
  });

  it("names a failed power cycle and a long lease's end in the text", () => {
    const ended = (end: object, boardId: string | null = "c6-000001") =>
      notificationText({ type: "lease.ended", boardId, leaseId: "l1", data: { leaseId: "l1", end } });
    expect(ended({ reason: "board_error", detail: "power_cycle_failed", boardId: "c6-000001" })).toBe(
      "c6-000001: did not come back after a power cycle; lease l1 ended",
    );
    expect(ended({ reason: "board_replaced", detail: null, boardId: "c6-000001" })).toBe(
      "c6-000001: another board appeared in its slot during lease l1, which ended",
    );
    expect(ended({ reason: "expired_until", detail: null, boardId: null }, null)).toBe(
      "Long lease l1 ended: its end time passed",
    );
  });

  it("keeps an unread notification past the event retention, and a read one only 30 days after it was read", async () => {
    const t = await notificationSetup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    t.engine.setBoardStatus("c6-000001", "tainted");
    t.engine.setBoardStatus("c6-000002", "tainted");
    const c62 = (await t.list()).notifications.find((n) => n.boardId === "c6-000002") as Notification;
    // Wall time only: advancing 30 days would run the engine's 10-minute timers thousands of times.
    const later = (ms: number) => t.clock.setWall(new Date(t.clock.now().getTime() + ms));
    const boards = async () => (await t.list()).notifications.map((n) => n.boardId).sort();
    later(5 * DAY);
    await t.read(c62.id);
    // Both events are past the retention, but the read one was read only 25 days ago.
    later(EVENT_RETENTION_MS - 5 * DAY + 1);
    t.repo.pruneEvents(t.clock.now());
    expect(await boards()).toEqual(["c6-000001", "c6-000002"]);
    later(5 * DAY);
    t.repo.pruneEvents(t.clock.now());
    expect(await boards()).toEqual(["c6-000001"]);
  });

  it("is for the owner only", async () => {
    const t = await notificationSetup();
    for (const [method, path] of [
      ["GET", "/notifications"],
      ["POST", "/notifications/1/read"],
      ["POST", "/notifications/read-all"],
      ["GET", "/settings/host"],
    ] as const) {
      expect((await t.call(method, path)).status).toBe(403);
    }
  });
});

describe("host health", () => {
  async function hostSetup(readings: { disk: number; temperature: number | null }) {
    const t = await notificationSetup();
    const host = new HostHealth({
      scheduler: t.engine.scheduler,
      clock: t.clock,
      dataDir: t.dataDir,
      diskUsage: async () => ({ usedPercent: readings.disk, freeBytes: 1, totalBytes: 100 }),
      temperature: async () => readings.temperature,
    });
    return { ...t, host, readings };
  }

  it("notifies once when the disk passes its threshold, and again only after it fell 5 points below", async () => {
    const t = await hostSetup({ disk: 91, temperature: 50 });
    await t.host.check();
    await t.host.check();
    let { notifications } = await t.list();
    expect(notifications).toEqual([
      expect.objectContaining({
        type: "server.host_health",
        level: "warning",
        count: 1,
        boardId: null,
        text: "The data partition is 91% full (threshold 90%); free space for the database and the session logs.",
      }),
    ]);
    t.readings.disk = 88;
    await t.host.check();
    t.readings.disk = 92;
    await t.host.check();
    expect((await t.list()).notifications).toHaveLength(1);
    t.readings.disk = 84;
    await t.host.check();
    t.readings.disk = 93;
    await t.host.check();
    // The same host event within the hour: one item with a count.
    ({ notifications } = await t.list());
    expect(notifications.map((n) => n.count)).toEqual([2]);
  });

  it("notifies again at a threshold the owner raised after a notification", async () => {
    const t = await hostSetup({ disk: 92, temperature: null });
    await t.host.check();
    await t.call("PATCH", "/settings/host", { as: "owner", body: { diskUsagePercent: 95 } });
    await t.host.check();
    t.readings.disk = 96;
    await t.host.check();
    const { notifications } = await t.list();
    // Two thresholds are two notifications (notifications.ts keys host health by its threshold).
    expect(notifications.map((n) => n.text)).toEqual([
      "The data partition is 96% full (threshold 95%); free space for the database and the session logs.",
      "The data partition is 92% full (threshold 90%); free space for the database and the session logs.",
    ]);
  });

  it("notifies of the temperature by the threshold the owner set", async () => {
    const t = await hostSetup({ disk: 10, temperature: 76.5 });
    await t.host.check();
    expect((await t.list()).total).toBe(0);
    const res = await t.call("PATCH", "/settings/host", { as: "owner", body: { temperatureCelsius: 75 } });
    expect(res.status).toBe(200);
    await t.host.check();
    expect((await t.list()).notifications.map((n) => n.text)).toEqual([
      "The Raspberry Pi is at 76.5 °C (threshold 75 °C); check its cooling.",
    ]);
  });

  it("reads and changes the host settings, refusing a threshold out of bounds", async () => {
    const t = await notificationSetup();
    const read = await t.call("GET", "/settings/host", { as: "owner" });
    expect(read).toEqual({
      status: 200,
      body: {
        diskUsagePercent: 90,
        temperatureCelsius: 80,
        versionCheck: true,
        disk: null,
        temperature: null,
        latestVersion: null,
        versionCheckedAt: null,
      },
    });
    const changed = await t.call("PATCH", "/settings/host", {
      as: "owner",
      body: { diskUsagePercent: 80, versionCheck: false },
    });
    expect(changed.status).toBe(200);
    expect(changed.body as HostStatus).toMatchObject({
      diskUsagePercent: 80,
      temperatureCelsius: 80,
      versionCheck: false,
    });
    for (const body of [{ diskUsagePercent: 100 }, { temperatureCelsius: 39 }, { versionCheck: "no" }, { other: 1 }]) {
      expect((await t.call("PATCH", "/settings/host", { as: "owner", body })).status).toBe(400);
    }
  });
});
