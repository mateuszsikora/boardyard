// openSerialportTransport on a real pseudo-terminal: the wait between reads (READ_COALESCE_MS), reading at once
// while coalescing is off, the drain, on close and before a rate change, of what arrived during the wait, and
// reading on while the main thread is busy, and a process exiting by itself once its last tty hung up.

import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSerialportTransport, type SerialportTuning } from "../../src/serial/serialport-transport.ts";
import type { SerialTransport } from "../../src/serial/transport.ts";
import { lineHelperStandIn } from "./line-helper-stand-in.ts";

/** Long enough that a test sees the wait without racing it. */
const COALESCE_MS = 400;

// Opens a pty, prints the slave's name, then writes every line it reads on stdin (without the newline) to the master.
// `FLOOD <n>` writes n bytes instead, which blocks while nobody reads the slave, and then prints the wall time.
// `HANGUP` closes the master, which the transport sees as a lost tty.
const KEEPER = `
import os, pty, sys, time, tty
master, slave = pty.openpty()
tty.setraw(slave)
print(os.ttyname(slave), flush=True)
for line in sys.stdin:
    line = line.rstrip("\\n")
    if line.startswith("FLOOD "):
        data = b"x" * int(line.split()[1])
        while data:
            data = data[os.write(master, data):]
        print("flooded", time.time(), flush=True)
    elif line == "HANGUP":
        os.close(master)
    else:
        os.write(master, line.encode())
`;

/** Bindings whose `set` fails as on a tty that offers no break (`cdc_acm` on a CH9102). */
const refuseBreak = async () => {
  throw new Error("Error: Operation not supported, cannot set");
};

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

async function setup(coalesceMs = COALESCE_MS, tuning: Omit<SerialportTuning, "coalesceMs"> = {}) {
  const keeper = spawn("python3", ["-I", "-S", "-c", KEEPER]);
  const exited = once(keeper, "close");
  stops.push(async () => {
    keeper.stdin.end();
    await exited;
  });
  const lines = createInterface({ input: keeper.stdout })[Symbol.asyncIterator]();
  const path = (await lines.next()).value as string;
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
    { coalesceMs, ...tuning },
  );
  // Closed before the keeper (stops run in reverse), so the teardown is a normal close and not a lost device.
  stops.push(() => transport.close());
  const board = (text: string) => keeper.stdin.write(`${text}\n`);
  const keeperLine = async () => (await lines.next()).value as string;
  return { transport, received, at, closed, board, keeperLine };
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
    // The wait runs in the tty reader thread; the times here are when the chunks reached this thread, and on a busy
    // machine the first message can arrive late and the second at once. Half the wait still tells waiting from not
    // waiting, which takes a few milliseconds; "bc" in one chunk above shows the wait itself.
    expect((at[1] ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(COALESCE_MS / 2);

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

  it("reads on while the main thread is busy, so the board is not held up", async () => {
    const { received, board, keeperLine } = await setup(1);
    // More than a pty buffers: the keeper's write finishes only once the slave has been read.
    const bytes = 256 * 1024;
    board(`FLOOD ${bytes}`);
    const busyUntil = Date.now() + 2000;
    while (Date.now() < busyUntil) {
      // The main thread is busy, as during a large log read; the reader thread reads on.
    }
    const flooded = Number((await keeperLine()).split(" ")[1]) * 1000;
    expect(flooded).toBeLessThan(busyUntil);
    await vi.waitFor(() => expect(received.join("").length).toBe(bytes), { timeout: 5000 });
  });
  it("sets the lines through the helper once the bindings refuse the break, reads on, and ends it at close", async () => {
    const helper = lineHelperStandIn();
    let bindingCalls = 0;
    const { transport, received, closed, board } = await setup(COALESCE_MS, {
      bindingSet: () => {
        bindingCalls++;
        return refuseBreak();
      },
      python: helper.python,
    });
    await transport.setLines({ dtr: false, rts: false });
    await transport.setLines({ dtr: false, rts: true });
    expect(bindingCalls).toBe(1);
    expect(helper.received()).toEqual(["0 0", "0 1"]);
    board("a");
    await vi.waitFor(() => expect(received).toEqual(["a"]));
    await transport.close();
    expect(closed).toEqual([null]);
    expect(() => process.kill(helper.pid(), 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });

  it("starts the helper once for changes asked one after another without waiting, and keeps their order", async () => {
    const helper = lineHelperStandIn();
    const { transport } = await setup(COALESCE_MS, { bindingSet: refuseBreak, python: helper.python });
    await Promise.all([
      transport.setLines({ dtr: false, rts: true }),
      transport.setLines({ dtr: true, rts: false }),
      transport.setLines({ dtr: false, rts: false }),
    ]);
    expect(helper.starts()).toBe(1);
    expect(helper.received()).toEqual(["0 1", "1 0", "0 0"]);
  });

  it("starts the helper again when it died while the port stayed open", async () => {
    const helper = lineHelperStandIn();
    const { transport, closed } = await setup(COALESCE_MS, { bindingSet: refuseBreak, python: helper.python });
    await transport.setLines({ dtr: false, rts: false });
    process.kill(helper.pid(), "SIGKILL");
    await transport.setLines({ dtr: false, rts: true });
    expect(helper.starts()).toBe(2);
    expect(helper.received()).toEqual(["0 0", "0 1"]);
    expect(closed).toEqual([]);
  });

  it("ends the helper when the tty is lost, and reports the loss", async () => {
    const helper = lineHelperStandIn();
    const { transport, closed, board } = await setup(COALESCE_MS, { bindingSet: refuseBreak, python: helper.python });
    await transport.setLines({ dtr: false, rts: false });
    board("HANGUP");
    await vi.waitFor(() => expect(closed).toHaveLength(1), { timeout: 3000 });
    expect(closed[0]).toBeInstanceOf(Error);
    expect(() => process.kill(helper.pid(), 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });

  it("closes once when close() runs during a helper start that fails", async () => {
    const helper = lineHelperStandIn("ok", { failStart: true });
    const { transport, closed } = await setup(COALESCE_MS, { bindingSet: refuseBreak, python: helper.python });
    const change = transport.setLines({ dtr: false, rts: false }).then(
      () => "set",
      (error: Error) => error.message,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    await transport.close();
    expect(await change).toMatch(/^DTR and RTS cannot be set on /);
    expect(closed).toEqual([null]);
  });

  it("reports any other refusal of the bindings as it is, without the helper", async () => {
    const helper = lineHelperStandIn();
    const { transport, closed } = await setup(COALESCE_MS, {
      bindingSet: async () => {
        throw new Error("Error: Input/output error, cannot set");
      },
      python: helper.python,
    });
    await expect(transport.setLines({ dtr: false, rts: false })).rejects.toThrow(
      "Error: Input/output error, cannot set",
    );
    expect(helper.received()).toEqual([]);
    expect(closed).toEqual([]);
  });

  it("closes the port when the helper cannot start, and says why", async () => {
    const { transport, closed } = await setup(COALESCE_MS, {
      bindingSet: refuseBreak,
      python: "/nonexistent/python3",
    });
    await expect(transport.setLines({ dtr: false, rts: false })).rejects.toThrow(
      /^DTR and RTS cannot be set on \S+: its driver refuses the break ioctl the serial bindings send first \(Error: Operation not supported, cannot set\), and the helper that sets the lines without it failed: /,
    );
    await vi.waitFor(() => expect(closed).toEqual([null]));
  });

  it("lets the process exit by itself once its last tty hung up", async () => {
    // A process of its own, since this one keeps running: it opens a pty, the keeper closes the master (a hang-up),
    // and once the transport reported the lost tty nothing may keep the process alive, not the reader thread either.
    const transportUrl = new URL("../../src/serial/serialport-transport.ts", import.meta.url).href;
    const keeper = `
import os, pty, sys, tty
master, slave = pty.openpty()
tty.setraw(slave)
print(os.ttyname(slave), flush=True)
sys.stdin.readline()
os.close(master)
`;
    const child = `
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { openSerialportTransport } from ${JSON.stringify(transportUrl)};
const keeper = spawn("python3", ["-I", "-S", "-c", ${JSON.stringify(keeper)}], { stdio: ["pipe", "pipe", "inherit"] });
const path = (await createInterface({ input: keeper.stdout })[Symbol.asyncIterator]().next()).value;
await openSerialportTransport({ path, baud: 115200 }, {
  data: () => {},
  closed: (error) => console.log("closed:", error?.message ?? null),
});
keeper.stdin.end("hang up\\n");
`;
    // A file, not --eval: the reader thread inherits the process's flags, and --input-type would make it fail.
    const dir = mkdtempSync(join(tmpdir(), "tty-hangup-"));
    stops.push(async () => rmSync(dir, { recursive: true, force: true }));
    const script = join(dir, "child.mjs");
    writeFileSync(script, child);
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [script], { timeout: 8000 }, (error, out) => (error ? reject(error) : resolve(out)));
    });
    // Linux answers a read of a hung-up pty with EIO, macOS with the end of file.
    expect(stdout).toMatch(/^closed: (The tty hung up\.|EIO)/m);
  }, 15000);
});
