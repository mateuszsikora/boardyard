import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { DriverError, withDeadline } from "../../src/drivers/contract.ts";

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("withDeadline", () => {
  it("passes the deadline and resolves with the driver's result", async () => {
    const clock = new FakeClock();
    clock.advance(500);
    let deadline = 0;
    const result = await withDeadline(clock, "probe", 1000, async (call) => {
      deadline = call.deadline;
      return 42;
    });
    expect(result).toBe(42);
    expect(deadline).toBe(1500);
    expect(clock.pending).toBe(0);
  });

  it("aborts the signal and rejects with timeout at the deadline, though the driver ignores the signal", async () => {
    const clock = new FakeClock();
    let signal: AbortSignal | undefined;
    const call = withDeadline(clock, "probe", 30_000, (c) => {
      signal = c.signal;
      return new Promise<never>(() => {});
    });
    const outcome = call.catch((error: unknown) => error);
    clock.advance(29_999);
    await flush();
    expect(signal?.aborted).toBe(false);
    clock.advance(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(DriverError);
    expect(error).toMatchObject({ kind: "timeout", operation: "probe", message: "probe did not finish within 30 s" });
    expect(signal?.aborted).toBe(true);
  });

  it("rejects with aborted when the caller's signal fires first, and clears the deadline", async () => {
    const clock = new FakeClock();
    const caller = new AbortController();
    const call = withDeadline(clock, "flash", 1000, () => new Promise<never>(() => {}), caller.signal);
    caller.abort();
    await expect(call).rejects.toMatchObject({ kind: "aborted", operation: "flash" });
    expect(clock.pending).toBe(0);
  });

  it("wraps a driver's own error as failed, and a synchronous throw too", async () => {
    const clock = new FakeClock();
    await expect(
      withDeadline(clock, "probe", 1000, async () => {
        throw new Error("esptool exited with 2");
      }),
    ).rejects.toMatchObject({ kind: "failed", message: "esptool exited with 2" });
    await expect(
      withDeadline(clock, "probe", 1000, () => {
        throw new Error("spawn failed");
      }),
    ).rejects.toMatchObject({ kind: "failed", message: "spawn failed" });
    expect(clock.pending).toBe(0);
  });
});
