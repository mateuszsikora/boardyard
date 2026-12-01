// openSerialportTransport on a real pseudo-terminal: the wait between reads (READ_COALESCE_MS), reading at once
// while coalescing is off, and the drain, on close and before a rate change, of what arrived during the wait.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSerialportTransport } from "../../src/serial/serialport-transport.ts";
import type { SerialTransport } from "../../src/serial/transport.ts";

/** Long enough that a test sees the wait without racing it. */
const COALESCE_MS = 400;

// Opens a pty, prints the slave's name, then writes every line it reads on stdin (without the newline) to the master.
const KEEPER = `
import os, pty, sys, tty
master, slave = pty.openpty()
tty.setraw(slave)
print(os.ttyname(slave), flush=True)
for line in sys.stdin:
    os.write(master, line.rstrip("\\n").encode())
`;

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

async function setup() {
  const keeper = spawn("python3", ["-I", "-S", "-c", KEEPER]);
  const exited = once(keeper, "close");
  stops.push(async () => {
    keeper.stdin.end();
    await exited;
  });
  const path = (await createInterface({ input: keeper.stdout })[Symbol.asyncIterator]().next()).value as string;
  const received: string[] = [];
  const at: number[] = [];
  const closed: (Error | null)[] = [];
  const transport: SerialTransport = await openSerialportTransport(
    { path, baud: 115200 },
    {
      data: (chunk) => {
        received.push(Buffer.from(chunk).toString());
        at.push(performance.now());
      },
      closed: (error) => closed.push(error),
    },
    { coalesceMs: COALESCE_MS },
  );
  // Closed before the keeper (stops run in reverse), so the teardown is a normal close and not a lost device.
  stops.push(() => transport.close());
  const board = (text: string) => keeper.stdin.write(`${text}\n`);
  return { transport, received, at, closed, board };
}

describe.skipIf(process.platform === "win32")("openSerialportTransport", () => {
  it("waits after a read before the next one, and reads at once while coalescing is off", async () => {
    const { transport, received, at, board } = await setup();
    board("a");
    await vi.waitFor(() => expect(received).toEqual(["a"]));
    board("b");
    board("c");
    await vi.waitFor(() => expect(received.join("")).toBe("abc"), { timeout: 2000 });
    expect(received).toEqual(["a", "bc"]);
    expect((at[1] ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(COALESCE_MS - 5);

    // Off during the wait that follows "bc": the wait ends, and every later byte is read as it comes.
    board("d");
    transport.setReadCoalescing?.(false);
    await vi.waitFor(() => expect(received.join("")).toBe("abcd"), { timeout: COALESCE_MS / 2 });
    board("e");
    await vi.waitFor(() => expect(received.join("")).toBe("abcde"), { timeout: COALESCE_MS / 2 });
  });

  it("reads what arrived during the wait before it closes, then reports the close", async () => {
    const { transport, received, closed, board } = await setup();
    board("a");
    await vi.waitFor(() => expect(received).toEqual(["a"]));
    board("panic");
    await new Promise((resolve) => setTimeout(resolve, COALESCE_MS / 2));
    expect(received).toEqual(["a"]);
    await transport.close();
    expect(received).toEqual(["a", "panic"]);
    expect(closed).toEqual([null]);
  });

  it("reads what arrived during the wait before a rate change, which flushes the tty", async () => {
    const { transport, received, closed, board } = await setup();
    board("a");
    await vi.waitFor(() => expect(received).toEqual(["a"]));
    // esptool's SYNC answers: the first read takes one, the rest arrive during the wait, and pySerial sends the rate
    // again before esptool reads them.
    board("answers");
    await new Promise((resolve) => setTimeout(resolve, COALESCE_MS / 2));
    expect(received).toEqual(["a"]);
    await transport.setBaud(9600);
    expect(received).toEqual(["a", "answers"]);
    board("after");
    await vi.waitFor(() => expect(received.join("")).toBe("aanswersafter"), { timeout: 2000 });
    expect(closed).toEqual([]);
  });

  it("changes the rate while a read is pending, and reads on after it", async () => {
    const { transport, received, board } = await setup();
    // Nothing arrived yet, so the loop's first read is pending: there is nothing to read before the flush.
    await transport.setBaud(9600);
    board("a");
    await vi.waitFor(() => expect(received).toEqual(["a"]), { timeout: 2000 });
  });

  it("serializes two rate changes during a wait, and reads on after both", async () => {
    const { transport, received, closed, board } = await setup();
    board("a");
    await vi.waitFor(() => expect(received).toEqual(["a"]));
    board("b");
    await new Promise((resolve) => setTimeout(resolve, COALESCE_MS / 2));
    await Promise.all([transport.setBaud(9600), transport.setBaud(115200)]);
    expect(received).toEqual(["a", "b"]);
    board("c");
    await vi.waitFor(() => expect(received.join("")).toBe("abc"), { timeout: 2000 });
    expect(closed).toEqual([]);
  });

  it("delivers what arrived when it closes during a rate change, then reports the close", async () => {
    const { transport, received, closed, board } = await setup();
    board("a");
    await vi.waitFor(() => expect(received).toEqual(["a"]));
    board("b");
    await new Promise((resolve) => setTimeout(resolve, COALESCE_MS / 2));
    // The change may land before or after the close; a change after it fails, which is the caller's to log.
    const change = transport.setBaud(9600).catch(() => {});
    await transport.close();
    await change;
    expect(received).toEqual(["a", "b"]);
    expect(closed).toEqual([null]);
  });
});
