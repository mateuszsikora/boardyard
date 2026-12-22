import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BoardIdSchema,
  isBoardIdSelector,
  type MatchableBoard,
  matchesSelector,
  noMatchingBoardDetails,
  type Selector,
  SelectorInResponseSchema,
  SelectorSchema,
  selectorMismatches,
} from "../src/index.ts";

function board(overrides: Partial<MatchableBoard> & { efuseWritable?: boolean } = {}): MatchableBoard {
  const { efuseWritable = false, ...rest } = overrides;
  return {
    id: "c6-a1b2c3",
    family: "esp",
    chip: "esp32c6",
    tags: [],
    interfaces: [{ type: "usb-serial-jtag" }],
    capabilities: { efuse_writable: efuseWritable },
    ...rest,
  };
}

describe("matchesSelector", () => {
  it("matches a C6 carrying every requested tag and not an untagged C6", () => {
    const selector = SelectorSchema.parse({ chip: "esp32c6", tags: ["psram"] });
    expect(matchesSelector(selector, board({ tags: ["psram", "bme280@i2c"] }))).toBe(true);
    expect(matchesSelector(selector, board({ id: "c6-000001", tags: [] }))).toBe(false);
  });

  it("never matches an efuse_writable board without allowEfuseWritable, and does with it", () => {
    const writable = board({ efuseWritable: true });
    expect(matchesSelector({ chip: "esp32c6" }, writable)).toBe(false);
    expect(matchesSelector({}, writable)).toBe(false);
    expect(matchesSelector({ boardId: "c6-a1b2c3" }, writable)).toBe(false);
    expect(matchesSelector({ chip: "esp32c6", allowEfuseWritable: false }, writable)).toBe(false);
    expect(matchesSelector({ chip: "esp32c6", allowEfuseWritable: true }, writable)).toBe(true);
    expect(matchesSelector({ boardId: "c6-a1b2c3", allowEfuseWritable: true }, writable)).toBe(true);
  });

  it("allowEfuseWritable does not restrict a selector to efuse_writable boards", () => {
    expect(matchesSelector({ chip: "esp32c6", allowEfuseWritable: true }, board())).toBe(true);
  });

  it("matches a boardId selector to that board only, regardless of tags", () => {
    const selector = SelectorSchema.parse({ boardId: "c6-a1b2c3" });
    expect(matchesSelector(selector, board({ tags: ["psram", "bme280@i2c"] }))).toBe(true);
    expect(matchesSelector(selector, board({ tags: [] }))).toBe(true);
    expect(matchesSelector(selector, board({ id: "c6-ffffff", tags: ["psram"] }))).toBe(false);
  });

  it("matches family and interface", () => {
    const uartC3 = board({
      id: "c3-123456",
      chip: "esp32c3",
      interfaces: [{ type: "uart" }, { type: "usb-serial-jtag" }],
    });
    expect(matchesSelector({ family: "esp", interface: "uart" }, uartC3)).toBe(true);
    expect(matchesSelector({ family: "generic-serial" }, uartC3)).toBe(false);
    expect(matchesSelector({ interface: "uart" }, board())).toBe(false);
  });

  it("matches any non-writable board with an empty selector", () => {
    expect(matchesSelector({}, board())).toBe(true);
    expect(matchesSelector({}, board({ family: "generic-serial", chip: null, id: "serial-0f9e8d" }))).toBe(true);
  });
});

describe("selectorMismatches", () => {
  it("lists every reason a board does not match", () => {
    const mismatches = selectorMismatches(
      { family: "esp", chip: "esp32s3", tags: ["psram", "lcd"], interface: "uart" },
      board({ tags: ["psram"], efuseWritable: true }),
    );
    expect(mismatches).toEqual([
      { field: "chip", wanted: "esp32s3", actual: "esp32c6" },
      { field: "tags", missing: ["lcd"] },
      { field: "interface", wanted: "uart", actual: ["usb-serial-jtag"] },
      { field: "efuse_writable" },
    ]);
  });

  it("is empty for a match", () => {
    expect(selectorMismatches({ chip: "esp32c6" }, board())).toEqual([]);
  });
});

describe("SelectorSchema", () => {
  it("refuses a boardId mixed with attributes", () => {
    expect(SelectorSchema.safeParse({ boardId: "c6-a1b2c3", chip: "esp32c6" }).success).toBe(false);
  });

  it("refuses unknown fields, bad board IDs, and uppercase tags", () => {
    expect(SelectorSchema.safeParse({ chip: "esp32c6", color: "red" }).success).toBe(false);
    expect(SelectorSchema.safeParse({ boardId: "C6-A1B2C3" }).success).toBe(false);
    expect(SelectorSchema.safeParse({ tags: ["PSRAM"] }).success).toBe(false);
  });

  it("keeps the fields of a selector in a response it does not know, so the selector never widens", () => {
    expect(SelectorInResponseSchema.parse({ boardId: "c6-a1b2c3", future: 1 })).toEqual({
      boardId: "c6-a1b2c3",
      future: 1,
    });
    expect(SelectorInResponseSchema.parse({ chip: "esp32c6", minFlash: 8 })).toEqual({ chip: "esp32c6", minFlash: 8 });
    expect(SelectorInResponseSchema.parse({ slot: "1-1:1" })).toEqual({ slot: "1-1:1" });
  });

  it("reads repeated tags in a response, which requests refuse", () => {
    expect(SelectorInResponseSchema.parse({ tags: ["psram", "psram"] })).toEqual({ tags: ["psram", "psram"] });
  });

  it("keeps a boardId it cannot parse in a response, so the selector never widens", () => {
    expect(SelectorInResponseSchema.parse({ boardId: "c6-a1b2c3d4" })).toEqual({ boardId: "c6-a1b2c3d4" });
  });

  it("checks board IDs in responses with the closed format, which only a MIN_CLIENT_VERSION bump may change", () => {
    expect(BoardIdSchema.safeParse("c6-a1b2c3d4").success).toBe(false);
    expect(BoardIdSchema.safeParse("c6-a1b2c3").success).toBe(true);
  });

  it("names every attribute field when a boardId selector carries one, from the attribute form itself", () => {
    for (const key of ["family", "chip", "tags", "interface"]) {
      const value = key === "tags" ? ["psram"] : key === "interface" ? "uart" : "esp";
      const result = SelectorSchema.safeParse({ boardId: "c6-a1b2c3", [key]: value });
      expect(result.error?.issues[0]?.message, key).toBe(
        "boardId cannot be combined with family, chip, tags or interface.",
      );
    }
  });

  it("shows no boardId field in the attribute form's JSON Schema", () => {
    for (const schema of [SelectorSchema, SelectorInResponseSchema]) {
      expect(JSON.stringify(z.toJSONSchema(schema))).not.toContain('"not"');
    }
  });

  it("names the field and the problem when a selector is invalid", () => {
    // Each issue names its field: in its path, or, when zod reports the union as one issue, at the start of
    // the message.
    const issues = (input: unknown) =>
      SelectorSchema.safeParse(input).error?.issues.map((issue) => [issue.path.join("."), issue.message]);
    expect(issues({ boardId: "C6-A1B2C3" })).toEqual([
      ["", "boardId: Not a board ID: expected <short chip>-<6 lowercase hex digits>, e.g. c6-a1b2c3."],
    ]);
    expect(issues({ boardId: 5 })).toEqual([["", "boardId must be a board ID such as c6-a1b2c3, or left out."]]);
    expect(issues({ boardId: "c6-a1b2c3", chip: "esp32" })).toEqual([
      ["", "boardId cannot be combined with family, chip, tags or interface."],
    ]);
    expect(issues({ boardId: "c6-a1b2c3", tags: ["a"], allowEfuseWriteable: true })).toEqual([
      ["", "boardId cannot be combined with family, chip, tags or interface; also unknown: allowEfuseWriteable."],
    ]);
    expect(issues({ chip: "ESP32-C3" })).toEqual([["chip", "Not a chip: write ESP32-C3 as esp32c3."]]);
    // Lowercase with the dash is a chip's name by its characters, but no board has it.
    expect(issues({ chip: "esp32-c3" })).toEqual([["chip", "Not a chip: write esp32-c3 as esp32c3."]]);
    expect(SelectorInResponseSchema.safeParse({ chip: "esp32-c3" }).success).toBe(true);
    expect(issues({ chip: "ESP32-C3-MINI-1" })).toEqual([
      ["chip", "Not a chip: lowercase letters, digits and dashes, e.g. esp32c6."],
    ]);
    expect(issues({ tags: ["PSRAM"] })).toEqual([
      ["tags.0", "Not a tag: lowercase letters, digits and @._:/+-, e.g. psram or bme280@i2c."],
    ]);
    expect(issues({ interface: "jtag" })?.[0]?.[1]).toMatch(/^interface: Invalid option/);
    // When zod reports the union as one issue, the message lists every issue of the form aimed at.
    expect(issues({ boardId: "C6", chip: "esp32", color: "x" })).toEqual([
      [
        "",
        "boardId: Not a board ID: expected <short chip>-<6 lowercase hex digits>, e.g. c6-a1b2c3; boardId cannot be combined with family, chip, tags or interface; also unknown: color.",
      ],
    ]);
  });

  it("refuses a boardId key left undefined, and tests boardId by its value", () => {
    // JSON never carries undefined; a JS caller that validates locally leaves the key out instead.
    expect(SelectorSchema.safeParse({ boardId: undefined, chip: "esp32c6" }).error?.issues[0]?.message).toBe(
      "boardId must be a board ID such as c6-a1b2c3, or left out.",
    );
    expect(isBoardIdSelector({ boardId: undefined, chip: "esp32c6" } as unknown as Selector)).toBe(false);
    expect(isBoardIdSelector({ boardId: "c6-a1b2c3" })).toBe(true);
  });

  it("refuses repeated tags, and reports a missing tag once", () => {
    const result = SelectorSchema.safeParse({ tags: ["psram", "psram"] });
    expect(result.error?.issues[0]?.message).toBe("tags must not repeat.");
    expect(selectorMismatches({ tags: ["psram", "psram"] }, board())).toEqual([{ field: "tags", missing: ["psram"] }]);
  });

  it("accepts chips the farm has no board for, so the server can answer no_matching_board", () => {
    expect(SelectorSchema.safeParse({ chip: "esp32h2" }).success).toBe(true);
  });
});

describe("noMatchingBoardDetails", () => {
  it("keeps the named board among the near misses of a boardId selector", () => {
    const boards = [
      board({ id: "c6-000001" }),
      board({ id: "c6-000002" }),
      board({ id: "c6-000003" }),
      board({ id: "c6-ffffff", efuseWritable: true }),
    ];
    expect(noMatchingBoardDetails({ boardId: "c6-ffffff" }, boards).nearMisses).toEqual([
      { boardId: "c6-ffffff", mismatches: [{ field: "efuse_writable" }] },
    ]);
  });

  it("lists no unrelated efuse_writable boards for a mistyped boardId", () => {
    const boards = [board({ id: "c6-111111", efuseWritable: true }), board({ id: "c6-222222", efuseWritable: true })];
    expect(noMatchingBoardDetails({ boardId: "c6-000000" }, boards).nearMisses).toEqual([]);
  });

  it("matches an interface the board has even while it is not present", () => {
    const absent = { type: "usb-serial-jtag" as const, present: false };
    const native = board({ interfaces: [absent] });
    expect(matchesSelector({ interface: "usb-serial-jtag" }, native)).toBe(true);
    expect(noMatchingBoardDetails({ chip: "esp32s3" }, [native]).available.interfaces).toEqual(["usb-serial-jtag"]);
  });

  it("orders near misses by code units, not by locale", () => {
    const boards = [board({ id: "c6-b00000" }), board({ id: "c6-a00000" }), board({ id: "c6-000000" })];
    expect(noMatchingBoardDetails({ chip: "esp32s3" }, boards).nearMisses.map((m) => m.boardId)).toEqual([
      "c6-000000",
      "c6-a00000",
      "c6-b00000",
    ]);
  });

  it("leaves efuse_writable boards out of available unless the selector allows them", () => {
    const boards = [board({ id: "c6-a1b2c3", efuseWritable: true, tags: ["psram"] })];
    const details = noMatchingBoardDetails({ chip: "esp32c3" }, boards);
    expect(details.available).toEqual({ families: [], chips: [], tags: [], interfaces: [] });
    expect(details.nearMisses).toEqual([
      {
        boardId: "c6-a1b2c3",
        mismatches: [{ field: "chip", wanted: "esp32c3", actual: "esp32c6" }, { field: "efuse_writable" }],
      },
    ]);
    const allowed = noMatchingBoardDetails({ chip: "esp32c3", allowEfuseWritable: true }, boards);
    expect(allowed.available.chips).toEqual(["esp32c6"]);
  });

  it("lists what can be leased and the closest boards first", () => {
    const boards = [
      board({ id: "c6-a1b2c3", tags: ["psram"] }),
      board({ id: "s3-0a0b0c", chip: "esp32s3", tags: ["psram", "lcd"], interfaces: [{ type: "uart" }] }),
      board({ id: "serial-0f9e8d", family: "generic-serial", chip: null, interfaces: [{ type: "uart" }] }),
    ];
    const details = noMatchingBoardDetails({ chip: "esp32h2", tags: ["psram"] }, boards, 2);
    expect(details.available).toEqual({
      families: ["esp", "generic-serial"],
      chips: ["esp32c6", "esp32s3"],
      tags: ["lcd", "psram"],
      interfaces: ["uart", "usb-serial-jtag"],
    });
    expect(details.nearMisses).toEqual([
      { boardId: "c6-a1b2c3", mismatches: [{ field: "chip", wanted: "esp32h2", actual: "esp32c6" }] },
      { boardId: "s3-0a0b0c", mismatches: [{ field: "chip", wanted: "esp32h2", actual: "esp32s3" }] },
    ]);
  });
});
