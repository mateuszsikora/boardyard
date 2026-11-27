import { describe, expect, it } from "vitest";
import {
  compareVersions,
  isClientSupported,
  isSemver,
  isServerCompatible,
  MIN_CLIENT_VERSION,
  supportedClientRange,
  VersionResponseSchema,
} from "../src/index.ts";

describe("compareVersions", () => {
  it.each([
    ["1.0.0", "1.0.0", 0],
    ["1.0.0", "2.0.0", -1],
    ["1.10.0", "1.9.0", 1],
    ["1.0.0-alpha", "1.0.0", -1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1],
    ["1.0.0-alpha.1", "1.0.0-alpha.beta", -1],
    ["1.0.0-beta.2", "1.0.0-beta.11", -1],
    ["1.0.0-rc.1", "1.0.0", -1],
    ["1.0.0+build.5", "1.0.0", 0],
  ] as const)("%s vs %s is %i", (a, b, expected) => {
    expect(compareVersions(a, b)).toBe(expected);
    expect(compareVersions(b, a)).toBe(-expected || 0);
  });

  it("compares numeric identifiers above 2^53 exactly", () => {
    expect(compareVersions("1.0.0-9007199254740993", "1.0.0-9007199254740992")).toBe(1);
    expect(compareVersions("9007199254740993.0.0", "9007199254740992.0.0")).toBe(1);
    expect(compareVersions("1.0.0-10", "1.0.0-9")).toBe(1);
  });

  it("throws on something that is not a version", () => {
    expect(() => compareVersions("v1", "1.0.0")).toThrow(TypeError);
  });

  it("follows the Semantic Versioning 2.0.0 grammar", () => {
    for (const valid of ["0.0.0", "1.0.0-0", "1.0.0-rc.1", "1.0.0-0a", "1.0.0-x-y.1", "1.0.0+build.5"]) {
      expect(isSemver(valid), valid).toBe(true);
    }
    for (const invalid of ["01.0.0", "1.0", "1.0.0-01", "1.0.0-", "1.0.0-a..b", "1.0.0+", "1.0.0+."]) {
      expect(isSemver(invalid), invalid).toBe(false);
    }
  });
});

describe("client range", () => {
  it("runs from MIN_CLIENT_VERSION to the server's own minor", () => {
    expect(supportedClientRange("0.4.2")).toEqual({ min: MIN_CLIENT_VERSION, below: "0.5.0-0" });
    expect(supportedClientRange("1.3.0", "1.2.0")).toEqual({ min: "1.2.0", below: "1.4.0-0" });
  });

  it("accepts clients inside the range and refuses the others", () => {
    const range = supportedClientRange("1.3.0", "1.2.0");
    expect(isClientSupported("1.2.0", range)).toBe(true);
    expect(isClientSupported("1.3.9", range)).toBe(true);
    expect(isClientSupported("1.1.9", range)).toBe(false);
    expect(isClientSupported("1.4.0", range)).toBe(false);
    expect(isClientSupported("2.0.0", range)).toBe(false);
  });

  it("refuses a client of a later minor than the server, its prereleases included", () => {
    const range = supportedClientRange("0.9.0");
    expect(isClientSupported("0.9.1", range)).toBe(true);
    expect(isClientSupported("0.10.0", range)).toBe(false);
    expect(isClientSupported("0.10.0-rc.1", range)).toBe(false);
    expect(isClientSupported("1.0.0-rc.1", range)).toBe(false);
  });

  it("refuses a client version that is not a semantic version, without throwing", () => {
    const range = supportedClientRange("0.9.0");
    expect(isSemver("dev")).toBe(false);
    expect(isClientSupported("dev", range)).toBe(false);
    expect(isClientSupported("", range)).toBe(false);
  });

  it("validates the GET /api/version response, including a server that also serves a newer API", () => {
    const response = { server: "0.1.0", apis: ["v1"], clients: supportedClientRange("0.1.0") };
    expect(VersionResponseSchema.parse(response)).toEqual(response);
    expect(VersionResponseSchema.parse({ ...response, apis: ["v1", "v2"] }).apis).toEqual(["v1", "v2"]);
    expect(VersionResponseSchema.safeParse({ ...response, apis: [] }).success).toBe(false);
  });

  it("checks that the server serves this client's API and version", () => {
    const response = { server: "0.1.0", apis: ["v1"], clients: supportedClientRange("0.1.0") };
    expect(isServerCompatible(response, "0.1.0")).toBe(true);
    expect(isServerCompatible({ ...response, apis: ["v2"] }, "0.1.0")).toBe(false);
    expect(isServerCompatible(response, "0.2.0")).toBe(false);
  });

  it("stops a release candidate server at its own release", () => {
    const range = supportedClientRange("0.4.0-rc.1");
    expect(range).toEqual({ min: MIN_CLIENT_VERSION, below: "0.4.0" });
    expect(isClientSupported("0.4.0-rc.1", range)).toBe(true);
    expect(isClientSupported("0.3.9", range)).toBe(true);
    expect(isClientSupported("0.4.0", range)).toBe(false);
  });

  it("refuses a min above the server's version, which would refuse the server's own client", () => {
    expect(() => supportedClientRange("0.3.2", "0.3.5")).toThrow(
      "Client range refuses this release: min 0.3.5 is above the server version 0.3.2; check MIN_CLIENT_VERSION.",
    );
    expect(() => supportedClientRange("0.3.2", "0.5.0")).toThrow(TypeError);
    expect(() => supportedClientRange("0.4.0-rc.1", "0.4.0-rc.2")).toThrow(TypeError);
    const own = supportedClientRange("0.3.2", "0.3.2");
    expect(own.min).toBe("0.3.2");
    expect(isClientSupported("0.3.2", own)).toBe(true);
  });

  it("never throws on a range that is not semantic, and refuses to build one", () => {
    expect(isClientSupported("0.3.2", { min: "0.3", below: "0.4.0-0" })).toBe(false);
    expect(() => supportedClientRange("0.3.2", "0.3")).toThrow(TypeError);
  });
});
