import type { Selector } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import {
  assignBoards,
  assignQueue,
  type CandidateBoard,
  comparePreference,
  isAllocatable,
  isAllocatableTo,
  isEligible,
  isMatchable,
  isSatisfiable,
  noMatchingBoardError,
  planQueue,
  reserveBoards,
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
    statusDetail: null,
    lastSeenAt: Date.parse("2026-12-16T09:12:00Z"),
    recoverable: false,
    excluded: false,
    needsCleanup: false,
    lease: null,
    lastLeaseEndedAt: null,
    reservedFor: null,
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
  it("describes the first item no board matches, with what the boards that can be leased offer and the near misses", () => {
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

  it("names an offline board a boardId selector asks for, with when it was last seen", () => {
    const boards = [candidate("c6-8e97f7", { status: "offline" }), candidate("c6-000002")];
    const error = noMatchingBoardError([{ boardId: "c6-8e97f7" }], boards);
    expect(error.code).toBe("no_matching_board");
    expect(error.retryable).toBe(false);
    expect(error.message).toBe(
      "Board c6-8e97f7 is offline (last seen 2026-12-16T09:12:00.000Z); a request does not wait for an offline board.",
    );
    expect(error.hint).toContain("details.unavailable");
    expect(error.hint).not.toContain("relax the selector");
    expect(error.details).toMatchObject({
      nearMisses: [],
      unavailable: [
        {
          boardId: "c6-8e97f7",
          status: "offline",
          unavailableReason: { code: "offline", message: "The board is unplugged." },
          lastSeenAt: "2026-12-16T09:12:00.000Z",
        },
      ],
    });
  });

  it("keeps today's answer for a boardId no board has", () => {
    const error = noMatchingBoardError([{ boardId: "c6-ffffff" }], [candidate("c6-8e97f7", { status: "offline" })]);
    expect(error.message).toBe("No board matches the selector.");
    expect(error.hint).toContain("relax the selector");
    expect(error.details).toMatchObject({ unavailable: [] });
  });

  it("lists the matching boards that are offline or in error, leaving what can be leased unchanged", () => {
    const boards = [
      candidate("c6-000001", { chip: "esp32", status: "offline" }),
      candidate("c6-000002", { chip: "esp32", status: "error", statusDetail: "flash_worn" }),
      candidate("c6-000003", { chip: "esp32s3" }),
      candidate("c6-000004"),
    ];
    const error = noMatchingBoardError([{ chip: "esp32" }], boards);
    expect(error.message).toBe(
      "No board that can be leased matches the selector; 2 matching boards cannot be leased now (1 offline, 1 in error).",
    );
    expect(error.details).toMatchObject({
      available: { chips: ["esp32c6", "esp32s3"] },
      unavailable: [
        { boardId: "c6-000001", status: "offline", unavailableReason: { code: "offline" } },
        { boardId: "c6-000002", status: "error", unavailableReason: { code: "flash_worn" }, lastSeenAt: null },
      ],
      unavailableMore: 0,
    });
  });

  it("counts the matching boards of one state, and lists at most three", () => {
    const boards = ["1", "2", "3", "4"].map((n) => candidate(`c6-00000${n}`, { status: "tainted" }));
    const error = noMatchingBoardError([{ chip: "esp32c6" }, C6], boards);
    expect(error.message).toBe(
      "No board that can be leased matches item 1 of the request; 4 matching boards are tainted.",
    );
    expect((error.details as { unavailable: unknown[] }).unavailable).toHaveLength(3);
    expect(error.details).toMatchObject({ unavailableMore: 1 });
  });

  it("names the board of a boardId item in a request of several items", () => {
    const boards = [candidate("c6-000001"), candidate("c6-8e97f7", { status: "unreachable" })];
    expect(noMatchingBoardError([C6, { boardId: "c6-8e97f7" }], boards).message).toBe(
      "Item 2 of the request: board c6-8e97f7 is unreachable; a request does not wait for an unreachable board.",
    );
  });

  it("keeps the too-few message and describes the first item when each item matches alone", () => {
    const boards = [candidate("c6-000001", { tags: ["psram"] }), candidate("c6-000002", { status: "offline" })];
    const error = noMatchingBoardError([C6, { tags: ["psram"] }], boards);
    expect(error.message).toBe("The farm has too few boards to serve all 2 items at once.");
    expect(error.hint).toContain("details.unavailable");
    expect(error.details).toMatchObject({ item: 0, unavailable: [{ boardId: "c6-000002", status: "offline" }] });
  });

  it("names a board excluded from the pool or held by the owner as such", () => {
    expect(noMatchingBoardError([{ boardId: "c6-000001" }], [candidate("c6-000001", { excluded: true })]).message).toBe(
      "Board c6-000001 is excluded from the pool; a request does not wait for a board excluded from the pool.",
    );
    expect(
      noMatchingBoardError([{ boardId: "c6-000001" }], [candidate("c6-000001", { excluded: true, status: "disabled" })])
        .message,
    ).toBe("Board c6-000001 is disabled; a request does not wait for a disabled board.");
    expect(
      noMatchingBoardError([{ boardId: "c6-000001" }], [candidate("c6-000001", { excluded: true, status: "offline" })])
        .message,
    ).toBe(
      "Board c6-000001 is offline (last seen 2026-12-16T09:12:00.000Z); a request does not wait for an offline board. " +
        "It is also excluded from the pool.",
    );
    expect(
      noMatchingBoardError([{ boardId: "c6-000001" }], [candidate("c6-000001", { excluded: true, status: "error" })])
        .message,
    ).toBe(
      "Board c6-000001 is in error; a request does not wait for a board in error. It is also excluded from the pool.",
    );
    const held = candidate("c6-000001", { status: "leased", lease: { id: "l1", mode: "hold" } });
    const error = noMatchingBoardError([C6], [held]);
    expect(error.message).toBe(
      "No board that can be leased matches the selector; 1 matching board is held by the owner.",
    );
    expect(error.details).toMatchObject({
      unavailable: [{ boardId: "c6-000001", unavailableReason: { code: "held" } }],
    });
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

describe("boards reserved for a starving ticket (plan U32)", () => {
  const TWO = [C6, C6];

  it("makes a reserved board allocatable to its ticket alone", () => {
    const board = candidate("c6-000001", { reservedFor: "ticket_a" });
    expect(isAllocatable(board, C6)).toBe(false);
    expect(isAllocatableTo(board, C6, "ticket_a")).toBe(true);
    expect(isAllocatableTo(board, C6, "ticket_b")).toBe(false);
    expect(isMatchable(board, C6)).toBe(true);
  });

  it("reserves boards for as many items as the free boards allow, keeping the boards already reserved", () => {
    const boards = [candidate("c6-000001"), candidate("c6-000002", { reservedFor: "t" })];
    expect(reserveBoards(TWO, [boards[0] as CandidateBoard], [null, null], isAllocatable)).toEqual(["c6-000001", null]);
    const fits = (board: CandidateBoard, selector: Selector) => isAllocatableTo(board, selector, "t");
    // c6-000001 is preferred (never leased) but c6-000002 is reserved already, and stays reserved.
    expect(reserveBoards([C6], boards, ["c6-000002"], fits)).toEqual(["c6-000002"]);
  });

  it("moves a reserved board to another item rather than drop it, when a new board fits only the first item", () => {
    const tagged = { chip: "esp32c6", tags: ["psram"] };
    const boards = [candidate("c6-000001", { tags: ["psram"] }), candidate("c6-000002", { tags: ["psram"] })];
    // Item 0 (any C6) has c6-000001; item 1 needs psram too: both get a board.
    expect(reserveBoards([C6, tagged], boards, ["c6-000001", null], isAllocatable)).toEqual([
      expect.any(String),
      expect.any(String),
    ]);
    const plain = [candidate("c6-000001", { tags: ["psram"] }), candidate("c6-000003")];
    expect(reserveBoards([C6, tagged], plain, ["c6-000001", null], isAllocatable)).toEqual(["c6-000003", "c6-000001"]);
  });

  it("reserves the free board for the oldest starving ticket before younger single tickets", () => {
    const boards = [candidate("c6-000001"), candidate("c6-000002", { lease: { id: "l", mode: "normal" } })];
    const plan = planQueue(
      [
        { id: "multi", selectors: TWO, starving: true },
        { id: "single", selectors: [C6] },
      ],
      boards,
    );
    expect(plan.grants.size).toBe(0);
    expect(plan.reservation).toEqual({ ticketId: "multi", boards: ["c6-000001", null] });
  });

  it("lets an older single ticket take a free board before a younger starving ticket reserves it", () => {
    const boards = [candidate("c6-000001"), candidate("c6-000002", { lease: { id: "l", mode: "normal" } })];
    const plan = planQueue(
      [
        { id: "single", selectors: [C6] },
        { id: "multi", selectors: TWO, starving: true },
      ],
      boards,
    );
    expect(Object.fromEntries(plan.grants)).toEqual({ single: ["c6-000001"] });
    expect(plan.reservation).toEqual({ ticketId: "multi", boards: [null, null] });
  });

  it("grants the starving ticket with its reserved boards, then lets the next starving ticket reserve boards", () => {
    const boards = [candidate("c6-000001", { reservedFor: "older" }), candidate("c6-000002"), candidate("c6-000003")];
    const plan = planQueue(
      [
        { id: "older", selectors: TWO, starving: true, reserved: ["c6-000001", null] },
        { id: "younger", selectors: TWO, starving: true },
      ],
      boards,
    );
    expect(plan.grants.get("older")?.sort()).toEqual(["c6-000001", "c6-000002"]);
    expect(plan.reservation).toEqual({ ticketId: "younger", boards: ["c6-000003", null] });
  });

  it("voids a reservation the snapshot names for a ticket other than the oldest starving one", () => {
    const boards = [candidate("c6-000001", { reservedFor: "gone" })];
    const plan = planQueue([{ id: "single", selectors: [C6] }], boards);
    expect(Object.fromEntries(plan.grants)).toEqual({ single: ["c6-000001"] });
    expect(plan.reservation).toBeNull();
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
