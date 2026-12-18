// Board settings (plan U26): the LED pin check, the owner's routes, tags and eFuse protection in matching, pool
// exclusion, and settings that follow the fingerprint.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BoardListSchema,
  BoardSettingsSchema,
  ErrorBodySchema,
  LeaseRequestResultSchema,
  LeaseSchema,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ledRefusal } from "../../src/boards/settings.ts";
import { board, boardHealth } from "../../src/db/schema.ts";
import { apiSetup } from "../api/helpers.ts";
import { expectValidEvents, flush, types } from "../leases/helpers.ts";

const errorOf = (body: unknown) => ErrorBodySchema.parse(body).error;

describe("ledRefusal", () => {
  it.each([
    ["esp32", "gpio:7", "unknown", "GPIO7 is a flash pin on esp32: driving it would hang the idle firmware."],
    ["esp32", "gpio:11", "no", "GPIO11 is a flash pin on esp32: driving it would hang the idle firmware."],
    ["esp32", "gpio:1", "no", "GPIO1 is UART0 TX on esp32: driving it cuts the farm's console link to the board."],
    ["esp32", "gpio:3", "no", "GPIO3 is UART0 RX on esp32: driving it cuts the farm's console link to the board."],
    ["esp32", "gpio:35", "no", "GPIO35 is not an output pin on esp32."],
    ["esp32", "gpio:20", "no", "GPIO20 is not an output pin on esp32."],
    [
      "esp32",
      "gpio:16",
      "no",
      "GPIO16 is a flash or PSRAM pin of some modules (ESP32-PICO-D4, WROVER) on esp32: driving it would hang the idle firmware.",
    ],
    [
      "esp32s3",
      "gpio:35",
      "unknown",
      "GPIO35 is an octal PSRAM pin on esp32s3 (unless a self-test shows the board has no PSRAM): driving it would hang the idle firmware.",
    ],
    ["esp32s3", "gpio:19", "no", expect.stringContaining("GPIO19 is a USB pin on esp32s3")],
    ["esp32s3", "ws2812:30", "no", expect.stringContaining("GPIO30 is a flash pin on esp32s3")],
    ["esp32s3", "gpio:33", "yes", expect.stringContaining("GPIO33 is an octal PSRAM pin on esp32s3")],
    ["esp32s3", "gpio:43", "no", expect.stringContaining("GPIO43 is UART0 on esp32s3")],
    ["esp32c3", "gpio:12", "no", expect.stringContaining("GPIO12 is a flash pin on esp32c3")],
    ["esp32c3", "gpio:18", "no", expect.stringContaining("GPIO18 is a USB pin on esp32c3")],
    ["esp32c3", "gpio:21", "no", expect.stringContaining("GPIO21 is UART0 on esp32c3")],
    ["esp32c3", "gpio:22", "no", "GPIO22 is not an output pin on esp32c3."],
    ["esp32c6", "gpio:13", "no", expect.stringContaining("GPIO13 is a USB pin on esp32c6")],
    ["esp32c6", "gpio:17", "no", expect.stringContaining("GPIO17 is UART0 on esp32c6")],
    ["esp32c6", "ws2812:24", "no", expect.stringContaining("GPIO24 is a flash pin on esp32c6")],
  ] as const)("refuses %s %s (PSRAM %s)", (chip, led, psram, message) => {
    expect(ledRefusal("esp", chip, led, psram)).toEqual(message);
  });

  it.each([
    ["esp32", "gpio:2", "unknown"],
    ["esp32", "gpio:21", "unknown"],
    ["esp32s3", "ws2812:48", "yes"],
    ["esp32s3", "gpio:33", "no"],
    ["esp32c3", "gpio:8", "unknown"],
    ["esp32c6", "ws2812:8", "unknown"],
    ["esp32c6", "auto", "unknown"],
    ["esp32c6", "none", "unknown"],
  ] as const)("accepts %s %s (PSRAM %s)", (chip, led, psram) => {
    expect(ledRefusal("esp", chip, led, psram)).toBeNull();
  });

  it("accepts only auto and none on a board without idle firmware", () => {
    expect(ledRefusal("generic-serial", null, "auto", "unknown")).toBeNull();
    expect(ledRefusal("generic-serial", null, "none", "unknown")).toBeNull();
    expect(ledRefusal("generic-serial", null, "gpio:2", "unknown")).toMatch(/^Only an ESP board with a known chip/);
  });
});

describe("the board settings routes", () => {
  it("reads a board's settings with their defaults and the pins led=auto drives", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    const res = await t.call("GET", "/boards/c6-aaaaaa/settings", { as: "owner" });
    expect(res.status).toBe(200);
    expect(BoardSettingsSchema.parse(res.body)).toMatchObject({
      boardId: "c6-aaaaaa",
      scope: "fingerprint",
      tags: [],
      note: null,
      efuseProtection: true,
      keepPowered: false,
      cleanup: "full",
      excluded: false,
      led: "auto",
      autoLedPins: [8],
    });
    expect(errorOf((await t.call("GET", "/boards/c6-bbbbbb/settings", { as: "owner" })).body).code).toBe("not_found");
  });

  it("refuses an agent token: it cannot read or change board settings", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    expect(errorOf((await t.call("GET", "/boards/c6-aaaaaa/settings")).body).code).toBe("forbidden");
    const res = await t.call("PATCH", "/boards/c6-aaaaaa/settings", { body: { tags: ["mine"] } });
    expect(res.status).toBe(403);
    expect(errorOf(res.body).code).toBe("forbidden");
    expect(
      BoardSettingsSchema.parse((await t.call("GET", "/boards/c6-aaaaaa/settings", { as: "owner" })).body).tags,
    ).toEqual([]);
  });

  it("shows tags set on a board in GET /boards, and selectors match them", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    t.addBoard({ id: "c6-bbbbbb" });
    const wanted = { selector: { tags: ["bme280@i2c"] } };
    expect(errorOf((await t.call("POST", "/leases", { body: wanted })).body).code).toBe("no_matching_board");

    const res = await t.call("PATCH", "/boards/c6-bbbbbb/settings", {
      as: "owner",
      body: { tags: ["bme280@i2c", "psram"], note: "  sensor on the I2C header " },
    });
    expect(res.status).toBe(200);
    expect(BoardSettingsSchema.parse(res.body)).toMatchObject({
      tags: ["bme280@i2c", "psram"],
      note: "sensor on the I2C header",
    });
    const boards = BoardListSchema.parse((await t.call("GET", "/boards")).body).boards;
    expect(boards.find((each) => each.id === "c6-bbbbbb")).toMatchObject({
      tags: ["bme280@i2c", "psram"],
      note: "sensor on the I2C header",
    });

    const granted = LeaseRequestResultSchema.parse((await t.call("POST", "/leases", { body: wanted })).body);
    expect(granted.kind === "lease" && granted.lease.items.map((item) => item.board.id)).toEqual(["c6-bbbbbb"]);
    expect(types(t.events)).toContain("board.settings");
    expectValidEvents(t.events);
  });

  it("refuses a tag listed twice and an unknown field", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    for (const body of [{ tags: ["a", "a"] }, { colour: "red" }, { led: "gpio:x" }]) {
      const res = await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(errorOf(res.body).code).toBe("invalid_request");
    }
  });

  it("removes the note with null or an empty string", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { note: "on my desk" } });
    const res = await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { note: "" } });
    expect(BoardSettingsSchema.parse(res.body).note).toBeNull();
  });

  it("makes a board efuse_writable with eFuse protection off, which only an explicit selector matches (R15)", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { efuseProtection: false } });
    const [listed] = BoardListSchema.parse((await t.call("GET", "/boards")).body).boards;
    expect(listed?.capabilities.efuse_writable).toBe(true);

    const plain = await t.call("POST", "/leases", { body: { selector: { boardId: "c6-aaaaaa" } } });
    expect(errorOf(plain.body).code).toBe("no_matching_board");
    const allowed = await t.call("POST", "/leases", {
      body: { selector: { boardId: "c6-aaaaaa", allowEfuseWritable: true } },
    });
    expect(allowed.status).toBe(201);
  });

  it("refuses led=gpio:7 on an esp32 board as a flash pin, and keeps the setting", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "esp32-aaaaaa", chip: "esp32" });
    const res = await t.call("PATCH", "/boards/esp32-aaaaaa/settings", { as: "owner", body: { led: "gpio:7" } });
    expect(res.status).toBe(400);
    expect(errorOf(res.body)).toMatchObject({
      code: "invalid_request",
      message: "led=gpio:7 is refused: GPIO7 is a flash pin on esp32: driving it would hang the idle firmware.",
      details: { field: "led" },
    });
    const ok = await t.call("PATCH", "/boards/esp32-aaaaaa/settings", { as: "owner", body: { led: "gpio:2" } });
    expect(BoardSettingsSchema.parse(ok.body).led).toBe("gpio:2");
  });

  it("allows an S3's octal PSRAM pin once a self-test found no PSRAM, unless the board is tagged psram", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "s3-aaaaaa", chip: "esp32s3" });
    const patch = (body: object) => t.call("PATCH", "/boards/s3-aaaaaa/settings", { as: "owner", body });
    expect((await patch({ led: "gpio:35" })).status).toBe(400);
    t.repo.db
      .insert(boardHealth)
      .values({ boardId: "s3-aaaaaa", scope: "fingerprint", since: t.clock.now(), lastSelfTestAt: t.clock.now() })
      .run();
    expect((await patch({ led: "gpio:35", tags: ["psram"] })).status).toBe(400);
    expect((await patch({ led: "gpio:35" })).status).toBe(200);
  });

  it("refuses a change of eFuse protection during an agent's lease, but not during the owner's hold (R15)", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    const lease = LeaseRequestResultSchema.parse(
      (await t.call("POST", "/leases", { body: { selector: { chip: "esp32c6" } } })).body,
    );
    const res = await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { efuseProtection: false } });
    expect(res.status).toBe(409);
    expect(errorOf(res.body)).toMatchObject({
      code: "board_unavailable",
      message: "The eFuse protection of board c6-aaaaaa cannot change during the lease of token alice.",
      details: { field: "efuseProtection" },
    });
    // Other settings still change, and repeating the value in force is no change.
    const other = await t.call("PATCH", "/boards/c6-aaaaaa/settings", {
      as: "owner",
      body: { efuseProtection: true, tags: ["psram"] },
    });
    expect(other.status).toBe(200);
    const [listed] = BoardListSchema.parse((await t.call("GET", "/boards")).body).boards;
    expect(listed?.capabilities.efuse_writable).toBe(false);

    if (lease.kind !== "lease") throw new Error("expected a lease");
    await t.call("DELETE", `/leases/${lease.lease.id}`);
    await flush();
    t.cleanup.finish("c6-aaaaaa");
    await flush();
    await t.call("POST", "/boards/c6-aaaaaa/hold", { as: "owner" });
    const held = await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { efuseProtection: false } });
    expect(held.status).toBe(200);
  });

  it("refuses a change of eFuse protection until the cleanup after an agent's lease has run (R15)", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    const patch = () =>
      t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { efuseProtection: false } });
    await t.call("POST", "/leases", { body: { selector: { chip: "esp32c6" } } });
    // Force release and hold: the board comes to the owner's hold with the agent's cleanup still due.
    const hold = LeaseSchema.parse(
      (await t.call("POST", "/boards/c6-aaaaaa/hold", { as: "owner", body: { forceRelease: true } })).body,
    );
    const held = await patch();
    expect(held.status).toBe(409);
    expect(errorOf(held.body)).toMatchObject({
      code: "board_unavailable",
      message: "The eFuse protection of board c6-aaaaaa cannot change until the cleanup after its last lease has run.",
      details: { field: "efuseProtection" },
    });
    expect(errorOf(held.body).hint).toMatch(/^The board came to your hold from a lease without a cleanup/);

    await t.call("DELETE", `/leases/${hold.id}`, { as: "owner" });
    await flush();
    t.cleanup.finish("c6-aaaaaa");
    await flush();
    expect((await patch()).status).toBe(200);
  });

  it("refuses a change of eFuse protection on a board unplugged with its cleanup due", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa", status: "offline" });
    t.repo.db.update(board).set({ needsCleanup: true }).where(eq(board.id, "c6-aaaaaa")).run();
    const res = await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { efuseProtection: false } });
    expect(res.status).toBe(409);
    expect(errorOf(res.body).hint).toBe(
      "Change it once the board has been cleaned; an unplugged board is cleaned when it comes back.",
    );
    // Other settings still change.
    expect((await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { note: "desk" } })).status).toBe(
      200,
    );
  });

  it.each([
    [
      "tainted",
      "Re-baseline the board first (boardyard admin board rebaseline c6-aaaaaa, or Re-baseline in the web UI), then change it.",
    ],
    ["error", "Retry the board first (boardyard admin board retry c6-aaaaaa, or Retry in the web UI), then change it."],
    [
      "unreachable",
      "Retry the board first (boardyard admin board retry c6-aaaaaa, or Retry in the web UI), then change it.",
    ],
  ] as const)(
    "tells the owner how to recover a board a cleanup left %s before its protection changes",
    async (status, hint) => {
      const t = await apiSetup();
      t.addBoard({ id: "c6-aaaaaa", status });
      t.repo.db.update(board).set({ needsCleanup: true }).where(eq(board.id, "c6-aaaaaa")).run();
      const res = await t.call("PATCH", "/boards/c6-aaaaaa/settings", {
        as: "owner",
        body: { efuseProtection: false },
      });
      expect(res.status).toBe(409);
      expect(errorOf(res.body)).toMatchObject({
        code: "board_unavailable",
        message: `The eFuse protection of board c6-aaaaaa cannot change while it is ${status} after a lease.`,
        hint,
        details: { status, field: "efuseProtection" },
      });
    },
  );

  it("sends board.settings with only what GET /boards shows", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    await t.call("PATCH", "/boards/c6-aaaaaa/settings", {
      as: "owner",
      body: { led: "none", cleanup: "reset", note: "desk", efuseProtection: false },
    });
    const sent = t.events.filter((event) => event.type === "board.settings");
    expect(sent.map((event) => event.data)).toEqual([
      { boardId: "c6-aaaaaa", tags: [], note: "desk", efuseWritable: true, cleanup: "reset" },
    ]);
    expectValidEvents(t.events);
  });

  it("sends the cleanup in board.settings when only the cleanup changes, and with any other change", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { cleanup: "reset" } });
    await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { tags: ["lab"] } });
    await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { cleanup: "full" } });
    const sent = t.events.filter((event) => event.type === "board.settings");
    expect(sent.map((event) => event.data)).toEqual([
      { boardId: "c6-aaaaaa", tags: [], note: null, efuseWritable: false, cleanup: "reset" },
      { boardId: "c6-aaaaaa", tags: ["lab"], note: null, efuseWritable: false, cleanup: "reset" },
      { boardId: "c6-aaaaaa", tags: ["lab"], note: null, efuseWritable: false, cleanup: "full" },
    ]);
    const boards = BoardListSchema.parse((await t.call("GET", "/boards")).body).boards;
    expect(boards.find((each) => each.id === "c6-aaaaaa")?.cleanup).toBe("full");
  });

  it("sends cleanup null in board.settings for a generic-serial board", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "serial-aaaaaa", family: "generic-serial", chip: null, status: "unidentified" });
    await t.call("PATCH", "/boards/serial-aaaaaa/settings", { as: "owner", body: { cleanup: "reset", note: "probe" } });
    const sent = t.events.filter((event) => event.type === "board.settings");
    expect(sent.map((event) => event.data)).toEqual([
      { boardId: "serial-aaaaaa", tags: [], note: "probe", efuseWritable: false, cleanup: null },
    ]);
    expectValidEvents(t.events);
  });

  it("excludes a free board from the pool and returns it, like disable and enable", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { excluded: true } });
    expect(t.boardRow("c6-aaaaaa").status).toBe("disabled");
    expect(errorOf((await t.call("POST", "/leases", { body: { selector: { chip: "esp32c6" } } })).body).code).toBe(
      "no_matching_board",
    );
    await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { excluded: false } });
    expect(t.boardRow("c6-aaaaaa").status).toBe("free");
  });

  it("changes the cleanup, don't power off and LED settings without touching the pool", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "c6-aaaaaa" });
    const res = await t.call("PATCH", "/boards/c6-aaaaaa/settings", {
      as: "owner",
      body: { cleanup: "reset", keepPowered: true, led: "none" },
    });
    expect(BoardSettingsSchema.parse(res.body)).toMatchObject({ cleanup: "reset", keepPowered: true, led: "none" });
    expect(t.boardRow("c6-aaaaaa").status).toBe("free");
    const before = t.events.length;
    await t.call("PATCH", "/boards/c6-aaaaaa/settings", { as: "owner", body: { cleanup: "reset" } });
    expect(t.events.length).toBe(before);
  });

  it("shows each board's cleanup in GET /boards and a lease's board, following PATCH", async () => {
    const t = await apiSetup();
    await mkdir(join(t.dataDir, "sim-images"));
    await writeFile(join(t.dataDir, "sim-images", "idle.bin"), "");
    t.addBoard({ id: "c6-aaaaaa" });
    t.addBoard({ id: "c6-bbbbbb" });
    t.addBoard({ id: "serial-cccccc", family: "generic-serial", chip: null });
    const sim = await t.call("POST", "/sim-boards", {
      as: "owner",
      body: { chip: "esp32c6", mac: "02:00:00:00:00:01", image: "idle.bin" },
    });
    const simId = (sim.body as { id: string }).id;
    const cleanups = async () =>
      Object.fromEntries(
        BoardListSchema.parse((await t.call("GET", "/boards")).body).boards.map((each) => [each.id, each.cleanup]),
      );
    expect(await cleanups()).toEqual({
      "c6-aaaaaa": "full",
      "c6-bbbbbb": "full",
      "serial-cccccc": null,
      [simId]: "full",
    });

    for (const id of ["c6-bbbbbb", simId]) {
      await t.call("PATCH", `/boards/${id}/settings`, { as: "owner", body: { cleanup: "reset" } });
    }
    expect(await cleanups()).toMatchObject({ "c6-aaaaaa": "full", "c6-bbbbbb": "reset", [simId]: "reset" });

    const leased = async (boardId: string) => {
      const answer = LeaseRequestResultSchema.parse(
        (await t.call("POST", "/leases", { body: { selector: { boardId } } })).body,
      );
      if (answer.kind !== "lease") throw new Error("expected a lease");
      return answer.lease.items[0]?.board.cleanup;
    };
    expect(await leased("c6-aaaaaa")).toBe("full");
    expect(await leased("c6-bbbbbb")).toBe("reset");
    expect(await leased(simId)).toBe("reset");

    // Changed during the lease, it is the setting the cleanup after this lease will apply.
    await t.call("PATCH", "/boards/c6-bbbbbb/settings", { as: "owner", body: { cleanup: "full" } });
    expect((await cleanups())["c6-bbbbbb"]).toBe("full");
    const { leases } = (await t.call("GET", "/leases?owner=me")).body as { leases: unknown };
    const items = LeaseSchema.array()
      .parse(leases)
      .flatMap((each) => each.items);
    expect(items.find((item) => item.board.id === "c6-bbbbbb")?.board.cleanup).toBe("full");
  });

  it("says the settings stay with the slot for a weak fingerprint", async () => {
    const t = await apiSetup();
    t.addBoard({ id: "serial-aaaaaa", family: "generic-serial", chip: null, status: "unidentified" });
    t.repo.db.update(board).set({ fingerprintKind: "slot" }).where(eq(board.id, "serial-aaaaaa")).run();
    const settings = BoardSettingsSchema.parse(
      (await t.call("GET", "/boards/serial-aaaaaa/settings", { as: "owner" })).body,
    );
    expect(settings).toMatchObject({ scope: "slot", autoLedPins: [] });
  });
});
