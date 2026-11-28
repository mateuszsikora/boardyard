import type { Selector } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import {
  assignBoards,
  assignQueue,
  type CandidateBoard,
  comparePreference,
  isAllocatable,
  isEligible,
  isMatchable,
  isSatisfiable,
  noMatchingBoardError,
} from "../../src/leases/allocator.ts";

function candidate(id: string, overrides: Partial<CandidateBoard> = {}): CandidateBoard {
  return {
    id,
    family: "esp",
    chip: "esp32c6",
    tags: [],
    interfaces: [{ type: "uart" }],
    capabilities: { efuse_writable: false },
    status: "free",
    recoverable: false,
    excluded: false,
    needsCleanup: false,
    lease: null,
    lastLeaseEndedAt: null,
    ...overrides,
  };
}

const C6: Selector = { chip: "esp32c6" };
const ids = (boards: CandidateBoard[]) => boards.map((b) => b.id);

describe("board preference", () => {
  it("prefers recoverable boards, then powered-on ones, then the least recently used, then the ID", () => {
    const boards = [
      candidate("c6-00000a", { lastLeaseEndedAt: 50 }),
      candidate("c6-00000b", { status: "powered_off", recoverable: true }),
      candidate("c6-00000c", { recoverable: true, lastLeaseEndedAt: 200 }),
      candidate("c6-00000d", { recoverable: true, lastLeaseEndedAt: 100 }),
      candidate("c6-00000e"),
      candidate("c6-00000f", { recoverable: true }),
    ];
    expect(ids([...boards].sort(comparePreference))).toEqual([
      "c6-00000f", // recoverable, never leased
      "c6-00000d", // recoverable, ended at 100
      "c6-00000c", // recoverable, ended at 200
      "c6-00000b", // recoverable but powered off
      "c6-00000e", // never leased
      "c6-00000a",
    ]);
  });

  it("chooses a recoverable board for a selector that names no interface", () => {
    const boards = [
      candidate("c6-000001", { interfaces: [{ type: "usb-serial-jtag" }] }),
      candidate("c6-000002", { recoverable: true, interfaces: [{ type: "uart" }, { type: "usb-serial-jtag" }] }),
    ];
    expect(assignBoards([C6], boards, isAllocatable)).toEqual(["c6-000002"]);
  });
});

describe("assignBoards", () => {
  it("serves overlapping selectors together where the greedy choice would fail", () => {
    // Greedy would give the first item the preferred tagged board and leave the second item nothing.
    const boards = [candidate("c6-000001", { tags: ["psram"], recoverable: true }), candidate("c6-000002")];
    expect(assignBoards([C6, { chip: "esp32c6", tags: ["psram"] }], boards, isAllocatable)).toEqual([
      "c6-000002",
      "c6-000001",
    ]);
  });

  it("returns null unless every selector gets its own board", () => {
    const boards = [candidate("c6-000001"), candidate("s3-000002", { chip: "esp32s3" })];
    expect(assignBoards([C6, C6], boards, isAllocatable)).toBeNull();
    expect(assignBoards([C6, { chip: "esp32s3" }], boards, isAllocatable)).toEqual(["c6-000001", "s3-000002"]);
  });
});

describe("matchable and allocatable boards (KTD12)", () => {
  it("counts present boards in a matchable status, and never error, tainted, disabled, offline or unreachable ones", () => {
    for (const status of ["free", "leased", "cleaning", "probing", "power_cycling", "powered_off"] as const) {
      expect(isMatchable(candidate("c6-000001", { status }), C6), status).toBe(true);
    }
    for (const status of ["error", "tainted", "disabled", "offline", "unreachable", "unidentified"] as const) {
      expect(isMatchable(candidate("c6-000001", { status }), C6), status).toBe(false);
    }
  });

  it("counts unidentified boards for generic-serial selectors only", () => {
    const unknown = candidate("serial-000001", { family: "generic-serial", chip: null, status: "unidentified" });
    expect(isMatchable(unknown, { family: "generic-serial" })).toBe(true);
    expect(isAllocatable(unknown, { family: "generic-serial" })).toBe(true);
    expect(isMatchable(unknown, {})).toBe(false);
    expect(isMatchable(unknown, { boardId: "serial-000001" })).toBe(false);
  });

  it("counts a held board, present or unplugged, only for a boardId selector naming it", () => {
    const hold = { id: "lease_hold", mode: "hold" as const };
    for (const status of ["leased", "offline"] as const) {
      const held = candidate("c6-000001", { status, lease: hold });
      expect(isMatchable(held, { boardId: "c6-000001" }), status).toBe(true);
      expect(isMatchable(held, C6), status).toBe(false);
      expect(isAllocatable(held, { boardId: "c6-000001" }), status).toBe(false);
    }
  });

  it("does not allocate leased or uncleaned boards, though they stay matchable", () => {
    const boards = [
      candidate("c6-000001", { status: "leased", lease: { id: "l", mode: "normal" } }),
      candidate("c6-000003", { needsCleanup: true }),
      candidate("c6-000004", { status: "cleaning" }),
    ];
    expect(boards.filter((b) => isAllocatable(b, C6))).toEqual([]);
    expect(boards.every((b) => isMatchable(b, C6))).toBe(true);
    expect(isSatisfiable([C6], boards)).toBe(true);
  });

  it("never counts a board excluded from the pool, whatever its status, as if it were disabled", () => {
    for (const status of ["free", "leased", "cleaning"] as const) {
      const excluded = candidate("c6-000002", { status, excluded: true });
      expect(isEligible(excluded, C6), status).toBe(false);
      expect(isAllocatable(excluded, C6), status).toBe(false);
    }
  });

  it("never matches efuse_writable boards unless the selector allows them", () => {
    const writable = candidate("c6-000001", { capabilities: { efuse_writable: true } });
    expect(isMatchable(writable, C6)).toBe(false);
    expect(isMatchable(writable, { chip: "esp32c6", allowEfuseWritable: true })).toBe(true);
  });
});

describe("noMatchingBoardError", () => {
  it("describes the first item no board matches, with what exists and the near misses", () => {
    const boards = [
      candidate("c6-000001", { tags: ["psram"] }),
      candidate("s3-000002", { chip: "esp32s3" }),
      candidate("c3-000003", { chip: "esp32c3", status: "tainted" }),
    ];
    const error = noMatchingBoardError([{ chip: "esp32s3" }, { chip: "esp32h2" }], boards);
    expect(error.code).toBe("no_matching_board");
    expect(error.message).toBe("No board matches item 2 of the request.");
    expect(error.details).toMatchObject({
      item: 1,
      available: { chips: ["esp32c6", "esp32s3"], tags: ["psram"] },
      nearMisses: [
        { boardId: "c6-000001", mismatches: [{ field: "chip", wanted: "esp32h2", actual: "esp32c6" }] },
        { boardId: "s3-000002", mismatches: [{ field: "chip", wanted: "esp32h2", actual: "esp32s3" }] },
      ],
    });
  });

  it("keeps the shared default message for a single selector", () => {
    expect(noMatchingBoardError([{ chip: "esp32h2" }], []).message).toBe("No board matches the selector.");
  });
});

describe("assignQueue", () => {
  it("serves an older ticket with another board when its preferred one is the only board a younger ticket can use", () => {
    const boards = [candidate("c6-000001", { recoverable: true }), candidate("c6-000002")];
    const queue = [
      { id: "older", selectors: [C6] },
      { id: "younger", selectors: [{ boardId: "c6-000001" }] },
    ];
    expect(Object.fromEntries(assignQueue(queue, boards, isAllocatable))).toEqual({
      older: ["c6-000002"],
      younger: ["c6-000001"],
    });
  });

  it("serves the oldest ticket first when both want the same board, and gives it the preferred board otherwise", () => {
    const boards = [candidate("c6-000001", { recoverable: true }), candidate("c6-000002")];
    const queue = [
      { id: "a", selectors: [{ boardId: "c6-000002" }] },
      { id: "b", selectors: [{ boardId: "c6-000002" }] },
      { id: "c", selectors: [C6] },
    ];
    expect(Object.fromEntries(assignQueue(queue, boards, isAllocatable))).toEqual({
      a: ["c6-000002"],
      c: ["c6-000001"],
    });
  });

  it("skips a multi-item ticket that does not fit and serves a younger one", () => {
    const boards = [candidate("c6-000001")];
    const queue = [
      { id: "pair", selectors: [C6, C6] },
      { id: "single", selectors: [C6] },
    ];
    expect([...assignQueue(queue, boards, isAllocatable).keys()]).toEqual(["single"]);
  });
});

describe("allocation cost", () => {
  it("answers in polynomial time for 8 items over 16 boards when the last item cannot be served", () => {
    const boards = Array.from({ length: 16 }, (_, i) => candidate(`c6-${String(i).padStart(6, "0")}`));
    const missing: Selector[] = [...Array.from({ length: 7 }, (): Selector => ({})), { boardId: "c6-ffffff" }];
    const busy = boards.map((b, i) =>
      i === 0 ? { ...b, status: "leased" as const, lease: { id: "l", mode: "normal" as const } } : b,
    );
    const named: Selector[] = [...Array.from({ length: 7 }, (): Selector => ({})), { boardId: "c6-000000" }];
    const started = performance.now();
    expect(isSatisfiable(missing, boards)).toBe(false);
    expect(assignBoards(missing, boards, isAllocatable)).toBeNull();
    expect(assignBoards(named, busy, isAllocatable)).toBeNull();
    expect(isSatisfiable(named, busy)).toBe(true);
    expect(
      assignBoards(
        Array.from({ length: 8 }, (): Selector => ({})),
        boards,
        isAllocatable,
      ),
    ).toHaveLength(8);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
