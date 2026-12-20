import { ErrorBodySchema, LeaseSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { parseUntil, untilTime } from "../../src/args.ts";
import { type ByResult, by, DEFAULT_BOARDS, requestsTo, startFarm } from "../helpers.ts";

/** The JSON body of the lease request `by` sent. */
function leaseRequestBody(result: ByResult): Record<string, unknown> {
  const [request] = requestsTo(result, "POST", "/api/v1/leases");
  return JSON.parse(String(request?.body)) as Record<string, unknown>;
}

const HOUR_MS = 3_600_000;

describe("parseUntil", () => {
  it("reads a time with its zone as UTC, and durations from now, days included", () => {
    expect(parseUntil("2026-12-21T08:00:00Z")).toEqual({ at: "2026-12-21T08:00:00.000Z" });
    expect(parseUntil("2026-12-21T09:30:00+01:00")).toEqual({ at: "2026-12-21T08:30:00.000Z" });
    expect(parseUntil("2026-12-21T08:00Z")).toEqual({ at: "2026-12-21T08:00:00.000Z" });
    expect(parseUntil("2026-12-21T09:30+01:00")).toEqual({ at: "2026-12-21T08:30:00.000Z" });
    expect(parseUntil("2026-12-21T09:30:00+0100")).toEqual({ at: "2026-12-21T08:30:00.000Z" });
    expect(parseUntil("2026-12-21T08:00:00.250Z")).toEqual({ at: "2026-12-21T08:00:00.250Z" });
    expect(parseUntil("4h")).toEqual({ in: 4 * 3600 });
    expect(parseUntil("90m")).toEqual({ in: 90 * 60 });
    expect(parseUntil("2d")).toEqual({ in: 2 * 86_400 });
    expect(parseUntil("1.5d")).toEqual({ in: 1.5 * 86_400 });
  });

  it("refuses a time without a zone, a date alone, a day no calendar has, a duration past any date, and anything else", () => {
    for (const text of [
      "2026-12-21T08:00:00",
      "2026-12-21",
      "2026-02-30T08:00:00Z",
      "2026-12-21T08:00:00+01",
      "100000000d",
      "99999999999999999999s",
      "tomorrow",
      "4 hours",
      "-1h",
      "0800",
      "2026",
      "0",
      "",
    ]) {
      expect(parseUntil(text), text).toBeNull();
    }
  });

  it("counts a duration from now, rounded down to the second", () => {
    const now = Date.parse("2026-11-27T10:00:00.400Z");
    expect(untilTime({ in: 4 * 3600 }, now)).toBe("2026-11-27T14:00:00.000Z");
    expect(untilTime({ in: 7 * 86_400 }, Date.parse("2026-11-27T10:00:00.600Z"))).toBe("2026-12-04T10:00:00.000Z");
    expect(untilTime({ at: "2026-12-21T08:00:00.000Z" }, now)).toBe("2026-12-21T08:00:00.000Z");
  });
});

describe("by acquire --until", () => {
  it("takes a long lease that ends at a time given with its zone, and prints it with --json", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--until", "2026-11-28T12:00:00+01:00", "--json"]);
    expect(result.code).toBe(0);
    expect(leaseRequestBody(result)).toEqual({
      selector: { chip: "esp32c6" },
      mode: "long",
      until: "2026-11-28T11:00:00.000Z",
    });
    const lease = LeaseSchema.parse(JSON.parse(result.stdout));
    expect(lease).toMatchObject({
      mode: "long",
      until: "2026-11-28T11:00:00.000Z",
      idleTimeout: null,
      idleExpiresAt: null,
      hardExpiresAt: null,
    });
    expect(result.stderr).toContain(
      `Leased ${lease.items[0]?.board.id} (esp32c6 v0.2) as ${lease.id}; a long lease, ends at 2026-11-28T11:00:00.000Z unless released before.`,
    );
  });

  it("counts a duration from now, and prints only the lease ID without --json", async () => {
    const farm = await startFarm();
    const before = farm.clock.now().getTime();
    const result = await by(farm, ["acquire", "--chip", "esp32", "--until", "4h"]);
    const after = farm.clock.now().getTime();
    expect(result.code).toBe(0);
    const until = Date.parse(String(leaseRequestBody(result).until));
    expect(until).toBeGreaterThanOrEqual(before + 4 * HOUR_MS - 1000);
    expect(until).toBeLessThanOrEqual(after + 4 * HOUR_MS + 1000);
    const [lease] = await farm.leasesOf("alice");
    expect(result.stdout).toBe(`${lease?.id}\n`);
    expect(lease).toMatchObject({ mode: "long", until: new Date(until).toISOString() });

    const days = await by(farm, ["acquire", "--chip", "esp32", "--until", "2d", "--json"]);
    expect(days.code).toBe(0);
    const long = LeaseSchema.parse(JSON.parse(days.stdout));
    expect(Date.parse(String(long.until)) - farm.clock.now().getTime()).toBeGreaterThan(47 * HOUR_MS);
  });

  it("takes several boards in one long lease with --item", async () => {
    const farm = await startFarm();
    const result = await by(farm, [
      "acquire",
      "--item",
      "chip=esp32",
      "--item",
      "chip=esp32c6",
      "--until",
      "2026-11-28T10:00:00Z",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(leaseRequestBody(result)).toEqual({
      items: [{ chip: "esp32" }, { chip: "esp32c6" }],
      mode: "long",
      until: "2026-11-28T10:00:00.000Z",
    });
    const lease = LeaseSchema.parse(JSON.parse(result.stdout));
    expect(lease.mode).toBe("long");
    expect(lease.items.map((item) => item.board.chip)).toEqual(["esp32", "esp32c6"]);
  });

  it("passes the farm's refusal of a past time on, exit 2", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32", "--until", "2026-01-01T00:00:00Z"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("by: until must be in the future; the server's time is 2026-11-2");
    expect(await farm.leasesOf("alice")).toEqual([]);
  });

  it("passes the farm's refusal of a time past longLeaseMaxDuration on, with --json", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32", "--until", "8d", "--json"]);
    expect(result.code).toBe(2);
    const { error } = ErrorBodySchema.parse(JSON.parse(result.stdout));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("until may be at most 604800 s (longLeaseMaxDuration) after the lease started");
    expect(error.details).toMatchObject({ field: "until" });
    expect(await farm.leasesOf("alice")).toEqual([]);
  });

  it("gets 7d, the farm's default maximum, every time", async () => {
    const farm = await startFarm();
    // The farm's fake clock moves 200 ms at a time, so the tries start at different fractions of a second.
    for (let i = 0; i < 6; i++) {
      const result = await by(farm, ["acquire", "--chip", "esp32", "--until", "7d", "--json"]);
      expect(result.code, `try ${i}: ${result.stderr}`).toBe(0);
      await by(farm, ["release", LeaseSchema.parse(JSON.parse(result.stdout)).id]);
    }
  });

  it("exits 2 for a duration past any date, before sending anything", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32", "--until", "100000000d"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("by: --until takes an ISO 8601 time with its zone");
    expect(result.stderr).not.toContain("unexpected failure");
    expect(result.requests).toEqual([]);
  });

  it("exits 2 for a time it cannot read, before sending anything", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32", "--until", "2026-11-28T10:00:00"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      'by: --until takes an ISO 8601 time with its zone, such as 2026-12-21T08:00:00Z, or a duration from now, such as 4h or 2d, not "2026-11-28T10:00:00".',
    );
    expect(result.requests).toEqual([]);
  });

  it("is an option of acquire only: by run and by exec refuse it", async () => {
    const farm = await startFarm(DEFAULT_BOARDS);
    for (const command of [
      ["run", "--chip", "esp32", "--until", "4h", "app.bin"],
      ["exec", "--chip", "esp32", "--until", "4h", "--", "true"],
    ]) {
      const result = await by(farm, command);
      expect(result.code, command[0]).toBe(2);
      expect(result.stderr).toContain("--until");
    }
  });
});
