// The session log format v1 (plan U8, KTD7): segment headers, records and cursors, byte for byte, since files
// written by one server version are read by the next (docs/session-log-v1.md).

import { describe, expect, it } from "vitest";
import {
  comparePositions,
  decodeCursor,
  decodeRecords,
  decodeSegmentHeader,
  encodeCursor,
  encodeData,
  encodeMarker,
  encodeSegmentHeader,
  LOG_START,
  LogFormatError,
  RECORD_HEADER_BYTES,
  SEGMENT_HEADER_BYTES,
} from "../../src/serial/log-format.ts";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("segment header", () => {
  it("is 32 bytes: magic BYLG, version 1, seq, wall start and µs start, little-endian", () => {
    const bytes = encodeSegmentHeader({ seq: 2, startedAtMs: 1_795_000_000_000, startUs: 5_000_000 });
    expect(bytes.length).toBe(SEGMENT_HEADER_BYTES);
    expect(hex(bytes)).toBe("42594c47010000000200000000000000" + "005e56eea1010000" + "404b4c0000000000");
    expect(decodeSegmentHeader(bytes)).toEqual({ seq: 2, startedAtMs: 1_795_000_000_000, startUs: 5_000_000 });
  });

  it("refuses a file that is not a segment, or of another version", () => {
    const bytes = encodeSegmentHeader({ seq: 1, startedAtMs: 0, startUs: 0 });
    expect(() => decodeSegmentHeader(bytes.subarray(0, 10))).toThrow(LogFormatError);
    const wrongMagic = bytes.slice();
    wrongMagic[0] = 0x41;
    expect(() => decodeSegmentHeader(wrongMagic)).toThrow("not a session log segment");
    const nextVersion = bytes.slice();
    nextVersion[4] = 2;
    expect(() => decodeSegmentHeader(nextVersion)).toThrow("unsupported session log version 2");
  });
});

describe("records", () => {
  it("encodes data as type, kind 0, reserved, length, µs and the bytes", () => {
    const bytes = encodeData("rx", 1_000_001, Uint8Array.of(0x68, 0x69, 0x0a));
    expect(bytes.length).toBe(RECORD_HEADER_BYTES + 3);
    expect(hex(bytes)).toBe("01000000" + "03000000" + "41420f0000000000" + "68690a");
    expect(hex(encodeData("tx", 0, Uint8Array.of(0xff)))).toBe("02000000010000000000000000000000ff");
  });

  it("encodes a marker with its kind code and its detail as UTF-8", () => {
    expect(hex(encodeMarker("baud", 7, "921600"))).toBe(
      `03030000060000000700000000000000${hex(Buffer.from("921600"))}`,
    );
    expect(hex(encodeMarker("gap", 0))).toBe("03010000000000000000000000000000");
    const codes = (["gap", "reset", "baud", "interface_changed", "restart"] as const).map(
      (kind) => encodeMarker(kind, 0)[1],
    );
    expect(codes).toEqual([1, 2, 3, 4, 5]);
  });

  it("decodes records in order with their offsets, relative to the given base", () => {
    const records = Buffer.concat([
      encodeData("rx", 10, Buffer.from("boot\n")),
      encodeMarker("reset", 20, "normal"),
      encodeData("tx", 30, Buffer.from("x")),
      encodeMarker("gap", 40),
    ]);
    const decoded = [...decodeRecords(records, 32)];
    expect(decoded.map((r) => r.offset)).toEqual([32, 32 + 21, 32 + 21 + 22, 32 + 21 + 22 + 17]);
    expect(decoded.map((r) => r.record)).toEqual([
      { type: "data", dir: "rx", us: 10, data: Buffer.from("boot\n") },
      { type: "marker", kind: "reset", us: 20, detail: "normal" },
      { type: "data", dir: "tx", us: 30, data: Buffer.from("x") },
      { type: "marker", kind: "gap", us: 40, detail: null },
    ]);
  });

  it("stops before a record whose payload is not all written yet", () => {
    const whole = encodeData("rx", 1, Buffer.from("first"));
    const partial = encodeData("rx", 2, Buffer.from("second")).subarray(0, 20);
    expect([...decodeRecords(Buffer.concat([whole, partial]))]).toHaveLength(1);
    expect([...decodeRecords(whole.subarray(0, 10))]).toHaveLength(0);
  });

  it("skips record types and marker kinds it does not know, by their length", () => {
    const unknownType = encodeData("rx", 1, Buffer.from("??"));
    unknownType[0] = 9;
    const unknownMarker = encodeMarker("gap", 2, "later kind");
    unknownMarker[1] = 99;
    const known = encodeData("rx", 3, Buffer.from("ok"));
    const decoded = [...decodeRecords(Buffer.concat([unknownType, unknownMarker, known]))];
    expect(decoded.map((r) => r.record.us)).toEqual([3]);
  });

  it("throws when no record starts at the offset, as with a cursor into the middle of a record", () => {
    const bytes = Buffer.concat([encodeData("rx", 1, Buffer.from("hello world, a longer payload"))]);
    expect(() => [...decodeRecords(bytes.subarray(5), 5)]).toThrow(LogFormatError);
  });
});

describe("cursors", () => {
  it("are c_0 for the start, c_<seq>_<offset> for a record, and _<skip> inside one", () => {
    expect(encodeCursor(LOG_START)).toBe("c_0");
    expect(encodeCursor({ seq: 3, offset: 4096, skip: 0 })).toBe("c_3_4096");
    expect(encodeCursor({ seq: 3, offset: 4096, skip: 17 })).toBe("c_3_4096_17");
  });

  it("decode back to their position, and anything else to null", () => {
    for (const position of [LOG_START, { seq: 1, offset: 32, skip: 0 }, { seq: 12, offset: 99, skip: 5 }]) {
      expect(decodeCursor(encodeCursor(position))).toEqual({ position, holds: {} });
    }
    for (const bad of ["c_", "c_1", "c_01_32", "c_1_32_0", "c_x_1", "c_1_-1", "c_0_32", "12"]) {
      expect(decodeCursor(bad)).toBeNull();
    }
  });

  it("carry the starts of held-back lines after the position, rx before tx", () => {
    const position = { seq: 2, offset: 500, skip: 0 };
    const holds = { rx: { seq: 1, offset: 900, skip: 4 }, tx: { seq: 2, offset: 64, skip: 0 } };
    expect(encodeCursor(position, holds)).toBe("c_2_500-r1_900_4-t2_64");
    expect(encodeCursor(position, { tx: holds.tx })).toBe("c_2_500-t2_64");
    expect(decodeCursor("c_2_500-r1_900_4-t2_64")).toEqual({ position, holds });
    expect(decodeCursor("c_2_500-t2_64")).toEqual({ position, holds: { tx: holds.tx } });
    for (const bad of [
      "c_2_500-t2_64-r1_900",
      "c_2_500-r2_500",
      "c_2_500-r2_600",
      "c_2_500-x1_32",
      "c_2_500-r1_32-r1_40",
      "c_2_500-",
    ]) {
      expect(decodeCursor(bad), bad).toBeNull();
    }
  });

  it("order by segment, offset and skip", () => {
    const sorted = [
      { seq: 2, offset: 32, skip: 0 },
      { seq: 1, offset: 64, skip: 3 },
      { seq: 1, offset: 64, skip: 0 },
      { seq: 1, offset: 32, skip: 9 },
    ].sort(comparePositions);
    expect(sorted.map((p) => encodeCursor(p))).toEqual(["c_1_32_9", "c_1_64", "c_1_64_3", "c_2_32"]);
  });
});
