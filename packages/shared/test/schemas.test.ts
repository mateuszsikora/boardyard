import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import * as shared from "../src/index.ts";
import {
  BoardDetailSchema,
  BoardSchema,
  BoardyardError,
  buildPathProblem,
  CAPABILITY_NAMES,
  captureSettings,
  DEFAULT_LEASE_LIST,
  durationText,
  EVENT_TYPES,
  EventListQuerySchema,
  EventListSchema,
  EventSchema,
  FLASH_FILE_FIELDS,
  FLASH_IMAGE_FIELD,
  FlashOptionsSchema,
  LeaseListQuerySchema,
  LeaseRequestSchema,
  LeaseSchema,
  LogQuerySchema,
  leaseRequestItems,
  MAX_LEASE_LIST,
  multipartTextFields,
  normalizeBuildPath,
  parseEvent,
  parseEventList,
  parseFlashOffset,
  parseSince,
  ResetRequestSchema,
  SlotIdSchema,
  safeParseEvent,
} from "../src/index.ts";

const board = {
  id: "c6-a1b2c3",
  family: "esp",
  chip: "esp32c6",
  status: "leased",
  unavailableReason: { code: "leased", message: "Leased by laptop-claude" },
  fingerprint: { kind: "mac", value: "40:4c:ca:12:34:56" },
  slot: "1-2.1:3",
  interfaces: [
    {
      type: "usb-serial-jtag",
      slot: "1-2.1:3",
      vid: "303a",
      pid: "1001",
      serial: "40:4C:CA:12:34:56",
      tty: "/dev/ttyACM0",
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
  tags: ["psram"],
  note: null,
  cleanup: "full",
  flashSize: 4194304,
  hardware: {
    description: "ESP32-C6FH4 (QFN32) (revision v0.2)",
    model: "ESP32-C6FH4",
    package: "QFN32",
    revision: "v0.2",
    features: ["Wi-Fi 6", "BT 5 (LE)", "IEEE802.15.4"],
    crystal: "40MHz",
    usbMode: "USB-Serial/JTAG",
    mac: "40:4c:ca:5a:7b:2c",
    eui64: "40:4c:ca:ff:fe:5a:7b:2c",
    flash: { manufacturer: "46", device: "4016", size: 4194304, type: null, voltage: null },
    esptool: "5.7.0",
    probedAt: "2026-11-27T09:00:00Z",
  },
  holder: {
    owner: { kind: "token", name: "laptop-claude" },
    leaseId: "l_7f3a",
    mode: "normal",
    since: "2026-11-27T10:00:00Z",
    idleExpiresAt: "2026-11-27T10:05:00Z",
    hardExpiresAt: "2026-11-27T12:00:00Z",
    until: null,
    note: null,
    label: null,
  },
  queueLength: 1,
  health: {
    flashWear: { estimatedPercent: 0.2, ratedCycles: 100000, lowerBound: true },
    lastVerify: { at: "2026-11-27T09:00:00Z", ok: true },
    lastSelfTest: { at: "2026-11-27T09:00:10Z", flash: "ok", psram: "8MB" },
    lastDeepTest: null,
    odometer: {
      scope: "fingerprint",
      since: "2026-11-01T00:00:00Z",
      leases: 12,
      leasedSeconds: 7200,
      poweredSeconds: 2000000,
      flashWrites: 20,
      eraseCycles: 25,
      cleanups: 12,
      resets: 40,
      powerCycles: 0,
      failures: {},
    },
  },
};

describe("every exported schema", () => {
  it("converts to JSON Schema, for OpenAPI and MCP tool schemas", () => {
    const schemas = Object.entries(shared).filter(([, value]) => value instanceof z.ZodType);
    expect(schemas.length).toBeGreaterThan(40);
    for (const [name, schema] of schemas) {
      expect(() => z.toJSONSchema(schema as z.ZodType, { io: "input" }), name).not.toThrow();
      expect(() => z.toJSONSchema(schema as z.ZodType, { io: "output" }), name).not.toThrow();
    }
  });
});

describe("BoardDetailSchema", () => {
  it("checks the end reasons of the lease history against the enum", () => {
    const entry = {
      leaseId: "l_1",
      owner: { kind: "token", name: "laptop-claude" },
      mode: "normal",
      createdAt: "2026-11-27T10:00:00Z",
      endedAt: "2026-11-27T10:05:00Z",
      endReason: "expired_idle",
    };
    expect(BoardDetailSchema.parse({ ...board, recentLeases: [entry] }).recentLeases[0]?.endReason).toBe(
      "expired_idle",
    );
    expect(
      BoardDetailSchema.safeParse({ ...board, recentLeases: [{ ...entry, endReason: "expired-idle" }] }).success,
    ).toBe(false);
  });
});

describe("BoardSchema", () => {
  it("accepts a leased native-USB C6 with an emulated power cycle", () => {
    expect(BoardSchema.parse(board).capabilities.power_cycle).toBe("emulated");
  });

  it("drops fields a newer server adds, so an older client still reads it", () => {
    const parsed = BoardSchema.parse({ ...board, extra: 1, health: { ...board.health, future: true } });
    expect(parsed).not.toHaveProperty("extra");
    expect(parsed.health).not.toHaveProperty("future");
  });

  it("lists the capability names from the schema", () => {
    expect(CAPABILITY_NAMES).toEqual(Object.keys(board.capabilities));
  });

  it("rejects unknown statuses", () => {
    expect(BoardSchema.safeParse({ ...board, status: "busy" }).success).toBe(false);
  });

  it("accepts root hub slots such as usb1:1", () => {
    expect(SlotIdSchema.safeParse("usb1:1").success).toBe(true);
    expect(SlotIdSchema.safeParse("1-2.1:3").success).toBe(true);
    expect(SlotIdSchema.safeParse("1:1").success).toBe(false);
    expect(SlotIdSchema.safeParse("usb:1").success).toBe(false);
    expect(SlotIdSchema.safeParse("1-1.2:0").success).toBe(false);
    expect(SlotIdSchema.safeParse("1-1.2:10").success).toBe(true);
  });
});

describe("LeaseRequestSchema", () => {
  it("fills the defaults", () => {
    expect(LeaseRequestSchema.parse({ selector: { chip: "esp32c6" } })).toEqual({
      selector: { chip: "esp32c6" },
      idleTimeout: 300,
      mode: "normal",
    });
  });

  it("needs exactly one of selector and items", () => {
    expect(LeaseRequestSchema.safeParse({}).success).toBe(false);
    expect(LeaseRequestSchema.safeParse({ selector: {}, items: [{}] }).success).toBe(false);
    const multi = LeaseRequestSchema.parse({ items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] });
    expect(leaseRequestItems(multi)).toHaveLength(2);
  });

  it("ties until to mode long", () => {
    expect(LeaseRequestSchema.safeParse({ selector: {}, mode: "long" }).success).toBe(false);
    expect(LeaseRequestSchema.safeParse({ selector: {}, until: "2026-11-28T08:00:00Z" }).success).toBe(false);
    expect(LeaseRequestSchema.safeParse({ selector: {}, mode: "long", until: "2026-11-28T08:00:00Z" }).success).toBe(
      true,
    );
  });

  it("rejects unknown fields, unlike responses", () => {
    expect(LeaseRequestSchema.safeParse({ selector: {}, priority: 1 }).success).toBe(false);
    expect(ResetRequestSchema.safeParse({ mode: "normal", extra: 1 }).success).toBe(false);
  });

  it("refuses the same board twice in items", () => {
    const result = LeaseRequestSchema.safeParse({ items: [{ boardId: "c6-a1b2c3" }, { boardId: "c6-a1b2c3" }] });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe("A board can be one item only; repeated: c6-a1b2c3.");
    expect(LeaseRequestSchema.safeParse({ items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] }).success).toBe(true);
  });

  it("applies the lease request rules also after an aborting error in another field", () => {
    const issues = (input: unknown) =>
      LeaseRequestSchema.safeParse(input).error?.issues.map((i) => [i.path.join("."), i.message]);
    expect(issues({ selector: {}, items: [{}], mode: "x" })).toEqual([
      ["mode", 'Invalid option: expected one of "normal"|"long"'],
      ["selector", "Give exactly one of selector or items."],
    ]);
    expect(issues({ items: [{ boardId: 5 }], mode: "long" })?.map(([path]) => path)).toEqual(["items.0", "until"]);
    expect(issues(7)?.map(([path]) => path)).toEqual([""]);
    expect(issues([])?.map(([path]) => path)).toEqual([""]);
  });

  it("bounds idleTimeout below, items in number, and label in length", () => {
    expect(LeaseRequestSchema.safeParse({ selector: {}, idleTimeout: 10 }).success).toBe(true);
    expect(LeaseRequestSchema.safeParse({ selector: {}, idleTimeout: 9 }).success).toBe(false);
    expect(LeaseRequestSchema.safeParse({ items: Array.from({ length: 8 }, () => ({})) }).success).toBe(true);
    expect(LeaseRequestSchema.safeParse({ items: Array.from({ length: 9 }, () => ({})) }).success).toBe(false);
    expect(LeaseRequestSchema.safeParse({ selector: {}, label: "x".repeat(100) }).success).toBe(true);
    expect(LeaseRequestSchema.safeParse({ selector: {}, label: "x".repeat(101) }).success).toBe(false);
    expect(LeaseRequestSchema.safeParse({ selector: {}, label: "" }).success).toBe(false);
    // Every token sees a holder's label, and by boards prints it in a table: no newline or terminal escape.
    expect(LeaseRequestSchema.safeParse({ selector: {}, label: "uart-tout-c6 · ok" }).success).toBe(true);
    expect(LeaseRequestSchema.safeParse({ selector: {}, label: "x\nc3-ffffff free" }).success).toBe(false);
    expect(LeaseRequestSchema.safeParse({ selector: {}, label: "\u001b[31mred" }).success).toBe(false);
    expect(LeaseRequestSchema.safeParse({ selector: {}, label: "a\u009bb" }).success).toBe(false);
    for (const mark of ["\u2028", "\u2029", "\u202e", "\u2066", "\u200f", "\u061c"]) {
      expect(LeaseRequestSchema.safeParse({ selector: {}, label: `a${mark}b` }).success).toBe(false);
    }
    expect(LeaseRequestSchema.safeParse({ selector: {}, label: "żółw ✓ 🐢" }).success).toBe(true);
  });

  it("caps idleTimeout at 30 minutes", () => {
    expect(LeaseRequestSchema.safeParse({ selector: {}, idleTimeout: 1800 }).success).toBe(true);
    expect(LeaseRequestSchema.safeParse({ selector: {}, idleTimeout: 1801 }).success).toBe(false);
  });
});

describe("LeaseListQuerySchema", () => {
  it("takes active as true or false only", () => {
    expect(LeaseListQuerySchema.parse({ owner: "me", active: "true" })).toEqual({
      owner: "me",
      active: true,
      limit: 100,
    });
    expect(LeaseListQuerySchema.parse({ active: "false" })).toEqual({ active: false, limit: 100 });
    for (const other of ["yes", "1", "off", "TRUE", ""]) {
      expect(LeaseListQuerySchema.safeParse({ active: other }).success, other).toBe(false);
    }
  });

  it("takes limit as a decimal string from 1 to MAX_LEASE_LIST, DEFAULT_LEASE_LIST by default", () => {
    expect(LeaseListQuerySchema.parse({}).limit).toBe(DEFAULT_LEASE_LIST);
    expect(LeaseListQuerySchema.parse({ limit: "1000" }).limit).toBe(MAX_LEASE_LIST);
    for (const limit of ["0", "1001", "1e2", "0x10", ""]) {
      expect(LeaseListQuerySchema.safeParse({ limit }).success, limit).toBe(false);
    }
  });
});

describe("LeaseSchema", () => {
  it("accepts an ended lease with its end reason", () => {
    const lease = {
      id: "l_7f3a",
      state: "ended",
      mode: "normal",
      owner: { kind: "token", name: "laptop-claude" },
      label: null,
      session: "0b6c1f0e-8d2a-4b55-9c1e-2f4a5d6e7f80",
      note: null,
      createdAt: "2026-11-27T10:00:00Z",
      claimedAt: "2026-11-27T10:00:01Z",
      idleTimeout: 300,
      idleExpiresAt: null,
      hardExpiresAt: null,
      until: null,
      items: [
        {
          board: {
            id: board.id,
            family: board.family,
            chip: board.chip,
            slot: board.slot,
            interfaces: board.interfaces,
            recoverable: board.recoverable,
            capabilities: board.capabilities,
            tags: board.tags,
            cleanup: board.cleanup,
            hardware: board.hardware,
          },
          selector: { chip: "esp32c6", resource: "future field" },
          interface: "usb-serial-jtag",
          tunnelConnected: false,
          logCursor: "c_s0o1024",
        },
      ],
      operation: null,
      ended: { reason: "expired_idle", detail: null, boardId: null, at: "2026-11-27T10:05:01Z" },
    };
    expect(LeaseSchema.parse({ ...lease, mode: "hold", idleTimeout: null }).idleTimeout).toBeNull();
    const parsed = LeaseSchema.parse(lease);
    expect(parsed.ended?.reason).toBe("expired_idle");
    expect(parsed.items[0]?.selector).toEqual({ chip: "esp32c6", resource: "future field" });
  });
});

describe("events", () => {
  it("lists every event type of the spec and of plan KTD17", () => {
    expect([...EVENT_TYPES].sort()).toEqual(
      [
        "board.added",
        "board.flash_health",
        "board.interface_changed",
        "board.removed",
        "board.settings",
        "board.status",
        "lease.ended",
        "lease.operation.finished",
        "lease.operation.started",
        "lease.power",
        "lease.power_restored",
        "lease.renewed",
        "notification.read",
        "server.clock_unsynchronized",
        "server.host_health",
        "server.new_version",
        "slot.power",
        "ticket.cancelled",
        "ticket.ended",
        "ticket.expired",
        "ticket.granted",
        "ticket.queued",
      ].sort(),
    );
  });

  it("parses events without throwing for a WebSocket subscriber", () => {
    const granted = {
      id: "e42",
      type: "ticket.granted",
      at: "2026-11-27T10:00:00Z",
      level: "info",
      data: { ticketId: "t_1", leaseId: "l_1" },
    };
    expect(safeParseEvent(granted)).toEqual({ kind: "event", event: granted });
    expect(safeParseEvent({ ...granted, type: "board.quarantined" })).toEqual({
      kind: "unknown",
      type: "board.quarantined",
    });
    expect(safeParseEvent({ type: 5 })).toEqual({ kind: "invalid", raw: { type: 5 }, error: undefined });
    const bad = safeParseEvent({ ...granted, data: {} });
    expect(bad.kind).toBe("invalid");
    expect(bad.kind === "invalid" && bad.error).toBeInstanceOf(z.ZodError);
  });

  it("reads board.settings with the board's cleanup, and a stored one from before the field", () => {
    const settings = (data: object) => ({
      id: "e46",
      type: "board.settings",
      at: "2026-11-27T10:00:00Z",
      level: "info",
      data: { boardId: "c6-a1b2c3", tags: ["psram"], note: null, efuseWritable: false, ...data },
    });
    const stored = settings({});
    expect(EventListSchema.parse({ events: [stored], cursor: "e46" }).events).toEqual([stored]);
    expect(parseEventList({ events: [stored], cursor: "e46" })).toEqual({
      events: [stored],
      cursor: "e46",
      invalid: [],
    });
    expect(EventSchema.parse(settings({ cleanup: "reset" })).data).toMatchObject({ cleanup: "reset" });
    expect(EventSchema.parse(settings({ cleanup: null })).data).toMatchObject({ cleanup: null });
    expect(EventSchema.safeParse(settings({ cleanup: "erase" })).success).toBe(false);
  });

  it("names a ticket cancelled by token expiry", () => {
    const event = {
      id: "e45",
      type: "ticket.cancelled",
      at: "2026-11-27T10:00:00Z",
      level: "info",
      data: { ticketId: "t_1", by: "token_expired" },
    };
    expect(parseEvent(event)?.type).toBe("ticket.cancelled");
  });

  it("lets a client skip event types it does not know", () => {
    const future = { id: "e43", type: "board.quarantined", at: "2026-11-27T10:00:00Z", level: "info", data: {} };
    const granted = {
      id: "e42",
      type: "ticket.granted",
      at: "2026-11-27T10:00:00Z",
      level: "info",
      data: { ticketId: "t_1", leaseId: "l_1", extra: 1 },
    };
    expect(parseEvent(future)).toBeUndefined();
    expect(parseEvent({ type: 5 })).toBeUndefined();
    expect(parseEvent("not an event")).toBeUndefined();
    expect(parseEvent(granted)?.type).toBe("ticket.granted");
    expect(() => parseEvent({ ...granted, data: {} })).toThrow();
    expect(parseEventList({ events: [granted, future], cursor: "e43" })).toEqual({
      events: [{ ...granted, data: { ticketId: "t_1", leaseId: "l_1" } }],
      cursor: "e43",
      invalid: [],
    });
  });

  it("keeps reading an event list past an event it cannot parse", () => {
    const cancelled = (by: string) => ({
      id: "e44",
      type: "ticket.cancelled",
      at: "2026-11-27T10:00:00Z",
      level: "info",
      data: { ticketId: "t_1", by },
    });
    const list = parseEventList({ events: [cancelled("admin"), cancelled("owner"), 42], cursor: "e44" });
    expect(list.cursor).toBe("e44");
    expect(list.events.map((e) => e.type)).toEqual(["ticket.cancelled"]);
    expect(list.invalid).toEqual([cancelled("admin"), 42]);
    expect(() => parseEventList({ events: [], cursor: "bad cursor" })).toThrow();
    expect(parseEventList({ events: [], cursor: null })).toEqual({ events: [], cursor: null, invalid: [] });
  });

  it("checks the data against the event type", () => {
    const granted = {
      id: "e42",
      type: "ticket.granted",
      at: "2026-11-27T10:00:00Z",
      level: "info",
      data: { ticketId: "t_1", leaseId: "l_1" },
    };
    expect(EventSchema.parse(granted).type).toBe("ticket.granted");
    expect(EventSchema.safeParse({ ...granted, type: "lease.ended" }).success).toBe(false);
  });
});

describe("log and flash parameters", () => {
  it("tells cursors from timestamps", () => {
    expect(parseSince("c_s0o1024")).toEqual({ kind: "cursor", cursor: "c_s0o1024" });
    expect(parseSince("2026-11-27T10:00:00Z")).toEqual({ kind: "time", at: "2026-11-27T10:00:00Z" });
    expect(LogQuerySchema.parse({ since: "2026-11-27T10:00:00Z", limit: "4096" })).toEqual({
      format: "lines",
      since: "2026-11-27T10:00:00Z",
      limit: 4096,
    });
    expect(LogQuerySchema.safeParse({ since: "not a cursor!" }).success).toBe(false);
  });

  it("takes since or tail for a log read, and since or newest for the events, not both", () => {
    const messages = (result: { error?: { issues: { message: string }[] } | undefined }) =>
      result.error?.issues.map((issue) => issue.message);
    expect(LogQuerySchema.parse({ tail: "20" })).toEqual({ format: "lines", tail: 20 });
    expect(LogQuerySchema.safeParse({ tail: "0" }).success).toBe(false);
    expect(messages(LogQuerySchema.safeParse({ tail: "20", since: "c_1_32" }))).toEqual([
      "Give at most one of since and tail: tail reads the end of the log.",
    ]);
    expect(EventListQuerySchema.parse({ newest: "true", limit: "5" })).toEqual({ newest: true, limit: 5 });
    expect(EventListQuerySchema.safeParse({ newest: "false", since: "7" }).success).toBe(true);
    expect(messages(EventListQuerySchema.safeParse({ newest: "true", since: "7" }))).toEqual([
      "Give at most one of since and newest: newest reads the end of the events.",
    ]);
  });

  it("says what a since must be when it is neither", () => {
    expect(LogQuerySchema.safeParse({ since: "2026-11-27" }).error?.issues.map((issue) => issue.message)).toEqual([
      "Not a since: give a log cursor (c_…) or a full UTC timestamp, e.g. 2026-11-27T10:00:00Z.",
    ]);
  });

  it("refuses a since that is neither a cursor nor a full timestamp, instead of reading it as a cursor", () => {
    for (const since of ["2026-11-27", "1732700000", "s0o1024"]) {
      expect(LogQuerySchema.safeParse({ since }).success, since).toBe(false);
      expect(parseSince(since).kind, since).toBe("time");
    }
  });

  it("switches the baud rate after a time or on a pattern, and only with a capture", () => {
    expect(ResetRequestSchema.safeParse({ capture: 10, appBaud: 921600, baudSwitchAfter: 2 }).success).toBe(true);
    expect(ResetRequestSchema.safeParse({ capture: 10, appBaud: 921600, baudSwitchPattern: "app_main" }).success).toBe(
      true,
    );
    const both = ResetRequestSchema.safeParse({
      capture: 10,
      appBaud: 921600,
      baudSwitchAfter: 2,
      baudSwitchPattern: "app_main",
    });
    expect(both.error?.issues[0]?.message).toBe("Give at most one of baudSwitchAfter and baudSwitchPattern.");
    const alone = FlashOptionsSchema.safeParse({ baudSwitchPattern: "app_main" });
    expect(alone.error?.issues.map((issue) => issue.message)).toEqual([
      "baudSwitchPattern needs capture: without it nothing is recorded.",
    ]);
    expect(FlashOptionsSchema.safeParse({ capture: "10", baudSwitchAfter: "2", baudSwitchPattern: "x" }).success).toBe(
      false,
    );
  });

  it("refuses a timed baud switch at or after the end of the capture", () => {
    const late = ResetRequestSchema.safeParse({ capture: 1, appBaud: 921600, baudSwitchAfter: 50 });
    expect(late.error?.issues[0]?.message).toBe(
      "baudSwitchAfter must be shorter than capture, or the switch never happens.",
    );
    expect(ResetRequestSchema.safeParse({ capture: 5, appBaud: 921600, baudSwitchAfter: 5 }).success).toBe(false);
    expect(FlashOptionsSchema.safeParse({ capture: "5", appBaud: "921600", baudSwitchAfter: "4.5" }).success).toBe(
      true,
    );
  });

  it("refuses a baud switch that would change nothing", () => {
    const message = "A baud switch needs an appBaud other than bootBaud, or it changes nothing.";
    // Both rates default to 115200, so a switch with neither rate given switches 115200 to 115200.
    const neither = ResetRequestSchema.safeParse({ capture: 10, baudSwitchAfter: 1 });
    expect(neither.error?.issues.map((issue) => issue.message)).toEqual([message]);
    const same = ResetRequestSchema.safeParse({ capture: 10, bootBaud: 74880, appBaud: 74880, baudSwitchPattern: "x" });
    expect(same.error?.issues.map((issue) => issue.message)).toEqual([message]);
  });

  it("switches from a given bootBaud to the default appBaud, as the specification's defaults say", () => {
    const rom = ResetRequestSchema.parse({ capture: 10, bootBaud: 74880, baudSwitchAfter: 1 });
    expect(captureSettings(rom)).toEqual({
      seconds: 10,
      format: "lines",
      bootBaud: 74880,
      baudSwitch: { after: 1, appBaud: 115200 },
    });
    const pattern = ResetRequestSchema.parse({ capture: 10, appBaud: 921600, baudSwitchPattern: "app_main" });
    expect(captureSettings(pattern)?.baudSwitch).toEqual({ pattern: "app_main", appBaud: 921600 });
  });

  it("refuses every capture option without capture, since nothing would be recorded", () => {
    const result = ResetRequestSchema.safeParse({ mode: "bootloader", format: "raw", bootBaud: 74880 });
    expect(result.error?.issues[0]?.message).toBe("format, bootBaud need capture: without it nothing is recorded.");
    expect(FlashOptionsSchema.safeParse({ appBaud: "921600" }).success).toBe(false);
    expect(ResetRequestSchema.safeParse({ mode: "bootloader" }).success).toBe(true);
  });

  it("records the whole capture at bootBaud without a switch", () => {
    const rom = ResetRequestSchema.parse({ capture: 10, bootBaud: 74880 });
    expect(rom.bootBaud).toBe(74880);
    expect(rom.appBaud).toBeUndefined();
    expect(captureSettings(rom)).toEqual({ seconds: 10, format: "lines", bootBaud: 74880, baudSwitch: null });
    expect(captureSettings(ResetRequestSchema.parse({ capture: 10 }))).toEqual({
      seconds: 10,
      format: "lines",
      bootBaud: 115200,
      baudSwitch: null,
    });
    expect(captureSettings(ResetRequestSchema.parse({ mode: "bootloader" }))).toBeNull();
  });

  it("refuses an appBaud that no switch would ever apply", () => {
    const message = "appBaud applies only after a switch, so give baudSwitchAfter or baudSwitchPattern to say when.";
    for (const body of [
      { capture: 10, bootBaud: 74880, appBaud: 115200 },
      { capture: 10, appBaud: 115200 },
    ]) {
      expect(ResetRequestSchema.safeParse(body).error?.issues.map((issue) => issue.message)).toEqual([message]);
    }
    expect(ResetRequestSchema.safeParse({ capture: 10 }).success).toBe(true);
  });

  it("applies the capture rules also after an aborting error elsewhere: a wrong type or an unknown mode", () => {
    const paths = (input: unknown) => ResetRequestSchema.safeParse(input).error?.issues.map((i) => i.path.join("."));
    expect(paths({ mode: "x", bootBaud: 9600 })).toEqual(["mode", "capture"]);
    expect(paths({ board: 5, bootBaud: 9600 })).toEqual(["board", "capture"]);
    expect(paths(null)).toEqual([""]);
    expect(paths([])).toEqual([""]);
    expect(FlashOptionsSchema.safeParse("text").success).toBe(false);
  });

  it("bounds baud rates to 300 to 6000000", () => {
    expect(ResetRequestSchema.safeParse({ capture: 5, bootBaud: 4_000_000_000 }).success).toBe(false);
    expect(ResetRequestSchema.safeParse({ capture: 5, bootBaud: 299 }).success).toBe(false);
    expect(ResetRequestSchema.safeParse({ capture: 5, bootBaud: 300 }).success).toBe(true);
    expect(
      ResetRequestSchema.safeParse({ capture: 5, appBaud: 6_000_000, baudSwitchPattern: "app_main" }).success,
    ).toBe(true);
    expect(FlashOptionsSchema.safeParse({ capture: "5", bootBaud: "6000001" }).success).toBe(false);
  });

  it("still applies the capture rules when a field outside the capture is invalid", () => {
    const result = ResetRequestSchema.safeParse({ capture: 5, appBaud: 921600, baudSwitchAfter: 9, board: "BAD" });
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual(["board", "baudSwitchAfter"]);
  });

  it("reports a value that is invalid on its own once, without the rules across fields", () => {
    const zero = ResetRequestSchema.safeParse({ capture: 0, appBaud: 921600, baudSwitchAfter: 2 });
    expect(zero.error?.issues.map((issue) => issue.path.join("."))).toEqual(["capture"]);
    const flash = FlashOptionsSchema.safeParse({ capture: "0", appBaud: "921600", baudSwitchAfter: "2" });
    expect(flash.error?.issues.map((issue) => issue.path.join("."))).toEqual(["capture"]);
  });

  it("removes file parts by name, so a text field sent as a file fails instead of vanishing", () => {
    const form = multipartTextFields({ image: new Blob(["\x00"]), offset: new Blob(["0x10000"]) });
    expect(Object.keys(form)).toEqual(["offset"]);
    expect(FlashOptionsSchema.safeParse(form).success).toBe(false);
    expect(FLASH_FILE_FIELDS).toEqual(["image", "files"]);
  });

  it("drops repeated file parts too, so a build-directory upload passes", () => {
    const files = [new File(["{}"], "flasher_args.json"), new File(["x"], "app.bin")];
    const form = multipartTextFields({ board: "c6-a1b2c3", files, capture: "5" });
    expect(form).toEqual({ board: "c6-a1b2c3", capture: "5" });
    expect(FlashOptionsSchema.safeParse(form).success).toBe(true);
    expect(multipartTextFields({ empty: [] })).toEqual({ empty: [] });
  });

  it("keeps a repeated text field, so the strict flash options refuse it instead of losing the offset", () => {
    const form = multipartTextFields({ board: "c6-a1b2c3", offset: ["0x1000", "0x2000"], image: new Blob(["x"]) });
    expect(form).toEqual({ board: "c6-a1b2c3", offset: ["0x1000", "0x2000"] });
    expect(FlashOptionsSchema.safeParse(form).success).toBe(false);
  });

  it("names the image part and keeps file parts out of the flash options", () => {
    const image = new Blob(["\x00"]);
    const form = { [FLASH_IMAGE_FIELD]: image, offset: "0x10000", capture: "5" };
    expect(FLASH_IMAGE_FIELD).toBe("image");
    expect(FlashOptionsSchema.safeParse(form).success).toBe(false);
    expect(FlashOptionsSchema.parse(multipartTextFields(form))).toMatchObject({ offset: 0x10000, capture: 5 });
  });

  it("takes numbers as numbers in a JSON reset body", () => {
    expect(ResetRequestSchema.parse({ capture: 5, bootBaud: 74880 })).toMatchObject({ capture: 5, bootBaud: 74880 });
    expect(ResetRequestSchema.safeParse({ capture: true }).success).toBe(false);
    expect(ResetRequestSchema.safeParse({ bootBaud: [9600] }).success).toBe(false);
    expect(ResetRequestSchema.safeParse({ capture: "10" }).success).toBe(false);
  });

  it("takes only decimal strings in multipart and query numbers", () => {
    expect(FlashOptionsSchema.safeParse({ bootBaud: "0x10" }).success).toBe(false);
    expect(FlashOptionsSchema.safeParse({ capture: "1e3" }).success).toBe(false);
    expect(FlashOptionsSchema.safeParse({ capture: "" }).success).toBe(false);
    expect(FlashOptionsSchema.parse({ capture: "5", appBaud: "921600", baudSwitchAfter: "1.5" }).baudSwitchAfter).toBe(
      1.5,
    );
    expect(LogQuerySchema.safeParse({ limit: "0x10" }).success).toBe(false);
    expect(EventListQuerySchema.parse({}).limit).toBe(100);
    expect(EventListQuerySchema.safeParse({ limit: "1001" }).success).toBe(false);
  });

  it("coerces multipart flash fields and parses offsets", () => {
    const options = FlashOptionsSchema.parse({ offset: "0x10000", capture: "10" });
    expect(options.capture).toBe(10);
    expect(options.bootBaud).toBeUndefined();
    expect(captureSettings(options)?.bootBaud).toBe(115200);
    expect(options.offset).toBe(0x10000);
    expect(FlashOptionsSchema.parse({ offset: "65536" }).offset).toBe(65536);
    expect(FlashOptionsSchema.parse({ offset: "0xffffffff" }).offset).toBe(0xffffffff);
    expect(parseFlashOffset("0x8000")).toBe(0x8000);
    // esptool reads the prefix in either case.
    expect(parseFlashOffset("0X10000")).toBe(0x10000);
    expect(FlashOptionsSchema.parse({ offset: "0XaB00" }).offset).toBe(0xab00);
    expect(FlashOptionsSchema.safeParse({ offset: "-1" }).success).toBe(false);
    expect(FlashOptionsSchema.safeParse({ offset: "0x100000000" }).success).toBe(false);
    expect(FlashOptionsSchema.safeParse({ offset: "0xffffffffffffffffffff" }).success).toBe(false);
  });

  it("refuses a flash offset that is not one in parseFlashOffset, as invalid_request", () => {
    for (const bad of ["0x10000junk", "1e3", "0x", "", "-1", "0x100000000"]) {
      expect(() => parseFlashOffset(bad), bad).toThrow(BoardyardError);
    }
    try {
      parseFlashOffset("0x");
    } catch (error) {
      expect(error).toMatchObject({ code: "invalid_request", exitCode: 2, details: { offset: "0x" } });
    }
    expect(parseFlashOffset("0xFFFFFFFF")).toBe(0xffffffff);
  });

  it("says why a path cannot name a file of a build directory", () => {
    expect(normalizeBuildPath(".\\bootloader\\bootloader.bin")).toBe("bootloader/bootloader.bin");
    for (const path of ["app.bin", "bootloader/bootloader.bin", "a..b/app..bin"]) {
      expect(buildPathProblem(path), path).toBeNull();
    }
    for (const [path, problem] of [
      ["", "has no name"],
      ["app\0.bin", "contains a NUL byte"],
      ["/data/app.bin", "is an absolute path"],
      ["C:/app.bin", "is an absolute path"],
      ["../app.bin", "leaves the build directory with .."],
      ["build/../../app.bin", "leaves the build directory with .."],
    ] as const) {
      expect(buildPathProblem(path), path).toBe(problem);
    }
  });

  it("types JSON capture fields as numbers and multipart ones as strings", () => {
    expectTypeOf<z.input<typeof ResetRequestSchema>["capture"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<z.input<typeof ResetRequestSchema>["bootBaud"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<z.input<typeof FlashOptionsSchema>["capture"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<z.output<typeof FlashOptionsSchema>["capture"]>().toEqualTypeOf<number | undefined>();
  });
});

describe("LeaseSettingsUpdateSchema", () => {
  it("takes positive whole numbers for the known settings only", () => {
    const update = shared.LeaseSettingsUpdateSchema;
    expect(update.parse({})).toEqual({});
    expect(update.parse({ leaseLimitPerToken: 6 })).toEqual({ leaseLimitPerToken: 6 });
    for (const body of [{ ticketTtl: 0 }, { maxDuration: 1.5 }, { maxDuration: "60" }, { idleTimeout: 60 }]) {
      expect(update.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

it("writes a duration in the largest unit that divides it", () => {
  expect([0, 10, 90, 1800, 7200, 129_600, 604_800].map(durationText)).toEqual([
    "0s",
    "10s",
    "90s",
    "30m",
    "2h",
    "36h",
    "7d",
  ]);
});
