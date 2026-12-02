import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FAKE_UPTIME_MS, FakeClock, readBootId, systemClock } from "../../src/clock.ts";
import { Timers } from "../../src/leases/timers.ts";
import { tempDir } from "../db/helpers.ts";

function timers(clock = new FakeClock()) {
  const errors: [unknown, string][] = [];
  const fired: string[] = [];
  const t = new Timers(clock, (error, key) => errors.push([error, key]));
  const at = (key: string, ms: number, extra: () => void = () => {}) =>
    t.set(key, ms, () => {
      fired.push(`${key}@${clock.monotonic()}`);
      extra();
    });
  return { clock, t, errors, fired, at };
}

describe("FakeClock", () => {
  it("moves wall and monotonic time together and runs timeouts at their due time", () => {
    const clock = new FakeClock("2026-11-27T10:00:00Z");
    const seen: string[] = [];
    clock.setTimeout(() => seen.push(`b ${clock.monotonic()} ${clock.now().toISOString()}`), 2000);
    clock.setTimeout(() => seen.push(`a ${clock.monotonic()}`), 1000);
    const cleared = clock.setTimeout(() => seen.push("never"), 1500);
    clock.clearTimeout(cleared);
    clock.advance(5000);
    expect(seen).toEqual(["a 1000", "b 2000 2026-11-27T10:00:02.000Z"]);
    expect(clock.monotonic()).toBe(5000);
    expect(clock.now().toISOString()).toBe("2026-11-27T10:00:05.000Z");
    expect(() => clock.advance(-1)).toThrow(RangeError);
  });

  it("steps wall time alone, like NTP, without running timeouts", () => {
    const clock = new FakeClock("2026-11-27T10:00:00Z");
    let ran = false;
    clock.setTimeout(() => {
      ran = true;
    }, 1000);
    clock.setWall("2026-11-28T00:00:00Z");
    expect(ran).toBe(false);
    expect(clock.monotonic()).toBe(0);
    clock.advance(1000);
    expect(ran).toBe(true);
    expect(clock.now().toISOString()).toBe("2026-11-28T00:00:01.000Z");
  });

  it("keeps the boot and its kernel monotonic clock until a reboot starts both again", () => {
    const clock = new FakeClock();
    const boot = clock.bootId();
    expect(clock.kernelMonotonic()).toBe(FAKE_UPTIME_MS);
    clock.advance(1000);
    clock.setWall("2026-11-28T00:00:00Z");
    expect(clock.kernelMonotonic()).toBe(FAKE_UPTIME_MS + 1000);
    expect(clock.bootId()).toBe(boot);
    clock.reboot();
    expect(clock.bootId()).not.toBe(boot);
    expect(clock.kernelMonotonic()).toBe(FAKE_UPTIME_MS);
    expect(clock.monotonic()).toBe(1000);
    clock.advance(500);
    expect(clock.kernelMonotonic()).toBe(FAKE_UPTIME_MS + 500);
  });
});

describe("systemClock", () => {
  it("has a monotonic clock that does not go back, and timeouts that fire and can be cleared", async () => {
    const a = systemClock.monotonic();
    const fired = await new Promise<number>((resolve) =>
      systemClock.setTimeout(() => resolve(systemClock.monotonic()), 5),
    );
    expect(fired).toBeGreaterThanOrEqual(a);
    let cleared = false;
    const handle = systemClock.setTimeout(() => {
      cleared = true;
    }, 1);
    systemClock.clearTimeout(handle);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cleared).toBe(false);
  });

  it("reads the kernel's monotonic clock, which runs with the process's, and a stable boot ID", async () => {
    const kernel = systemClock.kernelMonotonic();
    const mono = systemClock.monotonic();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const kernelStep = systemClock.kernelMonotonic() - kernel;
    const monoStep = systemClock.monotonic() - mono;
    expect(kernelStep).toBeGreaterThanOrEqual(15);
    expect(Math.abs(kernelStep - monoStep)).toBeLessThan(5);
    // Linux has one; elsewhere (macOS) it is null.
    expect(systemClock.bootId()).toBe(systemClock.bootId());
    expect(systemClock.bootId()).toBe(readBootId());
  });

  it("reads a kernel monotonic clock that another process shares, as a restarted server needs", () => {
    const before = systemClock.kernelMonotonic();
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.hrtime.bigint()))"], {
      encoding: "utf8",
    });
    const after = systemClock.kernelMonotonic();
    expect(child.status).toBe(0);
    const theirs = Number(child.stdout) / 1e6;
    expect(theirs).toBeGreaterThanOrEqual(before);
    expect(theirs).toBeLessThanOrEqual(after);
  });

  it("reads the boot ID trimmed, and null when the file is missing or empty", () => {
    const dir = tempDir("boardyard-boot-id-");
    writeFileSync(join(dir, "boot_id"), "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0\n");
    writeFileSync(join(dir, "empty"), "\n");
    expect(readBootId(join(dir, "boot_id"))).toBe("0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0");
    expect(readBootId(join(dir, "empty"))).toBeNull();
    expect(readBootId(join(dir, "absent"))).toBeNull();
  });
});

describe("Timers", () => {
  it("runs deadlines in time order, ties in the order they were set, after a jump over several", () => {
    const { clock, at, fired } = timers();
    at("late", 300);
    at("first", 100);
    at("tie-a", 200);
    at("tie-b", 200);
    clock.advance(1000);
    expect(fired).toEqual(["first@100", "tie-a@200", "tie-b@200", "late@300"]);
  });

  it("replaces a key's deadline and clears it", () => {
    const { clock, t, at, fired } = timers();
    at("x", 100);
    at("x", 500);
    at("y", 200);
    t.clear("y");
    clock.advance(400);
    expect(fired).toEqual([]);
    expect(t.get("x")).toBe(500);
    clock.advance(100);
    expect(fired).toEqual(["x@500"]);
    expect(t.size).toBe(0);
  });

  it("runs a deadline a callback sets within the same step, and keeps one clock timeout armed", () => {
    const { clock, at, fired } = timers();
    at("a", 100, () => at("b", 150));
    clock.advance(200);
    expect(fired).toEqual(["a@100", "b@150"]);
    at("c", 1000);
    at("d", 2000);
    expect(clock.pending).toBe(1);
  });

  it("runs a deadline in the past at once", () => {
    const { clock, at, fired } = timers();
    clock.advance(1000);
    at("past", 10);
    clock.advance(0);
    expect(fired).toEqual(["past@1000"]);
  });

  it("reports a throwing callback and runs the others", () => {
    const { clock, t, errors, at, fired } = timers();
    t.set("bad", 100, () => {
      throw new Error("boom");
    });
    at("good", 100);
    clock.advance(100);
    expect(fired).toEqual(["good@100"]);
    expect(errors.map(([error, key]) => [String(error), key])).toEqual([["Error: boom", "bad"]]);
  });

  it("clears everything", () => {
    const { clock, t, at, fired } = timers();
    at("a", 100);
    at("b", 200);
    t.clearAll();
    clock.advance(1000);
    expect(fired).toEqual([]);
    expect(clock.pending).toBe(0);
  });
});
