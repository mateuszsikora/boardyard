import { once } from "node:events";
import {
  BoardListSchema,
  BoardyardError,
  type FarmEvent,
  LeaseRequestResultSchema,
  type LogEntry,
  PowerResultSchema,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { FakeClock } from "../../src/clock.ts";
import { board as boardTable, operation, slot } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { PowerService } from "../../src/power/service.ts";
import type { PortSwitch } from "../../src/power/uhubctl.ts";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import { eventually, startTestServer } from "../helpers.ts";

/**
 * A lease on one board (two with `bundle`) of a UH720, on a UART bridge or with `native` on USB-Serial/JTAG. The driver
 * resets through esptool, with no line sequences, unless `lines`: the checks of the board's return below hook its reset.
 */
async function setup(real = false, native = false, bundle = false, portSwitch?: PortSwitch, lines = false) {
  const clock = new FakeClock();
  const devices = FakeDeviceSource.uh720();
  const usbPath = "1-2.2";
  const chip = { chip: "esp32c6", mac: "7c:df:a1:00:00:01" };
  const plug = () =>
    devices.plug(
      native
        ? { usbPath, vid: "303a", pid: "1001", serial: chip.mac.toUpperCase(), tty: "ttyACM0" }
        : { usbPath, vid: "10c4", pid: "ea60", tty: "ttyUSB0" },
    );
  plug();
  const driver = new FakeDriver({ lines }).answer(usbPath, chip);
  if (bundle) {
    devices.plug({ usbPath: "1-2.3", vid: "10c4", pid: "ea60", tty: "ttyUSB1" });
    driver.answer("1-2.3", { chip: "esp32s3", mac: "7c:df:a1:00:00:03" });
  }
  const transports = new FakeTransports();
  const { server, dataDir } = await startTestServer({
    clock,
    devices,
    drivers: [driver],
    openTransport: transports.open,
    ...(portSwitch === undefined ? {} : { portSwitch }),
  });
  await server.boards.settled();
  const post = (path: string, body: unknown) =>
    fetch(`${server.url}/api/v1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const grant = LeaseRequestResultSchema.parse(
    await (
      await post(
        "/leases",
        bundle ? { items: [{ chip: chip.chip }, { chip: "esp32s3" }] } : { selector: { chip: chip.chip } },
      )
    ).json(),
  );
  if (grant.kind !== "lease") throw new Error("expected a lease");
  const board = grant.lease.items[0]?.board;
  if (!board?.slot) throw new Error("missing slot");
  const where = eq(slot.id, board.slot);
  if (real) server.repo.db.update(slot).set({ powerBackend: "fake", powerVerdict: "per-port" }).where(where).run();
  const events: FarmEvent[] = [];
  server.engine.scheduler.subscribe((event) => events.push(event));
  const id = grant.lease.id;
  return {
    server,
    dataDir,
    devices,
    board,
    boards: grant.lease.items.map((item) => item.board),
    slotId: board.slot,
    id,
    clock,
    driver,
    usbPath,
    chip,
    events,
    plug,
    unplug: () => devices.unplug(usbPath),
    power: (action: string, target?: string) => post(`/leases/${id}/power`, { action, board: target }),
    request: (body: Record<string, unknown>) => post(`/leases/${id}/power`, body),
    lease: () => server.engine.getLease(id),
    connect: () => new WebSocket(`${server.url.replace(/^http/, "ws")}/api/v1/leases/${id}/tunnel?board=${board.id}`),
    transports,
    /**
     * Runs `then` once, when the emulated cycle's reset restarts the chip: in the driver's reset, or with `lines` at the
     * sequence's first step on the open port.
     */
    onReset: (then: () => void) => {
      if (!lines) {
        vi.spyOn(driver, "reset").mockImplementationOnce(async () => then());
        return;
      }
      let done = false;
      transports.listen((call) => {
        if (done || call.op !== "lines" || !call.lines.rts) return;
        done = true;
        then();
      });
    },
    written: (path = "/dev/ttyUSB0") => Buffer.from(transports.written(path)).toString(),
    state: () => server.repo.db.select().from(slot).where(where).get()?.powerState,
  };
}

it("emulates a UH720 cycle through the driver and leaves the lease active", async () => {
  const t = await setup();
  expect(await (await t.power("off")).json()).toMatchObject({
    error: { code: "capability_missing", details: { capability: "power" } },
  });
  expect(PowerResultSchema.parse(await (await t.power("cycle")).json())).toMatchObject({
    emulated: true,
    state: "unknown",
  });
  expect(t.driver.callsOf("reset")).toHaveLength(1);
  expect(t.lease()?.state).toBe("active");
});

it("cuts power for two seconds and checks the returning board in the same slot", async () => {
  const t = await setup(true);
  const ws = t.connect();
  await once(ws, "open");
  const result = t.power("cycle");
  await eventually(() => t.state() === "off");
  expect(t.lease()).toMatchObject({ state: "power_cycling", idleExpiresAt: null });
  expect(await (await t.power("cycle")).json()).toMatchObject({
    error: {
      code: "board_busy_operation",
      message: `A power action on ${t.board.id} is running, and a lease runs one operation at a time.`,
    },
  });
  ws.send(Buffer.from("during"));
  // The pong fences the preceding data frame while power is still off.
  const pong = once(ws, "pong");
  ws.ping();
  await pong;
  t.unplug();
  t.clock.advance(1999);
  expect(t.state()).toBe("off");
  t.clock.advance(1);
  await eventually(() => t.state() === "on");
  t.plug();
  await eventually(() => {
    t.clock.advance(100);
    return t.lease()?.state === "active";
  });
  expect(PowerResultSchema.parse(await (await result).json())).toMatchObject({ emulated: false, state: "on" });
  expect(t.lease()?.state).toBe("active");
  ws.send(Buffer.from("after"));
  await eventually(() => t.written() === "after");
  ws.close();
  expect(t.events.map((event) => event.type)).toContain("lease.power_restored");
});

// What the board prints when it boots. On real hardware the capture of a cycle on a switched slot mostly shows the
// boot after the reset of the MAC check, not the power-on reset, so the tests use a line of either boot.
const BOOT = "I (31) boot: ESP-IDF v5.4 2nd stage bootloader";
const text = (entries: LogEntry[]) =>
  entries.map((entry) => (entry.kind === "line" ? entry.text : `[${entry.marker} ${entry.detail ?? ""}]`)).join("\n");

/** Waits for `work` while moving the fake clock, so the power action and the capture window run out. */
async function drive<T>(clock: FakeClock, work: Promise<T>): Promise<T> {
  let done = false;
  const settle = () => {
    done = true;
  };
  work.then(settle, settle);
  await eventually(() => {
    if (!done) clock.advance(100);
    return done;
  }, 10_000);
  return work;
}

it("captures the boot after a cycle on a switched slot, from before the power goes off, switching baud on a pattern", async () => {
  const t = await setup(true);
  await eventually(() => t.server.recordings.port(t.id, t.board.id)?.state === "open");
  t.transports.emit("/dev/ttyUSB0", "before the cycle\r\n");
  await eventually(() => t.server.recordings.cursor(t.id, t.board.id) !== "c_0");
  const answer = t.request({ action: "cycle", capture: 30, appBaud: 921600, baudSwitchPattern: "entry 0x" });
  await eventually(() => t.state() === "off");
  t.unplug();
  t.clock.advance(2000);
  await eventually(() => t.state() === "on");
  t.plug();
  // The action is done, the window is not: the lease stays busy until it closes, which refuses another action.
  await eventually(() => {
    t.clock.advance(100);
    return t.lease()?.state === "busy";
  });
  expect(await (await t.power("cycle")).json()).toMatchObject({
    error: {
      code: "board_busy_operation",
      message: `The capture of a power action on ${t.board.id} is still recording, and a lease runs one operation at a time.`,
    },
  });
  await eventually(() => t.server.recordings.port(t.id, t.board.id)?.state === "open");
  t.transports.emit("/dev/ttyUSB0", `${BOOT}\r\nentry 0x40080000\r\n`);
  // The pattern watch and the baud rate survive the power cut and the reopens of the port.
  await eventually(() => t.transports.calls.some((call) => call.op === "baud" && call.baud === 921600));
  t.transports.emit("/dev/ttyUSB0", "I (300) app: up\r\n");
  const response = await drive(t.clock, answer);
  expect(response.status).toBe(200);
  const result = PowerResultSchema.parse(await response.json());
  expect(result).toMatchObject({ action: "cycle", emulated: false, state: "on" });
  expect(result.capture?.from).toBe(result.logCursor);
  expect(result.capture?.duration).toBe(30);
  const log = result.capture?.log;
  if (log?.format !== "lines") throw new Error("expected a lines capture");
  expect(text(log.entries)).toContain(BOOT);
  expect(text(log.entries)).toContain("[baud 921600]");
  expect(text(log.entries)).toContain("I (300) app: up");
  expect(text(log.entries)).not.toContain("before the cycle");
  expect(t.lease()?.state).toBe("active");
});

it("captures the boot after an emulated cycle, the reset through the driver", async () => {
  const t = await setup();
  let opened = 0;
  t.transports.listen((call) => {
    if (call.path !== "/dev/ttyUSB0" || call.op !== "open") return;
    // The port reopens after the driver's reset: the board boots into it.
    if (++opened === 1) setTimeout(() => t.transports.emit("/dev/ttyUSB0", `${BOOT}\r\n`), 10);
  });
  const response = await drive(t.clock, t.request({ action: "cycle", capture: 5, format: "raw" }));
  expect(response.status).toBe(200);
  const result = PowerResultSchema.parse(await response.json());
  expect(result).toMatchObject({ action: "cycle", emulated: true, capture: { duration: 5 } });
  expect(t.driver.callsOf("reset")).toHaveLength(1);
  const log = result.capture?.log;
  if (log?.format !== "raw") throw new Error("expected a raw capture");
  expect(Buffer.from(log.data, "base64").toString()).toContain(BOOT);
  expect(t.lease()?.state).toBe("active");
});

it.each([
  { name: "a UART bridge", native: false, tty: "/dev/ttyUSB0" },
  { name: "USB-Serial/JTAG", native: true, tty: "/dev/ttyACM0" },
])("resets $name with the lines on the open port for an emulated cycle, so the capture holds the boot", async (c) => {
  // As `by reset` does (#167): through esptool, the chip booted while esptool held the tty, and the start was lost.
  const t = await setup(false, c.native, false, undefined, true);
  await eventually(() => t.server.recordings.port(t.id, t.board.id)?.state === "open");
  t.transports.emit(c.tty, "before the cycle\r\n");
  await eventually(() => t.server.recordings.cursor(t.id, t.board.id) !== "c_0");
  const probes = t.driver.callsOf("probe").length;
  let booted = false;
  const stop = t.transports.listen((call) => {
    // The chip runs again when RTS is released, and boots into the port that stayed open.
    if (call.path !== c.tty || call.op !== "lines" || call.lines.rts || booted) return;
    if (t.transports.calls.some((earlier) => earlier.op === "lines" && earlier.lines.rts)) {
      booted = true;
      t.transports.emit(c.tty, `${BOOT}\r\n`);
    }
  });
  const response = await drive(t.clock, t.request({ action: "cycle", capture: 5 }));
  stop();
  expect(response.status).toBe(200);
  const result = PowerResultSchema.parse(await response.json());
  expect(result).toMatchObject({ action: "cycle", emulated: true, state: "unknown" });
  expect(t.driver.callsOf("reset")).toHaveLength(0);
  // The board's USB device stayed, so no MAC read checks it: on a UART bridge it would reset the board again.
  expect(t.driver.callsOf("probe")).toHaveLength(probes);
  const log = result.capture?.log;
  if (log?.format !== "lines") throw new Error("expected a lines capture");
  expect(log.entries[0]).toMatchObject({ kind: "marker", marker: "reset", detail: "run" });
  expect(text(log.entries)).toContain(BOOT);
  expect(text(log.entries)).not.toContain("before the cycle");
  expect(t.lease()?.state).toBe("active");
});

it("checks the board after an emulated cycle whose USB device left during the reset", async () => {
  // Firmware with its own USB stack takes the bus once the chip restarts: the device is another one, so the cycle
  // reads the chip's MAC on it before it answers, as after a cut of the power.
  const t = await setup(false, true, false, undefined, true);
  await eventually(() => t.server.recordings.port(t.id, t.board.id)?.state === "open");
  const stop = t.transports.listen((call) => {
    if (call.path !== "/dev/ttyACM0" || call.op !== "lines" || !call.lines.rts) return;
    t.unplug();
    t.devices.plug({ usbPath: t.usbPath, vid: "cafe", pid: "4001", ttys: [{ name: "ttyACM1", interfaceNumber: 2 }] });
  });
  const response = await drive(t.clock, t.power("cycle"));
  stop();
  expect(PowerResultSchema.parse(await response.json())).toMatchObject({ boardId: t.board.id, emulated: true });
  expect(t.driver.callsOf("probe").at(-1)?.port).toBe("/dev/ttyACM1");
  expect(t.lease()?.state).toBe("active");
});

it("checks the board after an emulated cycle whose device scan could not read the devices", async () => {
  // A failed sysfs read leaves the registry as it was before the reset, so it cannot tell the USB device stayed.
  const t = await setup(false, true, false, undefined, true);
  await eventually(() => t.server.recordings.port(t.id, t.board.id)?.state === "open");
  const probes = t.driver.callsOf("probe").length;
  Object.assign(t.devices, { scan: async () => false });
  const response = await drive(t.clock, t.power("cycle"));
  expect(PowerResultSchema.parse(await response.json())).toMatchObject({ boardId: t.board.id, emulated: true });
  expect(t.driver.callsOf("reset")).toHaveLength(0);
  expect(t.driver.callsOf("probe")).toHaveLength(probes + 1);
  expect(t.lease()?.state).toBe("active");
});

it("refuses an emulated cycle while the board's USB device is away, and keeps the lease", async () => {
  // Firmware that takes over the native USB port leaves it for a few seconds: the lease is reenumerating then, and a
  // cycle is answered retryable instead of failing and ending the lease board_error.
  const t = await setup(false, true, false, undefined, true);
  await eventually(() => t.server.recordings.port(t.id, t.board.id)?.state === "open");
  t.unplug();
  await eventually(() => t.lease()?.state === "reenumerating");
  expect(await (await t.power("cycle")).json()).toMatchObject({
    error: {
      code: "board_busy_operation",
      retryable: true,
      message: `The USB device of ${t.board.id} has left and not come back yet, and no operation of the lease starts until it does.`,
    },
  });
  t.plug();
  await eventually(() => t.lease()?.state === "active");
  const response = await drive(t.clock, t.power("cycle"));
  expect(response.status).toBe(200);
  expect(t.lease()?.state).toBe("active");
});

it("refuses a capture with off, and capture options without a capture", async () => {
  const t = await setup(true);
  const state = t.state();
  const off = await t.request({ action: "off", capture: 5 });
  expect(off.status).toBe(400);
  expect(await off.json()).toMatchObject({
    error: { code: "invalid_request", message: expect.stringContaining("off takes no capture") },
  });
  expect(await (await t.request({ action: "cycle", format: "raw" })).json()).toMatchObject({
    error: { code: "invalid_request", message: expect.stringContaining("format needs capture") },
  });
  const timed = { action: "cycle", capture: 10, appBaud: 921600, baudSwitchAfter: 1 };
  expect(await (await t.request(timed)).json()).toMatchObject({
    error: { code: "invalid_request", message: expect.stringContaining("A power action takes no baudSwitchAfter") },
  });
  expect(t.state()).toBe(state);
  expect(t.server.repo.db.select().from(operation).all()).toEqual([]);
});

/** The `lease.power_restored` events so far: one per power action that brought the board back. */
const restored = (t: Awaited<ReturnType<typeof setup>>) =>
  t.events.filter((event) => event.type === "lease.power_restored").length;

it("checks a late CDC return during the capture window at once, and keeps the lease", async () => {
  const t = await setup(false, true);
  // A window longer than the 30 s the check of a late return may take.
  const answer = t.request({ action: "cycle", capture: 31 });
  await eventually(() => restored(t) === 1);
  expect(t.driver.callsOf("probe").at(-1)?.port).toBe("/dev/ttyACM0");
  t.clock.advance(50);
  t.unplug();
  t.devices.plug({
    usbPath: t.usbPath,
    vid: "cafe",
    pid: "4001",
    serial: "BOARD-C6-01",
    ttys: [{ name: "ttyACM1", interfaceNumber: 2 }],
  });
  // The check of the CDC return does not wait for the window: it ends with the fake clock standing still.
  await eventually(() => restored(t) === 2);
  expect(t.driver.callsOf("probe").at(-1)?.port).toBe("/dev/ttyACM1");
  const response = await drive(t.clock, answer);
  expect(response.status).toBe(200);
  expect(PowerResultSchema.parse(await response.json())).toMatchObject({ emulated: true, capture: { duration: 31 } });
  expect(t.lease()).toMatchObject({ state: "active", ended: null });
}, 15_000);

it("follows a late CDC return after an emulated cycle reset with the lines, as after a reset", async () => {
  // The USB-Serial/JTAG device stayed through the reset, so no MAC was read and there is no ROM read for the late
  // return to be checked against: firmware that takes over the native USB port later is followed in the lease's
  // window, as after `by reset`.
  const t = await setup(false, true, false, undefined, true);
  await eventually(() => t.server.recordings.port(t.id, t.board.id)?.state === "open");
  const probes = t.driver.callsOf("probe").length;
  const answer = t.request({ action: "cycle", capture: 31 });
  // The reset's line sequence waits on the fake clock.
  await eventually(() => {
    t.clock.advance(100);
    return restored(t) === 1;
  });
  expect(t.driver.callsOf("probe")).toHaveLength(probes);
  t.unplug();
  t.devices.plug({ usbPath: t.usbPath, vid: "cafe", pid: "4001", ttys: [{ name: "ttyACM1", interfaceNumber: 2 }] });
  await eventually(() => t.server.recordings.port(t.id, t.board.id)?.device.tty === "/dev/ttyACM1");
  const response = await drive(t.clock, answer);
  expect(response.status).toBe(200);
  expect(PowerResultSchema.parse(await response.json())).toMatchObject({ emulated: true, capture: { duration: 31 } });
  expect(t.driver.callsOf("probe")).toHaveLength(probes);
  expect(restored(t)).toBe(1);
  expect(t.lease()).toMatchObject({ state: "active", ended: null });
}, 15_000);

it("answers lease_ended that says the cycle is done when the lease ends during the capture window", async () => {
  const t = await setup();
  const answer = t.request({ action: "cycle", capture: 30 });
  await eventually(() => restored(t) === 1);
  expect((await fetch(`${t.server.url}/api/v1/leases/${t.id}`, { method: "DELETE" })).ok).toBe(true);
  expect(await (await answer).json()).toMatchObject({
    error: { code: "lease_ended", reason: "released", details: { applied: true } },
  });
});

it("answers lease_ended, not the capture, when the lease ends while the capture is read", async () => {
  const t = await setup();
  const read = t.server.recordings.read.bind(t.server.recordings);
  vi.spyOn(t.server.recordings, "read").mockImplementationOnce(async (options) => {
    t.server.engine.endLease(t.id, "revoked_by_user");
    return read(options);
  });
  const response = await drive(t.clock, t.request({ action: "cycle", capture: 5 }));
  expect(await response.json()).toMatchObject({
    error: { code: "lease_ended", reason: "revoked_by_user", details: { applied: true } },
  });
});

it("answers interrupted that says the cycle is done when the server stops during the capture window", async () => {
  const t = await setup();
  // The HTTP answer goes with the server, so the test reads the service's own.
  const apply = vi.spyOn(PowerService.prototype, "apply");
  try {
    t.request({ action: "cycle", capture: 30 }).catch(() => undefined);
    await eventually(() => restored(t) === 1);
    const pending = apply.mock.results[0]?.value as Promise<unknown>;
    pending.catch(() => undefined);
    await t.server.close();
    await expect(pending).rejects.toMatchObject({
      code: "interrupted",
      retryable: false,
      message: "The power cycle is done, but the server stopped before its capture ended.",
      details: { applied: true },
    });
  } finally {
    apply.mockRestore();
  }
});

it("answers board_unavailable without the lease's serial port, before switching anything", async () => {
  const t = await setup(true);
  const state = t.state();
  vi.spyOn(t.server.recordings, "readyPort").mockResolvedValueOnce(undefined);
  expect(await (await t.request({ action: "cycle", capture: 5 })).json()).toMatchObject({
    error: {
      code: "board_unavailable",
      message: "The board's serial port is not attached to the lease, so nothing can be captured.",
    },
  });
  expect(t.state()).toBe(state);
  expect(t.server.repo.db.select().from(operation).all()).toEqual([]);
  expect(t.lease()?.state).toBe("active");
});

it("ends the message of a failed power action with one full stop when the error's message has one (#195)", async () => {
  const t = await setup();
  vi.spyOn(t.server.recordings, "readyPort").mockRejectedValueOnce(new Error("the port is gone."));
  const response = await t.request({ action: "cycle", capture: 5 });
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    error: { code: "operation_failed", message: "The power cycle failed: the port is gone." },
  });
  expect(t.driver.callsOf("reset")).toEqual([]);
});

it.each([
  ["an error", new Error("the log is unreadable")],
  ["an error that ends with a full stop", new Error("the log is unreadable.")],
  ["a retryable BoardyardError", new BoardyardError("board_unavailable", { message: "the log is unreadable" })],
])("says the power action is done when only its capture failed with %s, and not to send it again", async (_, error) => {
  const t = await setup();
  vi.spyOn(t.server.recordings, "read").mockRejectedValueOnce(error);
  const response = await drive(t.clock, t.request({ action: "cycle", capture: 5 }));
  expect(await response.json()).toMatchObject({
    error: {
      code: "operation_failed",
      reason: "capture_failed",
      retryable: false,
      message: "The power cycle is done, but its capture failed: the log is unreadable.",
      details: { applied: true },
    },
  });
  expect(t.driver.callsOf("reset")).toHaveLength(1);
  expect(t.lease()?.state).toBe("active");
});

it("refuses a cycle with a capture when another board of the lease got busy while it waited for its port", async () => {
  const t = await setup();
  const { recordings, engine } = t.server;
  const port = await recordings.readyPort(t.id, t.board.id);
  const gate = Promise.withResolvers<void>();
  const ready = vi.spyOn(recordings, "readyPort").mockImplementationOnce(async () => {
    await gate.promise;
    return port;
  });
  const answer = t.request({ action: "cycle", capture: 5 });
  await eventually(() => ready.mock.calls.length > 0);
  const finish = engine.beginBoardActivity(t.id, "busy", { kind: "flash", boardId: "c6-a1b2c3" });
  gate.resolve();
  expect(await (await answer).json()).toMatchObject({
    error: {
      code: "board_busy_operation",
      message: "A flash of c6-a1b2c3 is running, and a lease runs one operation at a time.",
    },
  });
  expect(t.driver.callsOf("reset")).toHaveLength(0);
  finish();
  expect(t.lease()?.state).toBe("active");
});

it("answers a cycle without a capture with capture null", async () => {
  const t = await setup();
  const result = PowerResultSchema.parse(await (await drive(t.clock, t.power("cycle"))).json());
  expect(result.capture).toBeNull();
});

it("restores an off slot when the idle deadline expires", async () => {
  const t = await setup(true);
  expect((await t.power("off")).ok).toBe(true);
  t.unplug();
  expect(t.lease()?.idleExpiresAt).toBeTruthy();
  t.clock.advance(300_000);
  expect(t.lease()?.ended?.reason).toBe("expired_idle");
  expect(t.state()).toBe("on");
});

it("ends the lease after 30 seconds without the board", async () => {
  const t = await setup(true);
  await t.power("off");
  t.unplug();
  const result = t.power("on");
  await eventually(() => t.state() === "on");
  t.clock.advance(29_999);
  expect(t.lease()?.state).toBe("power_cycling");
  t.clock.advance(1);
  expect((await result).ok).toBe(false);
  expect(t.lease()?.ended?.reason).toBe("board_error");
});

it("ends a two-board lease board_error naming the board that did not come back, and cleans the other", async () => {
  const t = await setup(true, false, true);
  const [failed, other] = t.boards;
  if (failed === undefined || other === undefined) throw new Error("expected two boards");
  await t.power("off", failed.id);
  t.unplug();
  const result = t.power("on", failed.id);
  await eventually(() => t.state() === "on");
  t.clock.advance(30_000);
  expect((await result).ok).toBe(false);
  expect(t.lease()?.ended).toMatchObject({ reason: "board_error", boardId: failed.id });
  expect(t.events.filter((event) => event.type === "lease.ended")).toHaveLength(1);
  const status = (id: string) => t.server.repo.db.select().from(boardTable).where(eq(boardTable.id, id)).get()?.status;
  // The board that stayed plugged in is cleaned and returns to the pool.
  await eventually(() => status(other.id) === "free");
  expect(status(failed.id)).not.toBe("leased");
});

it("rejects a chip with a different MAC behind the same USB bridge", async () => {
  const t = await setup(true);
  await t.power("off");
  t.unplug();
  t.driver.answer(t.usbPath, { ...t.chip, mac: "7c:df:a1:00:00:02" });
  t.plug();
  expect((await t.power("on")).ok).toBe(false);
  expect(t.lease()?.ended?.reason).toBe("board_replaced");
});

it("keeps an absent board offline after release during power-on", async () => {
  const t = await setup(true);
  await t.power("off");
  t.unplug();
  const on = t.power("on");
  await eventually(() => t.state() === "on");
  const released = await fetch(`${t.server.url}/api/v1/leases/${t.id}`, { method: "DELETE" });
  expect(released.ok).toBe(true);
  expect((await on).ok).toBe(false);
  await t.server.engine.settled();
  expect(t.server.repo.db.select().from(boardTable).where(eq(boardTable.id, t.board.id)).get()?.status).toBe("offline");
});

it("refuses a cycle while the RFC2217 bootloader reset owns the board", async () => {
  const t = await setup(false, false, false, undefined, true);
  const ws = t.connect();
  await once(ws, "open");
  try {
    for (const v of [11, 8, 12, 9]) ws.send(Buffer.from([255, 250, 44, 5, v, 255, 240]));
    // The UART sequence runs on the open port and waits its first step on the fake clock.
    await eventually(() => t.transports.calls.some((call) => call.op === "lines"));
    expect(await (await t.power("cycle")).json()).toMatchObject({
      error: {
        code: "board_busy_operation",
        message: `A reset of ${t.board.id} through its tunnel is running, and a board runs one operation at a time.`,
      },
    });
    expect(t.lease()?.state).toBe("active");
    expect(t.driver.callsOf("enterBootloader")).toHaveLength(0);
  } finally {
    ws.close();
  }
});

it("refuses a cycle while the RFC2217 reset through esptool owns a USB-Serial/JTAG board", async () => {
  const t = await setup(false, true);
  const gate = Promise.withResolvers<void>();
  const reset = vi.spyOn(t.driver, "enterBootloader").mockImplementation(() => gate.promise);
  const ws = t.connect();
  await once(ws, "open");
  try {
    for (const v of [11, 8, 12, 9]) ws.send(Buffer.from([255, 250, 44, 5, v, 255, 240]));
    await eventually(() => reset.mock.calls.length > 0);
    expect(await (await t.power("cycle")).json()).toMatchObject({
      error: {
        code: "board_busy_operation",
        message: `A reset of ${t.board.id} through its tunnel is running, and a board runs one operation at a time.`,
      },
    });
    expect(t.lease()?.state).toBe("active");
  } finally {
    gate.resolve();
    ws.close();
  }
});

it("switches the live interface and pins its slot across off/on", async () => {
  const t = await setup();
  const nativePath = "1-2.3";
  const nativeSlot = "1-2:3";
  const native = () =>
    t.devices.plug({ usbPath: nativePath, vid: "303a", pid: "1001", serial: t.chip.mac.toUpperCase(), tty: "ttyACM0" });
  t.driver.answer(nativePath, t.chip);
  native();
  await t.server.boards.settled();
  t.server.repo.db
    .update(slot)
    .set({ powerBackend: "fake", powerVerdict: "per-port" })
    .where(eq(slot.id, nativeSlot))
    .run();
  t.unplug();
  const detail = BoardListSchema.parse(await (await fetch(`${t.server.url}/api/v1/boards`)).json());
  expect(detail.boards).toContainEqual(
    expect.objectContaining({
      id: t.board.id,
      slot: nativeSlot,
      capabilities: expect.objectContaining({ power: true }),
    }),
  );
  expect((await t.power("off")).ok).toBe(true);
  expect(t.state()).toBe("unknown");
  t.devices.unplug(nativePath);
  t.plug();
  await t.server.boards.settled();
  const whileOff = BoardListSchema.parse(await (await fetch(`${t.server.url}/api/v1/boards`)).json());
  expect(whileOff.boards.find((b) => b.id === t.board.id)).toMatchObject({
    slot: t.slotId,
    power: { backend: "fake", state: "off" },
    interfaces: expect.arrayContaining([expect.objectContaining({ slot: t.slotId, type: "uart", present: true })]),
  });
  const on = t.power("on");
  await eventually(
    () => t.server.repo.db.select().from(slot).where(eq(slot.id, nativeSlot)).get()?.powerState === "on",
  );
  native();
  await eventually(() => {
    t.clock.advance(100);
    return t.lease()?.state === "active";
  });
  expect((await on).ok).toBe(true);
  expect(t.state()).toBe("unknown");
});

it("resumes verification of an interrupted cycle on the next server", async () => {
  const t = await setup(true);
  const cycle = t.power("cycle").catch(() => undefined);
  await eventually(() => t.state() === "off");
  await t.server.close();
  await cycle;
  const devices = FakeDeviceSource.uh720();
  devices.plug({ usbPath: t.usbPath, vid: "10c4", pid: "ea60", tty: "ttyUSB0" });
  const { server } = await startTestServer({
    dataDir: t.dataDir,
    devices,
    clock: t.clock,
    drivers: [t.driver],
    openTransport: new FakeTransports().open,
  });
  await eventually(() => {
    t.clock.advance(100);
    return server.engine.getLease(t.id)?.state === "active";
  });
  expect(
    server.repo.db
      .select()
      .from(operation)
      .all()
      .map((row) => row.state),
  ).toEqual(["interrupted", "succeeded"]);
  expect(server.repo.db.select().from(slot).where(eq(slot.id, t.slotId)).get()?.powerState).toBe("on");
});

// The scenarios below run the emulated cycle's reset both ways: through the driver (as on usb-cdc) and with the lines
// on the open port (as on USB-Serial/JTAG).
const RESETS = [
  { reset: "the driver", lines: false },
  { reset: "the lines", lines: true },
] as const;

it.each(RESETS)(
  "verifies the chip when firmware re-enumerates as USB CDC and resumes the same tunnel, reset by $reset",
  async ({ lines }) => {
    const t = await setup(false, true, false, undefined, lines);
    const ws = t.connect();
    await once(ws, "open");
    try {
      t.onReset(() => {
        t.unplug();
        t.devices.plug({
          usbPath: t.usbPath,
          vid: "cafe",
          pid: "4001",
          ttys: [{ name: "ttyACM1", interfaceNumber: 2 }],
        });
      });
      const cycle = await drive(t.clock, t.power("cycle"));
      expect(PowerResultSchema.parse(await cycle.json())).toMatchObject({ boardId: t.board.id, emulated: true });
      expect(t.driver.callsOf("probe").at(-1)?.port).toBe("/dev/ttyACM1");
      expect(t.events).toContainEqual(
        expect.objectContaining({
          type: "board.interface_changed",
          data: expect.objectContaining({ interface: "usb-cdc" }),
        }),
      );
      ws.send(Buffer.from("after"));
      await eventually(() => t.written("/dev/ttyACM1") === "after");
      expect(t.lease()?.state).toBe("active");
    } finally {
      ws.close();
    }
  },
);

it("ends a lease as board_replaced when another MAC occupies the pinned slot and the original board is still present", async () => {
  const t = await setup(true);
  t.devices.plug({ usbPath: "1-2.3", vid: "303a", pid: "1001", serial: t.chip.mac.toUpperCase(), tty: "ttyACM0" });
  await t.server.boards.settled();
  await t.power("off");
  t.unplug();
  const on = t.power("on");
  await eventually(() => t.state() === "on");
  t.driver.answer(t.usbPath, { ...t.chip, mac: "7c:df:a1:00:00:02" });
  t.plug();
  expect(await (await on).json()).toMatchObject({ error: { code: "lease_ended", reason: "board_replaced" } });
  await t.server.engine.settled();
  expect(t.server.boards.preferredInterface(t.board.id)?.tty).toBe("/dev/ttyACM0");
  expect(t.server.repo.db.select().from(boardTable).where(eq(boardTable.id, t.board.id)).get()?.status).toBe("free");
});

it.each(
  (["stable", "before probe returns", "after probe returns"] as const).flatMap((timing) =>
    RESETS.map((reset) => ({ timing, ...reset })),
  ),
)("verifies CDC with a firmware serial when USB is $timing, reset by $reset", async ({ timing, lines }) => {
  const t = await setup(false, true, false, undefined, lines);
  const plug = (tty: string) =>
    t.devices.plug({ usbPath: t.usbPath, vid: "cafe", pid: "4001", serial: "BOARD-C6-01", tty });
  t.onReset(() => {
    t.unplug();
    plug("ttyACM1");
  });
  const probe = t.driver.probe.bind(t.driver);
  const reads = vi.spyOn(t.driver, "probe").mockImplementation(async (target, call) => {
    const result = await probe(target, call);
    if (timing !== "stable") {
      t.unplug();
      if (timing === "before probe returns") plug("ttyACM2");
      else t.clock.setTimeout(() => plug("ttyACM2"), 50);
    }
    return result;
  });
  const ws = t.connect();
  await once(ws, "open");
  try {
    const cycle = t.power("cycle");
    await eventually(() => {
      t.clock.advance(100);
      return reads.mock.calls.length > 0;
    });
    await eventually(() => {
      t.clock.advance(100);
      return t.lease()?.state !== "power_cycling";
    });
    expect(PowerResultSchema.parse(await (await cycle).json())).toMatchObject({
      boardId: t.board.id,
      emulated: true,
    });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(t.lease()?.state).toBe("active");
    ws.send(Buffer.from("ok"));
    await eventually(() => t.written(timing === "stable" ? "/dev/ttyACM1" : "/dev/ttyACM2") === "ok");
  } finally {
    ws.close();
  }
});

it.each(RESETS)(
  "reads the MAC again when the USB serial changes during the reset, reset by $reset",
  async ({ lines }) => {
    const t = await setup(false, true, false, undefined, lines);
    const cdc = (serial: string) =>
      t.devices.plug({ usbPath: t.usbPath, vid: "cafe", pid: "4001", serial, tty: "ttyACM1" });
    t.onReset(() => {
      t.unplug();
      cdc("BOARD-C6-01");
    });
    const probe = t.driver.probe.bind(t.driver);
    const read = vi.spyOn(t.driver, "probe").mockImplementationOnce(async (target, call) => {
      const result = await probe(target, call);
      t.unplug();
      t.driver.answer(t.usbPath, { ...t.chip, mac: "7c:df:a1:00:00:02" });
      cdc("BOARD-C6-02");
      return result;
    });
    const cycle = t.power("cycle");
    await eventually(() => {
      t.clock.advance(100);
      return read.mock.calls.length > 0;
    });
    await eventually(() => {
      t.clock.advance(100);
      return t.lease()?.state === "ended";
    });
    expect(await (await cycle).json()).toMatchObject({ error: { code: "lease_ended", reason: "board_replaced" } });
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it.each(["direct", "via ROM"] as const)(
  "keeps the tunnel when final USB events arrive %s after HTTP success",
  async (transition) => {
    const t = await setup(false, true);
    const cdc = (tty: string) =>
      t.devices.plug({ usbPath: t.usbPath, vid: "cafe", pid: "4001", serial: "BOARD-C6-01", tty });
    vi.spyOn(t.driver, "reset").mockImplementationOnce(async () => {
      t.unplug();
      cdc("ttyACM1");
    });
    const read = vi.spyOn(t.driver, "probe");
    const ws = t.connect();
    await once(ws, "open");
    try {
      expect((await t.power("cycle")).status).toBe(200);
      t.clock.advance(50);
      t.unplug();
      if (transition === "via ROM") {
        t.plug();
        t.unplug();
      }
      cdc("ttyACM2");
      expect(t.lease()?.state).toBe("active");
      expect(read).toHaveBeenCalledTimes(1);
      await t.server.recordings.readyPort(t.id, t.board.id);
      ws.send(Buffer.from("late"));
      await eventually(() => t.written("/dev/ttyACM2") === "late");
    } finally {
      ws.close();
    }
  },
);

it("uses the MAC read across a matching ROM appearance and the return to CDC", async () => {
  const t = await setup(false, true);
  const cdc = (tty: string) =>
    t.devices.plug({ usbPath: t.usbPath, vid: "cafe", pid: "4001", serial: "BOARD-C6-01", tty });
  vi.spyOn(t.driver, "reset").mockImplementationOnce(async () => {
    t.unplug();
    cdc("ttyACM1");
  });
  const probe = t.driver.probe.bind(t.driver);
  const reads = vi.spyOn(t.driver, "probe").mockImplementation(async (target, call) => {
    const result = await probe(target, call);
    t.unplug();
    t.plug();
    t.unplug();
    cdc("ttyACM2");
    return result;
  });
  const ws = t.connect();
  await once(ws, "open");
  try {
    const cycle = t.power("cycle");
    await eventually(() => reads.mock.calls.length > 0);
    await eventually(() => {
      t.clock.advance(100);
      return t.lease()?.state !== "power_cycling";
    });
    expect((await cycle).status).toBe(200);
    expect(reads).toHaveBeenCalledTimes(1);
    ws.send(Buffer.from("ROM"));
    await eventually(() => t.written("/dev/ttyACM2") === "ROM");
  } finally {
    ws.close();
  }
});

it.each(["other firmware serial", "other ROM MAC"] as const)(
  "does not reuse the completed cycle's identity for %s",
  async (change) => {
    const t = await setup(false, true);
    const cdc = (serial: string) =>
      t.devices.plug({ usbPath: t.usbPath, vid: "cafe", pid: "4001", serial, tty: "ttyACM1" });
    vi.spyOn(t.driver, "reset").mockImplementationOnce(async () => {
      t.unplug();
      cdc("BOARD-C6-01");
    });
    expect((await t.power("cycle")).status).toBe(200);
    t.clock.advance(50);
    t.unplug();
    if (change === "other firmware serial") cdc("BOARD-C6-02");
    else t.devices.plug({ usbPath: t.usbPath, vid: "303a", pid: "1001", serial: "7C:DF:A1:00:00:02", tty: "ttyACM0" });
    expect(t.lease()?.ended?.reason).toBe("board_replaced");
  },
);

it.each(["same", "different"] as const)(
  "checks a late CDC return after a JTAG MAC read with the %s chip",
  async (identity) => {
    const t = await setup(false, true);
    const ws = t.connect();
    await once(ws, "open");
    try {
      expect((await t.power("cycle")).status).toBe(200);
      expect(t.driver.callsOf("probe").at(-1)?.port).toBe("/dev/ttyACM0");
      const gate = Promise.withResolvers<void>();
      const probe = t.driver.probe.bind(t.driver);
      const lateRead = vi.spyOn(t.driver, "probe").mockImplementationOnce(async (target, call) => {
        await gate.promise;
        return probe(target, call);
      });
      t.clock.advance(50);
      t.unplug();
      if (identity === "different") t.driver.answer(t.usbPath, { ...t.chip, mac: "7c:df:a1:00:00:02" });
      t.devices.plug({
        usbPath: t.usbPath,
        vid: "cafe",
        pid: "4001",
        serial: "BOARD-C6-01",
        ttys: [{ name: "ttyACM1", interfaceNumber: 2 }],
      });
      try {
        await eventually(() => lateRead.mock.calls.length === 1);
        expect(lateRead.mock.calls[0]?.[0].port).toBe("/dev/ttyACM1");
        expect(t.lease()?.state).toBe("power_cycling");
        ws.send(Buffer.from("before verification"));
        const pong = once(ws, "pong");
        ws.ping();
        await pong;
      } finally {
        gate.resolve();
      }
      if (identity === "different") {
        await eventually(() => t.lease()?.ended?.reason === "board_replaced");
      } else {
        await eventually(() => t.lease()?.state === "active");
        ws.send(Buffer.from("firmware"));
        await eventually(() => t.written("/dev/ttyACM1") === "firmware");
      }
    } finally {
      ws.close();
    }
  },
);

it.each(["CDC first", "switch first", "switch before CDC appears"] as const)(
  "resumes a two-board lease after overlapping power returns (%s)",
  async (order) => {
    const t = await setup(false, true, true);
    const second = t.boards.find((b) => b.chip === "esp32s3");
    if (!second?.slot) throw new Error("Missing S3 slot");
    const switched = eq(slot.id, second.slot);
    t.server.repo.db.update(slot).set({ powerBackend: "fake", powerVerdict: "per-port" }).where(switched).run();
    const ws = t.connect();
    await once(ws, "open");
    const gate = Promise.withResolvers<void>();
    try {
      expect((await t.power("cycle", t.board.id)).status).toBe(200);
      const cycle = t.power("cycle", second.id);
      await eventually(() => t.server.repo.db.select().from(slot).where(switched).get()?.powerState === "off");
      const probe = t.driver.probe.bind(t.driver);
      const reads = vi.spyOn(t.driver, "probe").mockImplementation(async (target, call) => {
        if (target.port === "/dev/ttyACM1") await gate.promise;
        return probe(target, call);
      });
      t.clock.advance(50);
      t.unplug();
      if (order === "switch before CDC appears") {
        t.clock.advance(1950);
        expect((await cycle).status).toBe(200);
        expect(t.lease()?.state).toBe("reenumerating");
      }
      t.devices.plug({ usbPath: t.usbPath, vid: "cafe", pid: "4001", serial: "BOARD-C6-01", tty: "ttyACM1" });
      await eventually(() => reads.mock.calls.some(([target]) => target.port === "/dev/ttyACM1"));
      if (order === "CDC first") {
        gate.resolve();
        await eventually(
          () =>
            t.events.filter((event) => event.type === "lease.power_restored" && event.data.boardId === t.board.id)
              .length === 2,
        );
      } else if (order === "switch first") {
        t.clock.advance(1950);
        expect((await cycle).status).toBe(200);
      }
      expect(t.lease()).toMatchObject({ state: "power_cycling", idleExpiresAt: null });
      gate.resolve();
      if (order === "CDC first") t.clock.advance(1950);
      expect((await cycle).status).toBe(200);
      await eventually(() => t.lease()?.state === "active");
      expect(t.lease()?.idleExpiresAt).toBeTruthy();
      ws.send(Buffer.from("both ready"));
      await eventually(() => t.written("/dev/ttyACM1") === "both ready");
    } finally {
      gate.resolve();
      ws.close();
    }
  },
);

it("names power_cycle as missing for a cycle on a board that no reset can stand in for", async () => {
  const t = await setup();
  t.server.repo.db.update(boardTable).set({ family: "generic-serial" }).where(eq(boardTable.id, t.board.id)).run();
  expect(await (await t.power("cycle")).json()).toMatchObject({
    error: { code: "capability_missing", details: { capability: "power_cycle" } },
  });
  expect(t.driver.callsOf("reset")).toHaveLength(0);
});

it("gives a board in a uhubctl slot real power only on a server that can switch hub ports", async () => {
  const uhubctl = { powerBackend: "uhubctl" as const, powerVerdict: "per-port" as const };
  const powerOf = async (url: string, id: string) =>
    BoardListSchema.parse(await (await fetch(`${url}/api/v1/boards`)).json()).boards.find((b) => b.id === id)
      ?.capabilities.power;

  // A per-port slot from another farm's backup, on a server without uhubctl: no power, and no action reaches it.
  const without = await setup();
  without.server.repo.db.update(slot).set(uhubctl).where(eq(slot.id, without.slotId)).run();
  expect(await powerOf(without.server.url, without.board.id)).toBe(false);
  const refused = await without.power("off");
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    error: { code: "capability_missing", details: { capability: "power" } },
  });
  expect(without.server.engine.getLease(without.id)?.ended).toBeFalsy();

  const switched: string[] = [];
  const ports: PortSwitch = {
    describe: async () => "ppps",
    async set(address, state) {
      switched.push(`${address.hubPath}:${address.port} ${state}`);
      return state;
    },
  };
  const withSwitch = await setup(false, false, false, ports);
  withSwitch.server.repo.db.update(slot).set(uhubctl).where(eq(slot.id, withSwitch.slotId)).run();
  expect(await powerOf(withSwitch.server.url, withSwitch.board.id)).toBe(true);
  expect((await withSwitch.power("off")).ok).toBe(true);
  expect(switched).toEqual([`${withSwitch.slotId} off`]);
});
