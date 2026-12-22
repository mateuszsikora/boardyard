// The logical port (plan U8, R12, KTD9): fan-out, recording, baud and line changes, re-enumeration by USB path,
// and lending the port to a driver operation, against fake transports.

import type { LogEntry, LogRead } from "@boardyard/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import { readLog } from "../../src/serial/log-reader.ts";
import { openSessionLog } from "../../src/serial/log-writer.ts";
import {
  BACKLOG_MAX_MS,
  BACKLOG_QUIET_MS,
  BACKLOG_WINDOW_MS,
  DEFAULT_BAUD,
  LEAVE_POLL_MS,
  LEAVE_WAIT_MS,
  LogicalPort,
  MAX_PENDING_WRITE_BYTES,
  type PortDevice,
  SerialQueueFull,
  UsbDeviceReset,
} from "../../src/serial/logical-port.ts";
import { MemorySegmentIndex } from "../../src/serial/segment-index.ts";
import type { LineState, TransportOpener } from "../../src/serial/transport.ts";
import { tempDir } from "../db/helpers.ts";
import { MemoryLogger } from "../helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
const BOARD = "c6-a1b2c3";
const JTAG: PortDevice = {
  tty: "/dev/ttyACM0",
  usbPath: "1-2.1.3",
  interfaceNumber: 0,
  interfaceType: "usb-serial-jtag",
};

async function setup(
  device: PortDevice = JTAG,
  {
    open,
    usbReset,
    ...logOptions
  }: {
    open?: TransportOpener;
    usbReset?: (device: PortDevice, transports: FakeTransports) => Promise<boolean>;
    segmentBytes?: number;
  } = {},
) {
  const transports = new FakeTransports();
  const logger = new MemoryLogger();
  const dataDir = tempDir("boardyard-port-");
  const index = new MemorySegmentIndex();
  const clock = new FakeClock();
  const errors: unknown[] = [];
  const log = await openSessionLog({
    dataDir,
    index,
    clock,
    leaseId: "l_1",
    boardId: BOARD,
    runId: "run",
    ...logOptions,
    onError: (error) => errors.push(error),
  });
  cleanup.push(() => log.close());
  const port = await LogicalPort.open(
    {
      boardId: BOARD,
      open: open ?? transports.open,
      logger,
      now: () => clock.monotonic(),
      ...(usbReset && { usbReset: (device) => usbReset(device, transports) }),
    },
    device,
  );
  cleanup.push(() => port.close());
  port.record(log);
  const read = async (format: "raw" | "lines", since?: string): Promise<LogRead> => {
    await log.flush();
    return readLog({ dataDir, index, leaseId: "l_1", boardId: BOARD, format, since });
  };
  return { transports, logger, port, log, clock, read, index, errors };
}

const text = (s: string) => new TextEncoder().encode(s);
const raw = (read: LogRead) => (read.format === "raw" ? Buffer.from(read.data, "base64").toString() : "");
const entries = (read: LogRead): string[] =>
  (read.format === "lines" ? read.entries : []).map((e: LogEntry) =>
    e.kind === "line" ? `${e.dir}:${e.text}` : `[${e.marker}${e.detail === undefined ? "" : ` ${e.detail}`}]`,
  );

describe("LogicalPort", () => {
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
  });

  it("keeps delivering reads across a failed index insert and records the gap before later bytes", async () => {
    const { transports, port, index, read, errors } = await setup(JTAG, { segmentBytes: 52 });
    const received: string[] = [];
    port.subscribe((data) => received.push(Buffer.from(data).toString()));
    const error = new Error("SQLITE_BUSY");
    vi.spyOn(index, "add").mockImplementationOnce(() => {
      throw error;
    });
    for (const chunk of ["abcd", "efgh", "ok\n"]) transports.emit("/dev/ttyACM0", chunk);
    expect(received).toEqual(["abcd", "efgh", "ok\n"]);
    expect(port.state).toBe("open");
    expect(transports.calls.filter((call) => call.op === "close")).toEqual([]);
    expect(errors).toEqual([error]);
    expect(raw(await read("raw"))).toBe("abcdok\n");
    expect(entries(await read("lines"))).toEqual([
      "rx:abcd",
      "[gap segment index unavailable; 20 encoded bytes were lost]",
      "rx:ok",
    ]);
  });

  it("opens the device at 115200 and fans board bytes out to every subscriber and the log", async () => {
    const { transports, port, read } = await setup();
    expect(transports.calls).toEqual([{ path: "/dev/ttyACM0", op: "open", baud: DEFAULT_BAUD }]);
    expect(port.state).toBe("open");
    const a: string[] = [];
    const b: string[] = [];
    port.subscribe((chunk) => a.push(Buffer.from(chunk).toString()));
    const unsubscribe = port.subscribe((chunk) => b.push(Buffer.from(chunk).toString()));
    transports.emit("/dev/ttyACM0", "hello\n");
    unsubscribe();
    transports.emit("/dev/ttyACM0", "world\n");
    expect(a).toEqual(["hello\n", "world\n"]);
    expect(b).toEqual(["hello\n"]);
    expect(raw(await read("raw"))).toBe("hello\nworld\n");
  });

  it("records without any subscriber, and keeps going when a subscriber throws", async () => {
    const { transports, port, logger, read } = await setup();
    port.subscribe(() => {
      throw new Error("broken preview");
    });
    transports.emit("/dev/ttyACM0", "one\n");
    transports.emit("/dev/ttyACM0", "two\n");
    expect(entries(await read("lines"))).toEqual(["rx:one", "rx:two"]);
    expect(logger.lines.filter((l) => l.level === "error").map((l) => l.message)).toEqual([
      `serial ${BOARD}: a subscriber failed:`,
      `serial ${BOARD}: a subscriber failed:`,
    ]);
  });

  it("delivers the chunk to subscribers when the recorder throws", async () => {
    const { transports, port, logger, log } = await setup();
    const listener = vi.fn();
    port.subscribe(listener);
    vi.spyOn(log, "write").mockImplementationOnce(() => {
      throw new Error("recorder failed");
    });
    transports.emit(JTAG.tty, "abcd");
    expect(listener).toHaveBeenCalledWith(text("abcd"));
    expect(logger.lines.at(-1)?.message).toBe(`serial ${BOARD}: recording received bytes failed:`);
  });

  it("writes agent bytes in order and records them as tx", async () => {
    const { transports, port, read } = await setup();
    const buffer = Buffer.from("AT\r\n");
    expect(port.write(buffer)).toBe(true);
    buffer.fill(0);
    expect(port.write(text("ATI\r\n"))).toBe(true);
    await port.settled();
    expect(Buffer.from(transports.written("/dev/ttyACM0")).toString()).toBe("AT\r\nATI\r\n");
    expect(entries(await read("lines"))).toEqual(["tx:AT", "tx:ATI"]);
  });

  it.each([1, 2, 3] as const)("bounds pending writes and purges direction %i in order", async (direction) => {
    const transports = new FakeTransports();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const { port } = await setup(JTAG, {
      open: async (options, handlers) => {
        const transport = await transports.open(options, handlers);
        const write = transport.write.bind(transport);
        vi.spyOn(transport, "write").mockImplementationOnce(async (bytes, signal) => {
          started.resolve();
          const cancelled = Promise.withResolvers<void>();
          signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
          await Promise.race([gate.promise, cancelled.promise]);
          if (!signal?.aborted) await write(bytes);
        });
        return transport;
      },
    });
    port.write(text("a"));
    await started.promise;
    try {
      port.write(text("b"));
      expect(() => port.write(new Uint8Array(MAX_PENDING_WRITE_BYTES))).toThrow(SerialQueueFull);
      const purged = port.purge(direction);
      port.write(text("c"));
      // The UART stays stalled until the purge has completed.
      await expect(purged).resolves.toBe(true);
      gate.resolve();
      await port.settled();
      expect(Buffer.from(transports.written(JTAG.tty)).toString()).toBe(direction === 1 ? "abc" : "c");
      expect(transports.calls).toContainEqual({ op: "purge", path: JTAG.tty, direction });
    } finally {
      gate.resolve();
    }
  });

  it("succeeds a purge without a tty while an operation holds the port or the device is gone, not after close", async () => {
    const { transports, port } = await setup();
    const purges = () => transports.calls.filter((call) => call.op === "purge");
    await port.yieldTo(async () => {
      for (const direction of [1, 2, 3] as const) await expect(port.purge(direction)).resolves.toBe(true);
    });
    port.deviceRemoved(JTAG);
    expect(port.state).toBe("gone");
    await expect(port.purge(1)).resolves.toBe(true);
    expect(purges()).toEqual([]);
    await port.deviceAdded(JTAG);
    await expect(port.purge(1)).resolves.toBe(true);
    expect(purges()).toEqual([{ op: "purge", path: JTAG.tty, direction: 1 }]);
    await port.close();
    await expect(port.purge(1)).resolves.toBe(false);
  });

  it("cancels queued writes without flushing the tty for a transmit purge with tty false", async () => {
    const transports = new FakeTransports();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const { port } = await setup(JTAG, {
      open: async (options, handlers) => {
        const transport = await transports.open(options, handlers);
        const write = transport.write.bind(transport);
        vi.spyOn(transport, "write").mockImplementationOnce(async (bytes, signal) => {
          started.resolve();
          const cancelled = Promise.withResolvers<void>();
          signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
          await Promise.race([gate.promise, cancelled.promise]);
          if (!signal?.aborted) await write(bytes);
        });
        return transport;
      },
    });
    port.write(text("a"));
    await started.promise;
    port.write(text("b"));
    await expect(port.purge(1, false)).resolves.toBe(true);
    await expect(port.purge(2, false)).resolves.toBe(true);
    port.write(text("c"));
    gate.resolve();
    await port.settled();
    expect(Buffer.from(transports.written(JTAG.tty)).toString()).toBe("c");
    expect(transports.calls.filter((call) => call.op === "purge")).toEqual([]);
  });

  it("logs the baud transition between the same writes as the transport", async () => {
    const { port, transports, read } = await setup();
    port.write(text("old\n"));
    port.setBaud(1200);
    port.write(text("new\n"));
    await port.settled();
    expect(
      transports.calls
        .slice(1)
        .map((call) => (call.op === "write" ? Buffer.from(call.data).toString().trim() : call.op)),
    ).toEqual(["old", "baud", "new"]);
    expect(entries(await read("lines"))).toEqual(["tx:old", "[baud 1200]", "tx:new"]);
  });

  it("resets with the lines on the open port, holds writes made meanwhile and leaves the tty to purges", async () => {
    const { transports, port, read } = await setup({ ...JTAG, interfaceType: "uart" });
    const step = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const pulse = port.pulse(
      [
        { dtr: false, rts: true, ms: 100 },
        { dtr: false, rts: false, ms: 0 },
      ],
      async () => {
        waiting.resolve();
        await step.promise;
      },
      "run",
    );
    await waiting.promise;
    expect(port.write(text("SYNC\r\n"))).toBe(true);
    // The ROM prints its banner during the sequence: a receive purge must not flush it from the tty.
    await expect(port.purge(1)).resolves.toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(transports.written("/dev/ttyACM0")).toHaveLength(0);
    step.resolve();
    await pulse;
    await port.settled();
    expect(transports.calls.some((call) => call.op === "purge")).toBe(false);
    await expect(port.purge(1)).resolves.toBe(true);
    expect(transports.calls.at(-1)).toEqual({ path: "/dev/ttyACM0", op: "purge", direction: 1 });
    expect(transports.calls.slice(1, 4).map((call) => (call.op === "lines" ? call.lines : call.op))).toEqual([
      { dtr: false, rts: true },
      { dtr: false, rts: false },
      "write",
    ]);
    expect(port.state).toBe("open");
    expect(entries(await read("lines"))).toEqual(["[reset run]", "tx:SYNC"]);
  });

  it("counts a USB-Serial/JTAG reset done when the device leaves after its first step, and follows it back", async () => {
    // Firmware with its own USB stack takes the bus once the chip restarts (#167); a UART bridge that goes away
    // mid-sequence is a failed reset.
    const steps = [
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ];
    for (const interfaceType of ["usb-serial-jtag", "uart"] as const) {
      const { transports, port, read } = await setup({ ...JTAG, interfaceType });
      const stop = transports.listen((call) => {
        if (call.op === "lines" && call.lines.rts) transports.lose(JTAG.tty);
      });
      const pulse = port.pulse(steps, async () => undefined, "run");
      if (interfaceType === "uart") {
        await expect(pulse).rejects.toThrow(`the port of ${BOARD} closed during the reset`);
        stop();
        continue;
      }
      await pulse;
      stop();
      expect(port.state).toBe("gone");
      const back = { ...JTAG, tty: "/dev/ttyACM1" };
      await port.deviceAdded(back);
      transports.emit(back.tty, "ESP-ROM:esp32c3-api1-20210207\r\n");
      expect(port.state).toBe("open");
      expect(entries(await read("lines"))).toEqual([
        "[reset run]",
        "[interface_changed /dev/ttyACM0 disconnected]",
        "[interface_changed /dev/ttyACM1 (usb-serial-jtag)]",
        "rx:ESP-ROM:esp32c3-api1-20210207",
      ]);
    }
  });

  it("lets the old firmware's output through before a USB-Serial/JTAG reset's marker", async () => {
    // The chip keeps what its firmware printed while no host read the port (#167): an ESP32-C6 hands it over just
    // after the open, an ESP32-C3 at the next change of the lines. A reset sent right after the lease's port opened
    // put it in the reset's capture.
    const steps = [
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ];
    const released = { dtr: false, rts: false };
    const cases = [
      { name: "c6", jtag: true, age: 0, heard: false, on: "wait", sends: 1, waits: [50, 50, 200, 200] },
      { name: "c3", jtag: true, age: 0, heard: false, on: "release", sends: 1, waits: [50, 200, 200] },
      { name: "none", jtag: true, age: 0, heard: false, on: "wait", sends: 0, waits: [50, 200, 200] },
      { name: "uart", jtag: false, age: 0, heard: false, on: "wait", sends: 1, waits: [200, 200] },
      // Open long, and the firmware wrote since the open: that write handed the backlog over, so no release.
      {
        name: "open long",
        jtag: true,
        age: BACKLOG_WINDOW_MS,
        heard: true,
        on: "wait",
        sends: 0,
        waits: [50, 200, 200],
      },
      // The same, with a line still in transit over USB when the reset is asked for (#193): the port has been quiet
      // for long, so only a wait counted from the reset, not from the last byte, lets it in before the marker.
      {
        name: "open long, in transit",
        jtag: true,
        age: BACKLOG_WINDOW_MS,
        heard: true,
        on: "wait",
        sends: 1,
        waits: [50, 50, 200, 200],
      },
      {
        name: "open long, never quiet",
        jtag: true,
        age: BACKLOG_WINDOW_MS,
        heard: true,
        on: "wait",
        sends: 99,
        waits: [...Array(10).fill(50), 200, 200],
      },
      // Open long, but silent since the open: an ESP32-C3's backlog is still in the chip.
      {
        name: "silent long",
        jtag: true,
        age: BACKLOG_WINDOW_MS,
        heard: false,
        on: "release",
        sends: 1,
        waits: [50, 200, 200],
      },
      {
        name: "never quiet",
        jtag: true,
        age: 0,
        heard: false,
        on: "wait",
        sends: 99,
        waits: [...Array(10).fill(50), 200, 200],
      },
    ] as const;
    expect([BACKLOG_WINDOW_MS, BACKLOG_QUIET_MS, BACKLOG_MAX_MS]).toEqual([2000, 50, 500]);
    for (const c of cases) {
      const { transports, port, clock, read } = await setup({
        ...JTAG,
        interfaceType: c.jtag ? "usb-serial-jtag" : "uart",
      });
      if (c.heard) transports.emit(JTAG.tty, "uptime=756\r\n");
      clock.advance(c.age);
      const waits: number[] = [];
      let sent = 0;
      const send = () => transports.emit(JTAG.tty, `uptime=${757 + sent++}\r\n`);
      const stop = transports.listen((call) => {
        if (c.on === "release" && call.op === "lines" && sent < c.sends) send();
      });
      const wait = async (ms: number) => {
        waits.push(ms);
        clock.advance(ms);
        if (c.on === "wait" && sent < c.sends && waits.length <= 10) send();
      };
      let begun = -1;
      const at = await port.pulse(steps, wait, "run", () => {
        begun = waits.length;
      });
      stop();
      // A capture's window begins after the backlog, right before the marker.
      expect({ name: c.name, begun }).toEqual({ name: c.name, begun: c.waits.length - steps.length });
      const expected = (c.heard ? 1 : 0) + (c.jtag ? Math.min(c.sends, 10) : 0);
      // Released first on a USB-Serial/JTAG port just opened or silent since, then the reset's own steps.
      const lines = transports.calls.flatMap((call) => (call.op === "lines" ? [call.lines] : []));
      const release = !c.jtag || c.heard ? [] : [released];
      expect({ name: c.name, waits, lines }).toEqual({
        name: c.name,
        waits: c.waits,
        lines: [...release, ...steps.map(({ dtr, rts }) => ({ dtr, rts }))],
      });
      // What came before the marker was waited for; on UART it comes during the steps, after it. The reset's
      // position is the marker's, so a capture from it holds none of the backlog.
      const all = entries(await read("lines"));
      expect({ name: c.name, before: all.indexOf("[reset run]") }).toEqual({ name: c.name, before: expected });
      expect(at).not.toBeNull();
      expect(entries(await read("lines", at ?? undefined))[0]).toBe("[reset run]");
    }
  });

  it("fails a USB-Serial/JTAG reset at once when the backlog's release or the first step is refused", async () => {
    // Before the first step the chip has not restarted, so a refused change is a failed reset, not a device that left.
    const steps = [
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ];
    for (const refused of ["release", "first step"] as const) {
      const transports = new FakeTransports();
      const open: TransportOpener = async (options, handlers) => {
        const transport = await transports.open(options, handlers);
        vi.spyOn(transport, "setLines").mockRejectedValue(new Error("TIOCMSET failed: Input/output error."));
        return transport;
      };
      const { port, clock, read } = await setup(JTAG, { open });
      if (refused === "first step") {
        // Open long enough, and heard since, that the reset releases nothing before its first step.
        transports.emit(JTAG.tty, "uptime=756\r\n");
        clock.advance(BACKLOG_WINDOW_MS);
      }
      const waits: number[] = [];
      let begun = false;
      const pulse = port.pulse(
        steps,
        async (ms) => {
          waits.push(ms);
          clock.advance(ms);
        },
        "run",
        () => {
          begun = true;
        },
      );
      await expect(pulse).rejects.toThrow("TIOCMSET failed: Input/output error.");
      // The only wait is the one for quiet before the marker; none follows the refusal.
      const quiet = refused === "first step" ? [BACKLOG_QUIET_MS] : [];
      expect({ refused, waits, begun }).toEqual({ refused, waits: quiet, begun: refused === "first step" });
      expect(port.state).toBe("open");
      expect(entries(await read("lines")).includes("[reset run]")).toBe(refused === "first step");
    }
  });

  it("records no reset when a USB-Serial/JTAG device leaves during the wait before the marker", async () => {
    const { transports, port, clock, read } = await setup();
    transports.emit(JTAG.tty, "uptime=756\r\n");
    clock.advance(BACKLOG_WINDOW_MS);
    let begun = false;
    const pulse = port.pulse(
      [{ dtr: false, rts: true, ms: 200 }],
      async (ms) => {
        clock.advance(ms);
        transports.lose(JTAG.tty);
      },
      "run",
      () => {
        begun = true;
      },
    );
    await expect(pulse).rejects.toThrow(`the port of ${BOARD} closed during the reset`);
    expect(begun).toBe(false);
    expect(transports.calls.some((call) => call.op === "lines")).toBe(false);
    expect(entries(await read("lines"))).toEqual(["rx:uptime=756", "[interface_changed /dev/ttyACM0 disconnected]"]);
  });

  it("fails a reset queued behind another when the device left before its turn", async () => {
    // Both wait for the backlog of a port just opened; the device leaves while the first one waits.
    const steps = [
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ];
    const { transports, port } = await setup();
    const gate = Promise.withResolvers<void>();
    const first = port.pulse(steps, () => gate.promise, "run");
    const second = port.pulse(steps, async () => undefined, "run");
    first.catch(() => {});
    second.catch(() => {});
    await vi.waitFor(() => expect(transports.calls.some((call) => call.op === "lines")).toBe(true));
    transports.lose(JTAG.tty);
    gate.resolve();
    // Neither reaches the transport that is gone, so both say what happened, not that the tty is closed.
    await expect(first).rejects.toThrow(`the port of ${BOARD} closed during the reset`);
    await expect(second).rejects.toThrow(`the port of ${BOARD} closed during the reset`);
  });

  it("keeps no lines from a USB-Serial/JTAG reset, so a usb-cdc device in its place gets none", async () => {
    // The lines of usb-cdc belong to the firmware: Arduino's USB CDC sends nothing while DTR is low.
    const transports = new FakeTransports();
    const settings: unknown[] = [];
    const openLines = (device: PortDevice) => (device.interfaceType === "uart" ? { dtr: false, rts: false } : null);
    const port = await LogicalPort.open(
      { boardId: BOARD, open: transports.open, openLines, onSettings: (change) => settings.push(change) },
      JTAG,
    );
    cleanup.push(() => port.close());
    const steps = [
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ];
    await port.pulse(steps, async () => undefined, "run");
    const stop = transports.listen((call) => {
      if (call.op === "lines" && call.lines.rts) transports.lose(JTAG.tty);
    });
    await port.pulse(steps, async () => undefined, "run");
    stop();
    const cdc: PortDevice = { ...JTAG, tty: "/dev/ttyACM1", interfaceType: "usb-cdc" };
    await port.deviceAdded(cdc, JTAG);
    await port.settled();
    expect(port.state).toBe("open");
    expect(transports.calls.filter((call) => call.path === cdc.tty && call.op === "lines")).toEqual([]);
    expect(settings).toEqual([]);
  });

  it("waits for the loss a USB-Serial/JTAG line change failed on before it counts the reset as failed", async () => {
    // A tty whose device left refuses TIOCMSET at once; the reader reports the loss a moment later.
    const steps = [
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ];
    for (const comes of [true, false]) {
      const transports = new FakeTransports();
      const open: TransportOpener = async (options, handlers) => {
        const transport = await transports.open(options, handlers);
        const set = transport.setLines.bind(transport);
        vi.spyOn(transport, "setLines").mockImplementation(async (lines) => {
          if (!lines.rts) throw new Error("TIOCMSET failed: Input/output error.");
          return set(lines);
        });
        return transport;
      };
      const { port, clock } = await setup(JTAG, { open });
      // Open long enough, and heard since, that the reset releases nothing before its first step.
      transports.emit(JTAG.tty, "uptime=756\r\n");
      clock.advance(BACKLOG_WINDOW_MS);
      const waits: number[] = [];
      const wait = async (ms: number) => {
        waits.push(ms);
        clock.advance(ms);
        // First the quiet before the marker and the step's own 200 ms; the loss comes on the third poll after the
        // failure.
        if (comes && waits.length === 5) transports.lose(JTAG.tty);
      };
      const pulse = port.pulse(steps, wait, "run");
      if (comes) {
        await pulse;
        expect(port.state).toBe("gone");
        expect(waits).toEqual([BACKLOG_QUIET_MS, 200, LEAVE_POLL_MS, LEAVE_POLL_MS, LEAVE_POLL_MS]);
      } else {
        await expect(pulse).rejects.toThrow("TIOCMSET failed: Input/output error.");
        expect(waits).toHaveLength(2 + LEAVE_WAIT_MS / LEAVE_POLL_MS);
        expect(port.state).toBe("open");
      }
    }
  });

  it("resets a USB-Serial/JTAG device that refuses the lines and stays on the bus from the host (#194)", async () => {
    // Firmware took the USB port without the host seeing a disconnect: every line change fails, and the tty stays.
    const steps = [
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ];
    const cdc: PortDevice = { ...JTAG, tty: "/dev/ttyACM1", interfaceType: "usb-cdc" };
    for (const refused of ["release", "first step", "second step"] as const) {
      const transports = new FakeTransports();
      const resets: PortDevice[] = [];
      const open: TransportOpener = async (options, handlers) => {
        const transport = await transports.open(options, handlers);
        const set = transport.setLines.bind(transport);
        vi.spyOn(transport, "setLines").mockImplementation(async (lines) => {
          if (refused !== "second step" || !lines.rts) throw new Error("TIOCMSET failed: Broken pipe.");
          return set(lines);
        });
        return transport;
      };
      const { port, clock, read } = await setup(JTAG, {
        open,
        usbReset: async (device) => {
          resets.push(device);
          transports.lose(device.tty);
          return true;
        },
      });
      if (refused !== "release") {
        transports.emit(JTAG.tty, "uptime=756\r\n");
        clock.advance(BACKLOG_WINDOW_MS);
      }
      const pulse = port.pulse(steps, async () => undefined, "run");
      if (refused === "second step") {
        // The chip restarted at the first step: the reset is done, as when the device leaves by itself.
        await expect(pulse).resolves.not.toBeNull();
      } else {
        await expect(pulse).rejects.toThrow(UsbDeviceReset);
        await expect(pulse).rejects.toThrow(
          "TIOCMSET failed: Broken pipe; the board's USB device had stopped answering and was reset from the host",
        );
      }
      expect({ refused, resets, state: port.state }).toEqual({ refused, resets: [JTAG], state: "gone" });
      await port.deviceAdded(cdc, JTAG);
      expect(port.state).toBe("open");
      expect(entries(await read("lines")).slice(-2)).toEqual([
        "[interface_changed /dev/ttyACM0 disconnected]",
        "[interface_changed /dev/ttyACM1 (usb-cdc)]",
      ]);
    }
  });

  it("keeps the line error when the device was not reset from the host, and resets none on a UART bridge", async () => {
    const steps = [
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ];
    for (const interfaceType of ["usb-serial-jtag", "uart"] as const) {
      const transports = new FakeTransports();
      const usbReset = vi.fn(async () => false);
      const open: TransportOpener = async (options, handlers) => {
        const transport = await transports.open(options, handlers);
        vi.spyOn(transport, "setLines").mockRejectedValue(new Error("TIOCMSET failed: Broken pipe."));
        return transport;
      };
      const { port } = await setup({ ...JTAG, interfaceType }, { open, usbReset });
      await expect(port.pulse(steps, async () => undefined, "run")).rejects.toThrow(/^TIOCMSET failed: Broken pipe\.$/);
      expect(usbReset).toHaveBeenCalledTimes(interfaceType === "uart" ? 0 : 1);
      expect(port.state).toBe("open");
    }
  });

  it("resets a USB-Serial/JTAG device from the host once when its tty cannot be opened (#194)", async () => {
    const transports = new FakeTransports();
    let error: string | null = "Error: Input/output error, cannot open /dev/ttyACM0";
    const usbReset = vi.fn(async () => true);
    const open: TransportOpener = async (options, handlers) => {
      if (error !== null) throw new Error(error);
      return transports.open(options, handlers);
    };
    const { port } = await setup(JTAG, { open, usbReset });
    expect(port.state).toBe("gone");
    expect(usbReset).toHaveBeenCalledTimes(1);
    // The same device comes back and still fails: it is not reset over and over.
    await port.deviceAdded(JTAG);
    expect(usbReset).toHaveBeenCalledTimes(1);
    error = null;
    await port.deviceAdded(JTAG);
    expect(port.state).toBe("open");
    // An open that worked allows the next one; another error does not mean the device stopped answering.
    for (const [next, times] of [
      ["Error: Resource temporarily unavailable, cannot open /dev/ttyACM0", 1],
      ["Error: Input/output error, cannot open /dev/ttyACM0", 2],
    ] as const) {
      transports.lose(JTAG.tty);
      transports.restore(JTAG.tty);
      error = next;
      await port.deviceAdded(JTAG);
      expect(usbReset).toHaveBeenCalledTimes(times);
      error = null;
      await port.deviceAdded(JTAG);
      expect(port.state).toBe("open");
    }
  });

  it("sets the open lines after every open until something sets the lines, and only where they apply", async () => {
    const transports = new FakeTransports();
    const uart: PortDevice = { ...JTAG, tty: "/dev/ttyUSB0", interfaceType: "uart" };
    const asked: PortDevice[] = [];
    const openLines = (device: PortDevice) => {
      asked.push(device);
      return device.interfaceType === "uart" ? { dtr: false, rts: false } : null;
    };
    const port = await LogicalPort.open({ boardId: BOARD, open: transports.open, openLines }, uart);
    cleanup.push(() => port.close());
    const ops = () =>
      transports.calls.flatMap((call): (string | LineState)[] =>
        call.op === "open" ? [`open ${call.path}`] : call.op === "lines" ? [call.lines] : [],
      );
    await port.settled();
    expect(ops()).toEqual(["open /dev/ttyUSB0", { dtr: false, rts: false }]);

    // A reopen after a driver operation releases them again: the open asserted both.
    await port.yieldTo(async () => undefined);
    await port.settled();
    expect(ops().slice(2)).toEqual(["open /dev/ttyUSB0", { dtr: false, rts: false }]);

    // A device whose lines belong to the firmware gets none.
    transports.lose("/dev/ttyUSB0");
    port.deviceRemoved(uart);
    const cdc: PortDevice = { ...uart, tty: "/dev/ttyACM1", interfaceType: "usb-cdc" };
    expect(await port.deviceAdded(cdc)).toBe(true);
    await port.settled();
    expect(ops().slice(4)).toEqual(["open /dev/ttyACM1"]);
    expect(asked.map((device) => device.interfaceType)).toEqual(["uart", "uart", "usb-cdc"]);

    // Lines someone set win over the open lines, on every later open.
    transports.lose("/dev/ttyACM1");
    port.deviceRemoved(cdc);
    expect(port.setLines({ dtr: true, rts: false })).toBe(true);
    transports.restore("/dev/ttyUSB0");
    expect(await port.deviceAdded(uart)).toBe(true);
    await port.settled();
    expect(ops().slice(5)).toEqual(["open /dev/ttyUSB0", { dtr: true, rts: false }]);
    expect(asked).toHaveLength(3);
  });

  it("applies the lines it was created with instead of the open lines", async () => {
    const transports = new FakeTransports();
    const uart: PortDevice = { ...JTAG, tty: "/dev/ttyUSB0", interfaceType: "uart" };
    const openLines = vi.fn(() => ({ dtr: false, rts: false }));
    const port = await LogicalPort.open(
      { boardId: BOARD, open: transports.open, lines: { dtr: false, rts: true }, openLines },
      uart,
    );
    cleanup.push(() => port.close());
    await port.settled();
    expect(transports.calls.filter((call) => call.op === "lines")).toEqual([
      { path: "/dev/ttyUSB0", op: "lines", lines: { dtr: false, rts: true } },
    ]);
    expect(openLines).not.toHaveBeenCalled();
  });

  it("applies baud changes with a marker, and DTR and RTS always together", async () => {
    const { transports, port, read } = await setup({ ...JTAG, interfaceType: "uart" });
    expect(port.setBaud(921600)).toBe(true);
    const state = { dtr: false, rts: true };
    expect(port.setLines(state)).toBe(true);
    state.rts = false;
    await port.settled();
    expect(transports.calls.slice(1)).toEqual([
      { path: "/dev/ttyACM0", op: "baud", baud: 921600 },
      { path: "/dev/ttyACM0", op: "lines", lines: { dtr: false, rts: true } },
    ]);
    expect(port.baud).toBe(921600);
    expect(entries(await read("lines"))).toEqual(["[baud 921600]"]);
  });

  it("skips a rate the port already has, and records a marker only when the rate changes", async () => {
    const { transports, port, read } = await setup();
    expect(port.setBaud(DEFAULT_BAUD)).toBe(true);
    expect(port.setBaud(921600)).toBe(true);
    expect(port.setBaud(921600)).toBe(true);
    expect(port.setBaud(DEFAULT_BAUD)).toBe(true);
    expect(port.setBaud(DEFAULT_BAUD)).toBe(true);
    await port.settled();
    // Each transport call flushes the tty, so a rate the port already has never reaches it.
    expect(transports.calls.slice(1)).toEqual(
      [921600, DEFAULT_BAUD].map((baud) => ({ path: "/dev/ttyACM0", op: "baud", baud })),
    );
    expect(port.baud).toBe(DEFAULT_BAUD);
    expect(entries(await read("lines"))).toEqual(["[baud 921600]", `[baud ${DEFAULT_BAUD}]`]);
  });

  it("records no marker for a rate the transport refused, nor for going back to the rate the log shows", async () => {
    const { transports, port, read } = await setup();
    let refused = false;
    transports.listen((call) => {
      if (call.op === "baud" && call.baud === 921600 && !refused) {
        refused = true;
        throw new Error("EIO");
      }
    });
    port.setBaud(921600);
    port.setBaud(DEFAULT_BAUD);
    port.setBaud(921600);
    await port.settled();
    expect(refused).toBe(true);
    // The later change to 921600 succeeded after the refusal, so setting it again is skipped.
    expect(port.setBaud(921600)).toBe(true);
    await port.settled();
    expect(transports.calls.filter((call) => call.op === "baud").map((call) => call.baud)).toEqual([
      921600,
      DEFAULT_BAUD,
      921600,
    ]);
    expect(entries(await read("lines"))).toEqual(["[baud 921600]"]);
  });

  it("applies a rate again when the transport refused it the first time", async () => {
    const { transports, port, read } = await setup();
    let refuse = true;
    transports.listen((call) => {
      if (call.op === "baud" && refuse) {
        refuse = false;
        throw new Error("unsupported rate");
      }
    });
    expect(port.setBaud(9600)).toBe(true);
    await port.settled();
    expect(entries(await read("lines"))).toEqual([]);
    expect(port.setBaud(9600)).toBe(true);
    await port.settled();
    expect(transports.calls.filter((call) => call.op === "baud")).toHaveLength(2);
    expect(entries(await read("lines"))).toEqual(["[baud 9600]"]);
    expect(port.setBaud(9600)).toBe(true);
    await port.settled();
    expect(transports.calls.filter((call) => call.op === "baud")).toHaveLength(2);
  });

  it("records no marker for the unchanged rate while the device is gone, nor on its return", async () => {
    const { transports, port, read } = await setup();
    transports.lose(JTAG.tty);
    expect(port.state).toBe("gone");
    expect(port.setBaud(DEFAULT_BAUD)).toBe(true);
    expect(port.setBaud(921600)).toBe(true);
    expect(port.setBaud(921600)).toBe(true);
    transports.restore(JTAG.tty);
    expect(await port.deviceAdded(JTAG)).toBe(true);
    await port.settled();
    expect(transports.calls.filter((call) => call.op === "open").at(-1)).toEqual({
      path: JTAG.tty,
      op: "open",
      baud: 921600,
    });
    expect(entries(await read("lines"))).toEqual([
      `[interface_changed ${JTAG.tty} disconnected]`,
      "[baud 921600]",
      `[interface_changed ${JTAG.tty} (${JTAG.interfaceType})]`,
    ]);
  });

  it("follows the device through re-enumeration under a new tty, with interface markers and no duplicated bytes", async () => {
    const { transports, port, read } = await setup();
    port.setBaud(460800);
    port.setLines({ dtr: true, rts: false });
    transports.emit("/dev/ttyACM0", "before\n");
    transports.lose("/dev/ttyACM0");
    expect(port.state).toBe("gone");
    port.deviceRemoved(JTAG);
    expect(port.write(text("dropped"))).toBe(false);

    const other = { ...JTAG, usbPath: "1-2.1.4", tty: "/dev/ttyACM1" };
    expect(await port.deviceAdded(other)).toBe(false);
    const back = { ...JTAG, interfaceNumber: 2, tty: "/dev/ttyACM2", interfaceType: "usb-cdc" as const };
    expect(await port.deviceAdded(back)).toBe(false);
    expect(await port.deviceAdded(back, { ...JTAG, interfaceNumber: 1 })).toBe(false);
    expect(await port.deviceAdded(back, JTAG)).toBe(true);
    expect(port.state).toBe("open");
    expect(port.device.tty).toBe("/dev/ttyACM2");
    transports.emit("/dev/ttyACM2", "after\n");
    await port.settled();

    expect(transports.calls.filter((c) => c.path === "/dev/ttyACM2")).toEqual([
      { path: "/dev/ttyACM2", op: "open", baud: 460800 },
      { path: "/dev/ttyACM2", op: "lines", lines: { dtr: true, rts: false } },
    ]);
    expect(entries(await read("lines"))).toEqual([
      "rx:before",
      "[interface_changed /dev/ttyACM0 disconnected]",
      "[interface_changed /dev/ttyACM2 (usb-cdc)]",
      "[baud 460800]",
      "rx:after",
    ]);
    expect(raw(await read("raw"))).toBe("before\nafter\n");
    expect(transports.written("/dev/ttyACM0")).toHaveLength(0);
  });

  it("closes the transport itself when the device is removed before the transport noticed", async () => {
    const { transports, port, read } = await setup();
    port.deviceRemoved(JTAG);
    expect(port.state).toBe("gone");
    expect(transports.isOpen("/dev/ttyACM0")).toBe(false);
    port.deviceRemoved(JTAG);
    expect(entries(await read("lines"))).toEqual(["[interface_changed /dev/ttyACM0 disconnected]"]);
  });

  it("does not change DTR or RTS on open or reopen unless something set them", async () => {
    const { transports, port } = await setup();
    port.deviceRemoved(JTAG);
    await port.deviceAdded(JTAG);
    await port.yieldTo(async () => undefined);
    await port.settled();
    expect(transports.calls.map((c) => c.op)).toEqual(["open", "close", "open", "close", "open"]);
  });

  it("is gone when the device cannot be opened, and opens when it is added again", async () => {
    const transports = new FakeTransports();
    const logger = new MemoryLogger();
    transports.lose("/dev/ttyUSB0");
    const uart = { ...JTAG, tty: "/dev/ttyUSB0", interfaceType: "uart" as const };
    const port = await LogicalPort.open({ boardId: BOARD, open: transports.open, logger }, uart);
    expect(port.state).toBe("gone");
    expect(logger.lines.map((l) => l.message)).toEqual([
      `serial ${BOARD}: cannot open /dev/ttyUSB0: /dev/ttyUSB0: no such device`,
    ]);
    transports.restore("/dev/ttyUSB0");
    expect(await port.deviceAdded(uart)).toBe(true);
    expect(port.state).toBe("open");
  });

  it("records what the transport drains while it closes for a driver operation, before the operation's output", async () => {
    const { transports, port, read } = await setup();
    transports.listen((call) => {
      // The production transport reads what arrived during its wait between reads before its descriptor closes.
      if (call.op === "close") transports.emit("/dev/ttyACM0", "Guru Meditation Error\n");
    });
    const result = await port.yieldTo(async () => "flashed", { kind: "reset", detail: "normal" });
    await port.settled();
    expect(raw(await read("raw"))).toBe("Guru Meditation Error\n");
    expect(raw(await read("raw", result.cursor ?? undefined))).toBe("");
  });

  it("turns the transport's read coalescing off while someone holds low latency, also across a reopen", async () => {
    const { transports, port } = await setup();
    const coalescing = () => transports.calls.flatMap((c) => (c.op === "coalescing" ? [c.enabled] : []));
    const first = port.lowLatency();
    const second = port.lowLatency();
    expect(coalescing()).toEqual([false, false]);
    port.deviceRemoved(JTAG);
    await port.deviceAdded(JTAG);
    expect(coalescing()).toEqual([false, false, false]);
    first();
    first();
    expect(coalescing()).toEqual([false, false, false]);
    second();
    expect(coalescing()).toEqual([false, false, false, true]);
    port.deviceRemoved(JTAG);
    await port.deviceAdded(JTAG);
    expect(coalescing()).toEqual([false, false, false, true]);
  });

  it("lends the tty to a driver operation, drops agent writes and line changes meanwhile, and reopens", async () => {
    const { transports, port, read } = await setup();
    transports.emit("/dev/ttyACM0", "app running\n");
    const result = await port.yieldTo(
      async (tty) => {
        expect(tty).toBe("/dev/ttyACM0");
        expect(port.state).toBe("yielded");
        expect(transports.isOpen("/dev/ttyACM0")).toBe(false);
        expect(port.write(text("agent bytes"))).toBe(false);
        expect(port.setLines({ dtr: false, rts: false })).toBe(false);
        return "flashed";
      },
      { kind: "reset", detail: "normal" },
    );
    expect(result.value).toBe("flashed");
    expect(port.state).toBe("open");
    expect(port.baud).toBe(DEFAULT_BAUD);
    transports.emit("/dev/ttyACM0", "ESP-ROM:esp32c6\n");
    await port.settled();

    expect(transports.written("/dev/ttyACM0")).toHaveLength(0);
    expect(raw(await read("raw", result.cursor ?? undefined))).toBe("ESP-ROM:esp32c6\n");
    expect(entries(await read("lines", result.cursor ?? undefined))).toEqual(["[reset normal]", "rx:ESP-ROM:esp32c6"]);
  });

  it("keeps a baud change made during a driver operation and reopens at it", async () => {
    // pySerial opens an rfc2217:// port at 9600 and then takes esptool's rate (#87): a client that connects while
    // the tunnel's reset of a USB-Serial/JTAG board holds the tty must get the rate it asked for.
    const { transports, port, read } = await setup();
    let release = () => {};
    const operation = port.yieldTo(() => new Promise<void>((resolve) => (release = resolve)));
    // Before the transport is closed, and while the operation holds the tty.
    expect(port.setBaud(9600)).toBe(true);
    await vi.waitFor(() => expect(transports.isOpen("/dev/ttyACM0")).toBe(false));
    expect(port.setBaud(DEFAULT_BAUD)).toBe(true);
    expect(port.setBaud(921600)).toBe(true);
    expect(port.baud).toBe(921600);
    release();
    await operation;
    expect(port.state).toBe("open");
    expect(port.baud).toBe(921600);
    expect(transports.calls.filter((call) => call.op !== "lines")).toEqual([
      { path: "/dev/ttyACM0", op: "open", baud: DEFAULT_BAUD },
      { path: "/dev/ttyACM0", op: "close" },
      { path: "/dev/ttyACM0", op: "open", baud: 921600 },
    ]);
    expect(entries(await read("lines")).filter((entry) => entry.startsWith("[baud"))).toEqual([
      "[baud 9600]",
      "[baud 115200]",
      "[baud 921600]",
    ]);
  });

  it("waits for pending writes before lending the port", async () => {
    const { transports, port } = await setup();
    port.write(text("last words"));
    await port.yieldTo(async () => {
      expect(Buffer.from(transports.written("/dev/ttyACM0")).toString()).toBe("last words");
    });
  });

  it("reopens under the new tty when the device re-enumerates during the operation", async () => {
    const { transports, port, read } = await setup();
    const moved = { ...JTAG, tty: "/dev/ttyACM1" };
    const result = await port.yieldTo(async () => {
      port.deviceRemoved(JTAG);
      expect(await port.deviceAdded(moved)).toBe(true);
      expect(transports.isOpen("/dev/ttyACM1")).toBe(false);
    });
    expect(port.state).toBe("open");
    expect(transports.isOpen("/dev/ttyACM1")).toBe(true);
    transports.emit("/dev/ttyACM1", "booted\n");
    expect(entries(await read("lines"))).toEqual([
      "[interface_changed /dev/ttyACM0 disconnected]",
      "[interface_changed /dev/ttyACM1 (usb-serial-jtag)]",
      "rx:booted",
    ]);
    expect(raw(await read("raw", result.cursor ?? undefined))).toBe("booted\n");
  });

  it("stays gone after an operation during which the device left and did not return", async () => {
    const { port } = await setup();
    await port.yieldTo(async () => port.deviceRemoved(JTAG));
    expect(port.state).toBe("gone");
  });

  it("reopens after a failed operation, which still gets its marker, and refuses a second operation at once", async () => {
    const { port, read } = await setup();
    let inner: Promise<unknown> | undefined;
    await expect(
      port.yieldTo(
        async () => {
          inner = port.yieldTo(async () => undefined);
          throw new Error("esptool failed");
        },
        { kind: "reset" },
      ),
    ).rejects.toThrow("esptool failed");
    await expect(inner).rejects.toThrow(`the port of ${BOARD} is held by another operation`);
    expect(port.state).toBe("open");
    expect(entries(await read("lines"))).toEqual(["[reset failed: esptool failed]"]);
  });

  it("tries again to reopen after an operation while the tty is still busy for a moment", async () => {
    const { transports, port, read, logger } = await setup();
    await port.yieldTo(async () => {
      transports.lose(JTAG.tty);
      setTimeout(() => transports.restore(JTAG.tty), 50);
    });
    expect(port.state).toBe("open");
    expect(entries(await read("lines"))).toEqual([]);
    expect(logger.lines.filter((line) => line.level === "warn")).toEqual([]);
  });

  it("counts the device as gone only after the last reopen attempt fails", async () => {
    const { transports, port, read } = await setup();
    const opens = () => transports.calls.filter((call) => call.op === "open").length;
    const before = opens();
    await port.yieldTo(async () => transports.lose(JTAG.tty));
    expect(port.state).toBe("gone");
    expect(entries(await read("lines"))).toEqual([
      `[interface_changed ${JTAG.tty} cannot be opened: ${JTAG.tty}: no such device]`,
    ]);
    expect(opens()).toBe(before);
  });

  it("drops everything after close, and returns a null cursor without a recorder", async () => {
    const { transports, port } = await setup();
    await port.close();
    expect(port.state).toBe("closed");
    expect(transports.isOpen("/dev/ttyACM0")).toBe(false);
    expect(port.write(text("x"))).toBe(false);
    expect(port.setBaud(9600)).toBe(false);
    expect(port.cursor()).toBeNull();
    expect(await port.deviceAdded(JTAG)).toBe(false);
    await expect(port.yieldTo(async () => undefined)).rejects.toThrow(`the port of ${BOARD} is closed`);
  });
});
