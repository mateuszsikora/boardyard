import { type Lease, LeaseRequestResultSchema, LeaseSchema, type Ticket, TicketSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { itemText } from "../../src/args.ts";
import { leasesTable, markSession, NOTHING_HELD, ticketsTable } from "../../src/commands/leases.ts";
import { by, DEFAULT_BOARDS, eventually, startFarm } from "../helpers.ts";

/** Two ESP32-C6 boards and one ESP32. */
const TWO_C6 = [
  ...DEFAULT_BOARDS.filter((board) => board.chip === "esp32c6"),
  { usbPath: "1-2.1.1", tty: "ttyUSB3", chip: "esp32c6", mac: "7c:df:a1:00:00:04", revision: "v0.2" },
  ...DEFAULT_BOARDS.filter((board) => board.chip === "esp32").slice(0, 1),
];

/** The lines of a table, split into their cells (two spaces or more apart). */
const cells = (text: string) =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => line.split(/ {2,}/));

describe("by leases", () => {
  it("prints nothing on stdout and says so on stderr when nothing is held, and empty lists with --json", async () => {
    const farm = await startFarm();
    // Another token's lease and an ended lease of the caller's are not the caller's active leases.
    await farm.lease("bob", { chip: "esp32c6" });
    const ended = await farm.lease("alice", { chip: "esp32" });
    await farm.api("DELETE", `/leases/${ended.id}`, "alice");

    const human = await by(farm, ["leases"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("");
    expect(human.stderr).toBe(`${NOTHING_HELD}\n`);
    // The tickets, then the leases, for this token only: a ticket granted in between then shows in both lists
    // instead of in neither. The version check comes first.
    expect(human.requests.slice(1).map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /api/v1/tickets?owner=me",
      "GET /api/v1/leases?owner=me&active=true&limit=1000",
    ]);

    const json = await by(farm, ["leases", "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ session: null, leases: [], tickets: [] });
  });

  it("lists one lease with its boards, mode, state, idle deadline, latest end and label", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" }, { label: "uart-tout" });
    const result = await by(farm, ["leases"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const [header, row, ...rest] = cells(result.stdout);
    expect(header).toEqual(["LEASE", "BOARDS", "MODE", "STATE", "IDLE-END", "LATEST-END", "THIS-SESSION", "LABEL"]);
    expect(rest).toEqual([]);
    // Listing is not activity, so the deadlines are those of the grant; the lease is claimed by its request.
    expect(row).toEqual([
      lease.id,
      lease.items[0]?.board.id,
      "normal",
      "active",
      lease.idleExpiresAt,
      lease.hardExpiresAt,
      "no",
      "uart-tout",
    ]);
    expect(farm.leaseNow(lease.id)?.idleExpiresAt).toBe(lease.idleExpiresAt);
  });

  it("names every board of a multi-board lease, and a long lease's until as its latest end", async () => {
    const farm = await startFarm(TWO_C6);
    const pair = LeaseRequestResultSchema.parse(
      (await farm.api("POST", "/leases", "alice", { items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] })).body,
    );
    if (pair.kind !== "lease") throw new Error("expected a lease");
    const until = new Date(farm.clock.now().getTime() + 4 * 3_600_000).toISOString();
    const long = await farm.lease("alice", { chip: "esp32" }, { mode: "long", until });

    const result = await by(farm, ["leases"]);
    expect(result.code).toBe(0);
    // Two leases made within one tick of the fake clock may come in either order.
    const rows = new Map(cells(result.stdout).map((row) => [row[0], row]));
    expect(rows.size).toBe(3);
    expect(pair.lease.items).toHaveLength(2);
    expect(rows.get(pair.lease.id)?.slice(1, 3)).toEqual([
      pair.lease.items.map((item) => item.board.id).join(","),
      "normal",
    ]);
    // A long lease has no idle deadline once claimed; it ends at its until; no label shows as "-".
    expect(rows.get(long.id)).toEqual([long.id, long.items[0]?.board.id, "long", "active", "-", until, "no", "-"]);
  });

  it("lists a ticket waiting in the queue with its position and selectors, and both lists with --json", async () => {
    const farm = await startFarm(TWO_C6);
    await farm.lease("bob", { chip: "esp32" });
    const held = await farm.lease("alice", { chip: "esp32c6" });
    const answer = LeaseRequestResultSchema.parse(
      (
        await farm.api("POST", "/leases", "alice", {
          items: [{ chip: "esp32c6" }, { chip: "esp32", allowEfuseWritable: true }],
          label: "pair test",
        })
      ).body,
    );
    if (answer.kind !== "ticket") throw new Error("expected a ticket");
    // Bob's ticket stands in the same queue but is not the caller's.
    await farm.api("POST", "/leases", "bob", { selector: { chip: "esp32" } });

    const human = await by(farm, ["leases"]);
    expect(human.code).toBe(0);
    const [leaseTable, ticketTable] = human.stdout.split("\n\n");
    expect(cells(leaseTable ?? "").map((row) => row[0])).toEqual(["LEASE", held.id]);
    expect(cells(ticketTable ?? "")).toEqual([
      ["TICKET", "POSITION", "STATE", "MODE", "ITEMS", "LABEL"],
      [answer.ticket.id, "1", "waiting", "normal", "chip=esp32c6;chip=esp32,allow-efuse-writable", "pair test"],
    ]);

    const json = await by(farm, ["leases", "--json"]);
    const body = JSON.parse(json.stdout) as { leases: unknown[]; tickets: unknown[] };
    expect(Object.keys(body)).toEqual(["session", "leases", "tickets"]);
    expect(
      LeaseSchema.array()
        .parse(body.leases)
        .map((lease) => lease.id),
    ).toEqual([held.id]);
    const [ticket] = TicketSchema.array().parse(body.tickets);
    expect(body.tickets).toHaveLength(1);
    expect(ticket).toMatchObject({ id: answer.ticket.id, position: 1, label: "pair test" });
  });

  it("marks a lease granted from the queue that no call claimed yet", async () => {
    const farm = await startFarm();
    const held = await farm.lease("bob", { chip: "esp32c6" });
    const answer = LeaseRequestResultSchema.parse(
      (await farm.api("POST", "/leases", "alice", { selector: { chip: "esp32c6" } })).body,
    );
    if (answer.kind !== "ticket") throw new Error("expected a ticket");
    await farm.api("DELETE", `/leases/${held.id}`, "bob");
    // Listing is not activity: it neither claims the lease nor keeps the ticket alive.
    await eventually(async () => (await farm.leasesOf("alice")).some((lease) => lease.ended === null), 5000);

    const result = await by(farm, ["leases", "--json"]);
    const [lease] = LeaseSchema.array().parse(JSON.parse(result.stdout).leases);
    expect(lease?.claimedAt).toBeNull();
    expect(cells(leasesTable(markSession([lease as Lease], null)))[1]?.[3]).toBe("active (unclaimed)");
    expect(JSON.parse(result.stdout).tickets).toEqual([]);
  });

  it("marks the leases this agent session requested, and none when by names no session", async () => {
    const farm = await startFarm();
    // The same token from two agent sessions: by sends BOARDYARD_SESSION, else the harness's session ID.
    const mine = await by(farm, ["acquire", "--chip", "esp32c6", "--label", "mine"], {
      env: { BOARDYARD_SESSION: "session-a" },
    });
    const theirs = await by(farm, ["acquire", "--chip", "esp32", "--label", "theirs"], {
      env: { CLAUDE_CODE_SESSION_ID: "session-b" },
    });
    const unnamed = await farm.lease("alice", { chip: "esp32" });
    const [mineId, theirsId] = [mine.stdout.trim(), theirs.stdout.trim()];

    const human = await by(farm, ["leases"], { env: { BOARDYARD_SESSION: "session-a" } });
    const rows = new Map(cells(human.stdout).map((row) => [row[0], row]));
    expect([mineId, theirsId, unnamed.id].map((id) => rows.get(id)?.[6])).toEqual(["yes", "no", "no"]);
    expect(rows.get(mineId)?.[7]).toBe("mine");

    const json = await by(farm, ["leases", "--json"], { env: { CLAUDE_CODE_SESSION_ID: "session-b" } });
    const body = JSON.parse(json.stdout) as {
      session: string;
      leases: { id: string; session: string | null; thisSession: boolean }[];
    };
    expect(body.session).toBe("session-b");
    expect(Object.fromEntries(body.leases.map((lease) => [lease.id, [lease.session, lease.thisSession]]))).toEqual({
      [mineId]: ["session-a", false],
      [theirsId]: ["session-b", true],
      [unnamed.id]: [null, false],
    });

    // Without a session of its own, by marks none of them, not even the leases that name no session.
    const none = JSON.parse((await by(farm, ["leases", "--json"])).stdout) as typeof body;
    expect(none.session).toBeNull();
    expect(none.leases.map((lease) => lease.thisSession)).toEqual([false, false, false]);
  });

  it("shows a label stored with control characters as ? and takes no arguments", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" }, { label: "x" });
    const forged = { ...lease, label: "x\nl-ffffff \u001b[31m\u202e" } as Lease;
    expect(cells(leasesTable(markSession([forged], null)))).toHaveLength(2);
    expect(leasesTable(markSession([forged], null))).toContain("x?l-ffffff ?[31m?");
    const ticket = { id: "t", position: null, state: "waiting", mode: "normal", items: [{}], label: "a\rb" } as Ticket;
    expect(cells(ticketsTable([ticket]))[1]).toEqual(["t", "-", "waiting", "normal", "any", "a?b"]);

    const extra = await by(farm, ["leases", "mine"]);
    expect(extra.code).toBe(2);
    expect(extra.stderr).toContain("by leases takes no arguments, not mine.");
  });
});

describe("itemText", () => {
  it("writes a selector as --item takes it", () => {
    expect(itemText({ boardId: "c6-a1b2c3" })).toBe("board=c6-a1b2c3");
    expect(itemText({ family: "esp32", chip: "esp32c6", tags: ["psram", "ext-ant"], interface: "uart" })).toBe(
      "family=esp32,chip=esp32c6,tag=psram,tag=ext-ant,interface=uart",
    );
    expect(itemText({ chip: "esp32", allowEfuseWritable: true })).toBe("chip=esp32,allow-efuse-writable");
    expect(itemText({ chip: "esp32", allowEfuseWritable: false, speed: 2 })).toBe("chip=esp32,speed=2");
    expect(itemText({})).toBe("any");
  });
});
