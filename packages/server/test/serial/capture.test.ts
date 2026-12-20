import type { CaptureSettings } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { type CapturePort, patternWatcher, recordWindow } from "../../src/serial/capture.ts";

/**
 * A port that keeps its baud changes, counts the callers holding it in low latency, and lets the test send board
 * bytes to its subscribers.
 */
function fakePort(refuse = false) {
  const listeners = new Set<(chunk: Uint8Array) => void>();
  const port = {
    baud: 9600,
    changes: [] as number[],
    lowLatencyHolds: 0,
    lowLatency() {
      port.lowLatencyHolds++;
      return () => {
        port.lowLatencyHolds--;
      };
    },
    setBaud(baud: number) {
      if (refuse) return false;
      port.baud = baud;
      port.changes.push(baud);
      return true;
    },
    subscribe(listener: (chunk: Uint8Array) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send(text: string) {
      for (const listener of listeners) listener(Buffer.from(text));
    },
    get subscribers() {
      return listeners.size;
    },
  };
  return port satisfies CapturePort & Record<string, unknown>;
}

const settings = (overrides: Partial<CaptureSettings> = {}): CaptureSettings => ({
  seconds: 10,
  format: "lines",
  bootBaud: 115200,
  baudSwitch: null,
  ...overrides,
});

/** Settles pending promise callbacks between clock steps. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("recordWindow", () => {
  it("sets the bootloader baud before the reset, reads without coalescing during the window, and ends it after the capture's seconds", async () => {
    const clock = new FakeClock();
    const port = fakePort();
    const order: string[] = [];
    let done = false;
    const window = recordWindow({
      port,
      clock,
      settings: settings(),
      signal: new AbortController().signal,
      reset: async () => {
        order.push(`reset at ${port.baud}`);
        return "c_at-reset";
      },
    }).then((from) => {
      done = true;
      return from;
    });
    await tick();
    expect(order).toEqual(["reset at 115200"]);
    expect(port.lowLatencyHolds).toBe(1);
    clock.advance(9_999);
    await tick();
    expect(done).toBe(false);
    clock.advance(1);
    expect(await window).toBe("c_at-reset");
    expect(port.changes).toEqual([115200]);
    expect(port.lowLatencyHolds).toBe(0);
  });

  it("switches to the application baud after a time, counted from the reset", async () => {
    const clock = new FakeClock();
    const port = fakePort();
    const window = recordWindow({
      port,
      clock,
      settings: settings({ seconds: 5, baudSwitch: { after: 1.5, appBaud: 921600 } }),
      signal: new AbortController().signal,
      reset: async () => "c_x",
    });
    await tick();
    clock.advance(1_499);
    await tick();
    expect(port.baud).toBe(115200);
    clock.advance(1);
    await tick();
    expect(port.baud).toBe(921600);
    clock.advance(3_500);
    await window;
    expect(port.changes).toEqual([115200, 921600]);
  });

  it("switches when the pattern appears, also split across chunks, and stops watching after the window", async () => {
    const clock = new FakeClock();
    const port = fakePort();
    const window = recordWindow({
      port,
      clock,
      settings: settings({ seconds: 2, baudSwitch: { pattern: "entry 0x", appBaud: 921600 } }),
      signal: new AbortController().signal,
      reset: async (begin) => {
        begin();
        port.send("boot: Loaded app\r\nent");
        return "c_x";
      },
    });
    await tick();
    expect(port.baud).toBe(115200);
    port.send("ry 0x40080000\r\n");
    expect(port.baud).toBe(921600);
    clock.advance(2_000);
    await window;
    expect(port.subscribers).toBe(0);
  });

  it("counts the window and watches for the pattern from the reset's begin, not from the old output before it", async () => {
    // A USB-Serial/JTAG reset lets the chip's old output through before its marker (#167): a pattern in it must
    // not switch the rate, and the wait for it must not shorten the window.
    const clock = new FakeClock();
    const port = fakePort();
    let done = false;
    const window = recordWindow({
      port,
      clock,
      settings: settings({ seconds: 2, baudSwitch: { pattern: "APP_READY", appBaud: 921600 } }),
      signal: new AbortController().signal,
      reset: async (begin) => {
        port.send("old: APP_READY\r\n");
        await new Promise<void>((resolve) => clock.setTimeout(resolve, 300));
        begin();
        return "c_x";
      },
    }).then(() => {
      done = true;
    });
    await tick();
    expect(port.baud).toBe(115200);
    clock.advance(300);
    await tick();
    expect(port.baud).toBe(115200);
    clock.advance(1_999);
    await tick();
    expect(done).toBe(false);
    port.send("APP_READY\r\n");
    expect(port.baud).toBe(921600);
    clock.advance(1);
    await window;
    expect(port.changes).toEqual([115200, 921600]);
  });

  it("rejects when the lease ends during the window, and reads coalesce again", async () => {
    const clock = new FakeClock();
    const ended = new AbortController();
    const port = fakePort();
    const window = recordWindow({
      port,
      clock,
      settings: settings(),
      signal: ended.signal,
      reset: async () => "c_x",
    });
    await tick();
    ended.abort(new Error("lease ended"));
    await expect(window).rejects.toThrow("lease ended");
    expect(port.lowLatencyHolds).toBe(0);
  });

  it("puts the port back at its rate when the reset fails", async () => {
    const port = fakePort();
    const window = recordWindow({
      port,
      clock: new FakeClock(),
      settings: settings(),
      signal: new AbortController().signal,
      reset: async () => {
        throw new Error("the port of c6-000001 is not open");
      },
    });
    await expect(window).rejects.toThrow("is not open");
    expect(port.changes).toEqual([115200, 9600]);
    expect(port.lowLatencyHolds).toBe(0);
  });

  it("fails when the port refuses the baud rate", async () => {
    const window = recordWindow({
      port: fakePort(true),
      clock: new FakeClock(),
      settings: settings(),
      signal: new AbortController().signal,
      reset: async () => "c_x",
    });
    await expect(window).rejects.toThrow("the port refused the baud rate 115200");
  });
});

describe("patternWatcher", () => {
  it("matches the pattern as UTF-8 bytes once", () => {
    let found = 0;
    const watch = patternWatcher("Grüße", () => found++);
    const bytes = Buffer.from("xx Grüße yy Grüße");
    watch(bytes.subarray(0, 5));
    watch(bytes.subarray(5));
    expect(found).toBe(1);
  });
});
