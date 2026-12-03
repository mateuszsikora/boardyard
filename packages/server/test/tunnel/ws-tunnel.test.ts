import { once } from "node:events";
import { SIM_FAMILY } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { FakeClock } from "../../src/clock.ts";
import { board, leaseItem } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import { MAX_PENDING_WRITE_BYTES } from "../../src/serial/logical-port.ts";
import type { SerialTransport } from "../../src/serial/transport.ts";
import { FlashObserver } from "../../src/tunnel/ws-tunnel.ts";
import { ALICE, bearerResolver } from "../api/helpers.ts";
import { eventually, startTestServer } from "../helpers.ts";

const frame = (cmd: number, length: number) =>
  Buffer.from([192, 0, cmd, length, 0, 0, 0, 0, 0, ...Array(length).fill(0), 192]);
it("recognizes complete SLIP writes and erases, and ignores reads, bad lengths and escapes", () => {
  const observer = new FlashObserver();
  for (const [cmd, len] of [
    [2, 16],
    [16, 20],
    [208, 0],
    [209, 8],
  ] as const)
    expect(observer.receive(frame(cmd, len))).toBe(true);
  for (const bytes of [
    frame(2, 1),
    frame(209, 0),
    frame(8, 16),
    frame(2, 16).subarray(1, 8),
    Buffer.from([192, 0, 208, 0, 0, 0, 0, 0, 219, 42, 192]),
  ])
    expect(observer.receive(bytes)).toBe(false);
});

async function setup(onTransport?: (transport: SerialTransport) => void, clock?: FakeClock) {
  const uart = clock !== undefined;
  const devices = FakeDeviceSource.uh720();
  const usbPath = "1-2.2";
  const mac = "7c:df:a1:00:00:01";
  devices.plug(
    uart
      ? { usbPath, vid: "1a86", pid: "7523", tty: "ttyUSB0" }
      : { usbPath, vid: "303a", pid: "1001", tty: "ttyACM0", serial: mac.toUpperCase() },
  );
  const driver = new FakeDriver().answer(usbPath, { chip: "esp32c6", mac });
  const transports = new FakeTransports();
  const { server } = await startTestServer({
    ...(clock === undefined ? {} : { clock }),
    devices,
    drivers: [driver],
    openTransport: async (options, handlers) => {
      const transport = await transports.open(options, handlers);
      onTransport?.(transport);
      return transport;
    },
    resolve: bearerResolver,
  });
  await server.boards.settled();
  const grant = server.engine.requestLease(ALICE, { selector: { chip: "esp32c6" } });
  if (grant.kind !== "lease") throw new Error("expected lease");
  const id = grant.lease.id;
  const boardId = grant.lease.items[0]?.boardId as string;
  const port = await server.recordings.readyPort(id, boardId);
  const connect = (name: string) =>
    new WebSocket(`${server.url.replace(/^http/, "ws")}/api/v1/leases/${id}/tunnel`, {
      headers: { authorization: `Bearer ${name}` },
    });
  if (!port) throw new Error("expected serial port");
  const item = () => server.repo.db.select().from(leaseItem).get();
  return { server, id, boardId, port, item, driver, transports, connect, devices, usbPath, mac };
}

it("owns a socket per item, tracks only agent writes and resumes the lease's negotiated session", async () => {
  const { server, id, boardId, port, item, driver, transports, connect } = await setup();
  port.write(frame(2, 16));
  await port.settled();
  expect(item()?.tunnelFlashed).toBe(false);
  async function refused(name: string) {
    const sock = connect(name);
    const [, response] = await once(sock, "unexpected-response");
    response.resume();
    return response.headers["x-boardyard-error"];
  }
  expect(await refused("bob")).toBe("lease_not_owned");
  const ws = connect("alice");
  await once(ws, "open");
  expect(await refused("alice")).toBe("tunnel_in_use");
  ws.send(Buffer.from([255, 251, 0]));
  ws.send(Buffer.from([255, 250, 44, 1, 0, 14, 16, 0, 255, 240]));
  const control = (v: number) => Buffer.from([255, 250, 44, 5, v, 255, 240]);
  for (const v of [8, 11]) ws.send(control(v));
  ws.send(frame(8, 16));
  await eventually(() => item()?.rts === true);
  expect(driver.calls.filter((c) => c.op === "enterBootloader" || c.op === "reset")).toHaveLength(0);
  expect(item()?.tunnelFlashed).toBe(false);
  for (const v of [9, 8, 12, 9]) ws.send(control(v));
  await eventually(() => driver.calls.filter((c) => c.op === "enterBootloader").length === 1 && port?.state === "open");
  expect(transports.calls.filter((c) => c.op === "lines")).toHaveLength(0);
  const request = frame(2, 16);
  ws.send(request.subarray(0, 9));
  ws.send(control(8));
  await eventually(
    () =>
      item()?.dtr === true &&
      Buffer.from(transports.written("/dev/ttyACM0")).subarray(-9).equals(request.subarray(0, 9)),
  );
  expect(item()?.tunnelFlashed).toBe(false);
  expect(item()).toMatchObject({ baud: 921600, dtr: true, rts: false, telnetState: { options: { "remote-0": true } } });
  const close = once(ws, "close");
  ws.close();
  await close;
  await eventually(() => !server.engine.activity.isConnected(id, boardId));
  const resumed = connect("alice");
  const frames: Buffer[] = [];
  resumed.on("message", (data) => frames.push(Buffer.from(data as Buffer)));
  await once(resumed, "open");
  transports.emit("/dev/ttyACM0", Buffer.from([42, 255]));
  await eventually(() => frames.length > 0);
  expect(frames).toEqual([Buffer.from([42, 255, 255])]);
  resumed.send(Buffer.from([255, 250, 44, 5, 7, 255, 240]));
  await eventually(() => frames.length === 2);
  expect(frames[1]).toEqual(Buffer.from([255, 250, 44, 105, 8, 255, 240]));
  resumed.send(request.subarray(9));
  await eventually(() => item()?.tunnelFlashed === true);
  expect(Buffer.from(transports.written("/dev/ttyACM0")).subarray(-request.length)).toEqual(request);
  server.engine.scheduler.run("powerRestored", (ctx) => {
    for (const target of ["other-board", boardId])
      ctx.emit({ type: "lease.power_restored", leaseId: id, data: { leaseId: id, boardId: target } });
  });
  await eventually(() => frames.length >= 3);
  expect(frames.slice(2).map((bytes) => JSON.parse(bytes.toString()).data)).toEqual([{ leaseId: id, boardId }]);
  const log = await server.recordings.read({ leaseId: id, boardId, format: "raw" });
  expect(log).toMatchObject({ data: Buffer.from([42, 255]).toString("base64") });
  const ended = once(resumed, "close");
  server.engine.releaseLease(ALICE, id);
  await ended;
  expect(JSON.parse(frames.at(-1)?.toString() ?? "")).toMatchObject({
    type: "lease.ended",
    end: { reason: "released" },
  });
  expect(await refused("alice")).toBe("lease_ended");
});

it("finishes an acknowledged reset after disconnect, and aborts a reset on release", async () => {
  const { driver, connect, port, server, id } = await setup();
  for (const endLease of [false, true]) {
    const gate = Promise.withResolvers<void>();
    let finished = false;
    const reset = vi.spyOn(driver, "reset").mockImplementationOnce(async (_target, call) => {
      await gate.promise;
      call.signal.throwIfAborted();
      finished = true;
    });
    const ws = connect("alice");
    const ack = Promise.withResolvers<void>();
    ws.on("message", (raw) => {
      if (Buffer.from(raw as Buffer).equals(Buffer.from([255, 250, 44, 105, 12, 255, 240]))) ack.resolve();
    });
    await once(ws, "open");
    ws.send(Buffer.from([255, 250, 44, 5, 11, 255, 240, 255, 250, 44, 5, 12, 255, 240]));
    await ack.promise;
    await eventually(() => reset.mock.calls.length === 1);
    const signal = reset.mock.calls[0]?.[1].signal;
    const closed = once(ws, "close");
    ws.close();
    await closed;
    if (endLease) server.engine.releaseLease(ALICE, id);
    expect(signal?.aborted).toBe(endLease);
    gate.resolve();
    await eventually(() => (endLease ? port.state === "closed" : finished && port.state === "open"));
    expect(finished).toBe(!endLease);
    reset.mockRestore();
  }
});

it("closes a producer that exceeds the serial queue budget while a physical write is stalled", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { connect, port, transports } = await setup((transport) => {
    const write = transport.write.bind(transport);
    vi.spyOn(transport, "write").mockImplementationOnce(async (bytes) => {
      started.resolve();
      await gate.promise;
      return write(bytes);
    });
  });
  const ws = connect("alice");
  await once(ws, "open");
  try {
    ws.send(Buffer.from([42]));
    await started.promise;
    const closed = once(ws, "close");
    ws.send(Buffer.alloc(MAX_PENDING_WRITE_BYTES));
    const [code, reason] = await closed;
    expect(code).toBe(1013);
    expect(reason.toString()).toBe("The serial write queue is full.");
  } finally {
    gate.resolve();
  }
  await port.settled();
  expect([...transports.written(port.device.tty)]).toEqual([42]);
});

it("completes one USB-JTAG reset when RTS is released on a resumed connection", async () => {
  const { connect, driver, port } = await setup();
  const first = connect("alice");
  await once(first, "open");
  const ack = Promise.withResolvers<void>();
  first.on("message", (raw) => {
    if (Buffer.from(raw as Buffer).equals(Buffer.from([255, 250, 44, 105, 11, 255, 240]))) ack.resolve();
  });
  first.send(Buffer.from([255, 250, 44, 5, 11, 255, 240]));
  await ack.promise;
  const closed = once(first, "close");
  first.close();
  await closed;
  const resumed = connect("alice");
  await once(resumed, "open");
  resumed.send(Buffer.from([255, 250, 44, 5, 12, 255, 240]));
  await eventually(() => driver.calls.filter((call) => call.op === "reset").length === 1 && port.state === "open");
  expect(driver.calls.filter((call) => call.op === "enterBootloader")).toHaveLength(0);
  resumed.close();
});

it("answers the next client's baud rate while the previous client's USB-JTAG reset holds the tty", async () => {
  // #87: esptool's hard reset at the end of one run becomes a driver reset that holds the tty for a second or more,
  // and pySerial opens the next run's rfc2217:// port at 9600 before it takes esptool's 115200.
  const { connect, driver, port, transports } = await setup();
  const gate = Promise.withResolvers<void>();
  const reset = vi.spyOn(driver, "reset").mockImplementationOnce(async () => gate.promise);
  const first = connect("alice");
  await once(first, "open");
  const released = Promise.withResolvers<void>();
  first.on("message", (raw) => {
    if (Buffer.from(raw as Buffer).equals(Buffer.from([255, 250, 44, 105, 12, 255, 240]))) released.resolve();
  });
  first.send(Buffer.from([255, 250, 44, 5, 11, 255, 240, 255, 250, 44, 5, 12, 255, 240]));
  await released.promise;
  await eventually(() => reset.mock.calls.length === 1 && port.state === "yielded");
  const closed = once(first, "close");
  first.close();
  await closed;

  const next = connect("alice");
  const answers: Buffer[] = [];
  next.on("message", (raw) => {
    const bytes = Buffer.from(raw as Buffer);
    if (bytes[3] === 101) answers.push(bytes);
  });
  await once(next, "open");
  // 460800 differs from the rate the port had, so the reopen shows that it opens at the kept rate.
  for (const rate of [9600, 115200, 460800]) {
    const value = Buffer.alloc(4);
    value.writeUInt32BE(rate);
    next.send(Buffer.from([255, 250, 44, 1, ...value, 255, 240]));
  }
  await eventually(() => answers.length === 3);
  expect(answers.map((answer) => answer.readUInt32BE(4))).toEqual([9600, 115200, 460800]);
  expect(port.state).toBe("yielded");
  gate.resolve();
  await eventually(() => port.state === "open");
  expect(transports.calls.filter((call) => call.op === "open").map((call) => call.op === "open" && call.baud)).toEqual([
    115200, 460800,
  ]);
  next.close();
  reset.mockRestore();
});

it("resets a native USB board away in its window once it is back, on the tty it came back as", async () => {
  const { connect, driver, port, devices, usbPath, mac } = await setup();
  const ws = connect("alice");
  await once(ws, "open");
  devices.unplug(usbPath);
  await eventually(() => port.state !== "open");
  const ack = Promise.withResolvers<void>();
  ws.on("message", (raw) => {
    if (Buffer.from(raw as Buffer).equals(Buffer.from([255, 250, 44, 105, 12, 255, 240]))) ack.resolve();
  });
  ws.send(Buffer.from([255, 250, 44, 5, 11, 255, 240, 255, 250, 44, 5, 12, 255, 240]));
  await ack.promise;
  // The reset waits in the board's re-enumeration window; the board comes back as another ttyACM.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(driver.callsOf("reset")).toHaveLength(0);
  devices.plug({ usbPath, vid: "303a", pid: "1001", tty: "ttyACM4", serial: mac.toUpperCase() });
  await eventually(() => driver.callsOf("reset").length === 1 && port.state === "open");
  expect(driver.callsOf("reset")[0]?.port).toBe("/dev/ttyACM4");
  expect(port.device.tty).toBe("/dev/ttyACM4");
  expect(ws.readyState).toBe(WebSocket.OPEN);
  ws.close();
});

it("resets a UART board with the driver's lines on the open port and holds the agent's writes until it ends", async () => {
  const clock = new FakeClock();
  const { connect, driver, port, transports } = await setup(undefined, clock);
  const tty = port.device.tty;
  await port.settled();
  // The port released both lines when it opened (the driver's openLines on a UART bridge).
  expect(transports.calls.flatMap((call) => (call.op === "lines" ? [call.lines] : []))).toEqual([
    { dtr: false, rts: false },
  ]);
  const opened = transports.calls.length;
  const ws = connect("alice");
  await once(ws, "open");
  const control = (v: number) => Buffer.from([255, 250, 44, 5, v, 255, 240]);
  let dtrOff = 0;
  ws.on("message", (raw) => {
    if (Buffer.from(raw as Buffer).equals(Buffer.from([255, 250, 44, 105, 9, 255, 240]))) dtrOff++;
  });
  const lines = () => transports.calls.slice(opened).filter((call) => call.op === "lines");
  // esptool's classic reset: DTR off, RTS on (EN low), DTR on (IO0 low), RTS off (EN released), DTR off.
  ws.send(control(9));
  await eventually(() => lines().length === 1);
  const from = transports.calls.length;
  for (const v of [11, 8, 12]) ws.send(control(v));
  await eventually(() => lines().length === 2);
  const sync = frame(8, 36);
  ws.send(sync);
  ws.send(control(9));
  // The answer to the last DTR change shows that the server took the SYNC before it.
  await eventually(() => dtrOff === 2);
  expect(transports.written(tty)).toHaveLength(0);
  clock.advance(100);
  await eventually(() => lines().length === 3);
  clock.advance(50);
  await eventually(() => Buffer.from(transports.written(tty)).equals(sync) && lines().length === 5);
  expect(
    transports.calls
      .slice(from)
      .filter((call) => call.op !== "coalescing")
      .map((call) => (call.op === "lines" ? call.lines : call.op)),
  ).toEqual([
    { dtr: false, rts: true },
    { dtr: true, rts: false },
    { dtr: false, rts: false },
    "write",
    { dtr: false, rts: false },
  ]);
  expect(driver.calls.filter((call) => call.op === "enterBootloader" || call.op === "reset")).toHaveLength(0);
  expect(port.state).toBe("open");
  ws.close();
});

it("passes a simulated board's DTR and RTS straight to its transport, without a reset of its own", async () => {
  const { server, boardId, connect, driver, port, transports } = await setup(undefined, new FakeClock());
  // A simulated board's row has the `sim` family; its transport's DevKit detector turns the lines into a reset.
  server.repo.db.update(board).set({ family: SIM_FAMILY }).where(eq(board.id, boardId)).run();
  const ws = connect("alice");
  await once(ws, "open");
  const from = transports.calls.length;
  for (const v of [9, 11, 8, 12, 9]) ws.send(Buffer.from([255, 250, 44, 5, v, 255, 240]));
  await eventually(() => transports.calls.slice(from).filter((call) => call.op === "lines").length === 5);
  expect(
    transports.calls
      .slice(from)
      .filter((call) => call.op === "lines")
      .map((call) => call.lines),
  ).toEqual([
    { dtr: false, rts: false },
    { dtr: false, rts: true },
    { dtr: true, rts: true },
    { dtr: true, rts: false },
    { dtr: false, rts: false },
  ]);
  expect(driver.calls.filter((call) => call.op === "enterBootloader" || call.op === "reset")).toHaveLength(0);
  expect(port.state).toBe("open");
  ws.close();
});
