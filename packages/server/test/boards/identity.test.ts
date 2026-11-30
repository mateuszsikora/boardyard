import { BoardIdSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import {
  boardIdFor,
  descriptorFingerprint,
  isStrong,
  isUniqueSerial,
  normalizeMac,
  REENUMERATION_GRACE_MS,
  removalWaits,
  returningStatus,
  shortChip,
} from "../../src/boards/identity.ts";
import type { SerialDevice } from "../../src/devices/topology.ts";

const device = (overrides: Partial<SerialDevice> = {}): SerialDevice => ({
  key: "1-2.1.3:1.0/ttyUSB0#1.6/1a86:7523",
  slot: "1-2.1:3",
  hubPath: "1-2.1",
  port: 3,
  usbPath: "1-2.1.3",
  interfaceNumber: 0,
  interfaceType: "uart",
  vid: "1a86",
  pid: "7523",
  serial: null,
  product: null,
  manufacturer: null,
  driver: "ch341",
  tty: "/dev/ttyUSB0",
  busnum: 1,
  devnum: 6,
  ...overrides,
});

describe("board IDs", () => {
  it("uses the short chip and 6 hex digits of the fingerprint's hash, like c6-a1b2c3", () => {
    const id = boardIdFor("esp", "esp32c6", { kind: "mac", value: "7c:df:a1:00:00:01" });
    expect(id).toMatch(/^c6-[0-9a-f]{6}$/);
    expect(BoardIdSchema.parse(id)).toBe(id);
    expect(boardIdFor("esp", "esp32c6", { kind: "mac", value: "7c:df:a1:00:00:01" })).toBe(id);
    expect(boardIdFor("esp", "esp32c6", { kind: "mac", value: "7c:df:a1:00:00:02" })).not.toBe(id);
  });

  it("hashes another input for a later attempt, keeping the prefix", () => {
    const fingerprint = { kind: "mac", value: "7c:df:a1:00:00:01" } as const;
    const next = boardIdFor("esp", "esp32c6", fingerprint, 1);
    expect(next).toMatch(/^c6-[0-9a-f]{6}$/);
    expect(next).not.toBe(boardIdFor("esp", "esp32c6", fingerprint));
  });

  it("shortens ESP chips to esp32, s3, c3, c6, and names generic-serial boards serial", () => {
    expect(shortChip("esp", "esp32")).toBe("esp32");
    expect(shortChip("esp", "esp32s3")).toBe("s3");
    expect(shortChip("esp", "esp32c3")).toBe("c3");
    expect(shortChip("esp", "esp32c6")).toBe("c6");
    expect(shortChip("esp", "esp32h2")).toBe("h2");
    expect(shortChip("generic-serial", null)).toBe("serial");
    expect(shortChip("rp2040", null)).toBe("rp2040");
    expect(BoardIdSchema.safeParse(boardIdFor("generic-serial", null, { kind: "slot", value: "x" })).success).toBe(
      true,
    );
  });
});

describe("fingerprints", () => {
  it("treats missing, short, repeated and known junk serials as not unique", () => {
    for (const serial of [null, "", "01", "0001", "0000", "00000000", "FFFFFFFF", "1234567890", " 0001 "]) {
      expect(isUniqueSerial(serial), String(serial)).toBe(false);
    }
    for (const serial of ["A50285BI", "7C:DF:A1:00:00:01", "02A1B2C3"]) expect(isUniqueSerial(serial)).toBe(true);
  });

  it("normalizes MACs with or without separators and refuses anything else", () => {
    expect(normalizeMac("7C:DF:A1:E0:12:34")).toBe("7c:df:a1:e0:12:34");
    expect(normalizeMac("7cdfa1e01234")).toBe("7c:df:a1:e0:12:34");
    expect(normalizeMac("7C-DF-A1-E0-12-34")).toBe("7c:df:a1:e0:12:34");
    expect(normalizeMac("0001")).toBeNull();
    expect(normalizeMac(null)).toBeNull();
  });

  it("binds a device without a unique serial to its slot, and lets a unique serial roam", () => {
    const weak = descriptorFingerprint(device());
    expect(weak).toEqual({ kind: "slot", value: "1-2.1:3:1a86:7523" });
    expect(isStrong(weak)).toBe(false);
    expect(descriptorFingerprint(device({ slot: "1-2.1:4" }))).not.toEqual(weak);
    expect(descriptorFingerprint(device({ serial: "0001" }))).toEqual(weak);

    const strong = descriptorFingerprint(device({ vid: "0403", pid: "6001", serial: "A50285BI" }));
    expect(strong).toEqual({ kind: "usb-serial", value: "0403:6001:A50285BI" });
    expect(isStrong(strong)).toBe(true);
    expect(descriptorFingerprint(device({ vid: "0403", pid: "6001", serial: "A50285BI", slot: "1-2:2" }))).toEqual(
      strong,
    );
  });

  it("gives a second serial interface of one USB device a fingerprint of its own", () => {
    const first = descriptorFingerprint(device({ serial: "A50285BI" }));
    const second = descriptorFingerprint(device({ serial: "A50285BI", interfaceNumber: 2 }));
    expect(second).toEqual({ kind: "usb-serial", value: `${first.value}:2` });
  });
});

describe("identity rules", () => {
  it("waits 10 s for native USB of a leased board and for any interface under a driver operation", () => {
    expect(REENUMERATION_GRACE_MS).toBe(10_000);
    expect(removalWaits({ interfaceType: "usb-serial-jtag", leased: true, operation: false })).toBe(true);
    expect(removalWaits({ interfaceType: "usb-cdc", leased: true, operation: false })).toBe(true);
    expect(removalWaits({ interfaceType: "uart", leased: true, operation: false })).toBe(false);
    expect(removalWaits({ interfaceType: "usb-serial-jtag", leased: false, operation: false })).toBe(false);
    expect(removalWaits({ interfaceType: "uart", leased: false, operation: true })).toBe(true);
  });

  it("brings a board back free, unidentified, leased, or still tainted", () => {
    expect(returningStatus({ status: "offline", family: "esp", leased: false })).toBe("free");
    expect(returningStatus({ status: "probing", family: "esp", leased: false })).toBe("free");
    expect(returningStatus({ status: "offline", family: "generic-serial", leased: false })).toBe("unidentified");
    expect(returningStatus({ status: "offline", family: "esp", leased: true })).toBe("leased");
    expect(returningStatus({ status: "tainted", family: "esp", leased: true })).toBe("tainted");
  });
});
