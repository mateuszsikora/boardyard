// The Settings view's checks before it sends (plan U25, U27): each lease setting a whole number from 1 to its
// maximum, and the optional long-lease cap empty for no limit.

import { LEASE_SETTING_MAX } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { formatPowerVerdict } from "../src/lib/format.ts";
import { checkSetting, LEASE_FIELDS, LONG_LEASE_FIELDS } from "../src/routes/settings.tsx";

describe("checkSetting", () => {
  it("accepts a whole number from 1 to the setting's maximum", () => {
    expect(checkSetting("maxDuration", " 7200 ")).toEqual({ value: 7200 });
    expect(checkSetting("longLeaseMaxDuration", String(LEASE_SETTING_MAX.longLeaseMaxDuration))).toEqual({
      value: 2_592_000,
    });
    for (const text of ["", "0", "1.5", "abc", String(LEASE_SETTING_MAX.maxDuration + 1)]) {
      expect(checkSetting("maxDuration", text)).toEqual({ error: "A whole number from 1 to 604,800." });
    }
  });

  it("reads an empty optional field as null, no limit, and still bounds a value", () => {
    expect(checkSetting("longLeaseLimitPerChip", "  ", true)).toEqual({ value: null });
    expect(checkSetting("longLeaseLimitPerChip", "2", true)).toEqual({ value: 2 });
    expect(checkSetting("longLeaseLimitPerChip", "101", true)).toEqual({
      error: "A whole number from 1 to 100, or empty for no limit.",
    });
    // Not optional, empty is refused.
    expect(checkSetting("longLeaseLimitPerChip", "")).toEqual({ error: "A whole number from 1 to 100." });
  });

  it("makes only the long-lease cap optional", () => {
    expect([...LEASE_FIELDS, ...LONG_LEASE_FIELDS].filter((field) => field.optional).map((field) => field.key)).toEqual(
      ["longLeaseLimitPerChip"],
    );
  });
});

describe("formatPowerVerdict", () => {
  it("names each slot power verdict for the owner", () => {
    expect(formatPowerVerdict("unverified")).toBe("unverified");
    expect(formatPowerVerdict("none")).toBe("not available");
    expect(formatPowerVerdict("per-port")).toBe("per port");
    expect(formatPowerVerdict("ganged")).toBe("ganged");
  });
});
