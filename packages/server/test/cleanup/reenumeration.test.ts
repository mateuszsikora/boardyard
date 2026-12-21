// A cleanup on a board whose port re-enumerates on every reset (#88), through startServer: an ESP32-S3 with its
// console on USB-OTG (`303a:0009`, `usb-cdc`), whose port leaves the bus at the end of each driver call and comes
// back as another ttyACM, behind a device source that reports changes late, as the Linux one does. Each step
// starts from a fresh scan, waits for the port and runs on the tty it came back as.

import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { board, boardSettings } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import type { DeviceSource, SourceEvent, SourceListener } from "../../src/devices/source.ts";
import type { Driver, DriverCall, DriverTarget } from "../../src/drivers/contract.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { eventually, startTestServer } from "../helpers.ts";

const MAC = "44:1b:f6:12:34:56";
/** The ROM's USB-OTG CDC console of an ESP32-S3 app, with the MAC as its USB serial, in slot 1-2.1:2. */
const CDC = { usbPath: "1-2.1.2", vid: "303a", pid: "0009", serial: MAC, tty: "ttyACM0" };

/**
 * FakeDeviceSource behind the delay of the Linux source: a change reaches the listener 100 ms after it happened
 * (`SETTLE_MS`, then the sysfs scan), or at once on `scan()`. On the Raspberry Pi the next cleanup step started
 * before the server had heard of the reset at the end of the previous one, and ran on the stale tty.
 */
class LateSource implements DeviceSource {
  readonly #inner: FakeDeviceSource;
  #pending: SourceEvent[] = [];
  #listener: SourceListener | undefined;
  #timer: NodeJS.Timeout | undefined;
  constructor(inner: FakeDeviceSource) {
    this.#inner = inner;
  }
  get topology() {
    return this.#inner.topology;
  }
  async start(listener: SourceListener): Promise<void> {
    this.#listener = listener;
    let started = false;
    await this.#inner.start((event) => {
      if (!started) return listener(event);
      this.#pending.push(event);
      this.#timer ??= setTimeout(() => this.#flush(), 100);
    });
    started = true;
  }
  async scan(): Promise<boolean> {
    this.#flush();
    return true;
  }
  async stop(): Promise<void> {
    clearTimeout(this.#timer);
    await this.#inner.stop();
  }
  #flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const event of this.#pending.splice(0)) this.#listener?.(event);
  }
}

/**
 * The fake driver, whose probe, reset and eFuse read end with the chip's reset: the port leaves the bus before the
 * call returns, and comes back 50 ms after it as the other of ttyACM0 and ttyACM4. On the Raspberry Pi the port
 * left 0.08 to 0.27 s after esptool's watchdog reset, while esptool still ran, and came back around its exit; the
 * last step's return arrives after the cleanup has let the board go, as it did there.
 */
function reenumerating(devices: FakeDeviceSource, fake: FakeDriver) {
  const state = { on: false, tty: CDC.tty, ports: [] as { op: string; port: string }[] };
  const resets = <A extends unknown[], T>(op: string, call: (target: DriverTarget, ...rest: A) => Promise<T>) => {
    return async (target: DriverTarget, ...rest: A): Promise<T> => {
      if (state.on) state.ports.push({ op, port: target.port });
      const result = await call(target, ...rest);
      if (state.on) {
        devices.unplug(CDC.usbPath);
        state.tty = state.tty === "ttyACM0" ? "ttyACM4" : "ttyACM0";
        const tty = state.tty;
        setTimeout(() => devices.plug({ ...CDC, tty }), 50);
      }
      return result;
    };
  };
  const readEfuse = fake.readEfuse?.bind(fake);
  if (readEfuse === undefined) throw new Error("the fake driver reads eFuses");
  const driver: Driver = {
    family: fake.family,
    capabilities: fake.capabilities,
    match: (device) => fake.match(device),
    fingerprintOf: (device) => fake.fingerprintOf(device),
    probe: resets("probe", (target, call: DriverCall) => fake.probe(target, call)),
    reset: resets("reset", (target, call: DriverCall) => fake.reset(target, call)),
    enterBootloader: (target, call) => fake.enterBootloader(target, call),
    flash: (target, image, call, options) => fake.flash(target, image, call, options),
    readEfuse: resets("readEfuse", (target, call: DriverCall) => readEfuse(target, call)),
  };
  return { driver, state };
}

describe("a cleanup on a board whose port re-enumerates on reset", () => {
  it("waits for the port between the steps and ends free, each step on the tty the port came back as", async () => {
    const devices = FakeDeviceSource.uh720();
    devices.plug(CDC);
    const fake = new FakeDriver().answer(CDC.usbPath, { chip: "esp32s3", mac: MAC });
    const { driver, state } = reenumerating(devices, fake);
    const { server, logger } = await startTestServer({
      devices: new LateSource(devices),
      drivers: [driver],
      healthcheck: false,
      pipeline: true,
    });
    await server.boards.settled();
    const row = server.repo.db.select().from(board).get();
    if (row === undefined) throw new Error("no board");
    expect(row).toMatchObject({ status: "free", chip: "esp32s3" });
    server.repo.db.update(boardSettings).set({ cleanup: "reset" }).where(eq(boardSettings.boardId, row.id)).run();

    state.on = true;
    const result = await server.cleanup.request(row.id, "reset");

    expect(result.outcome).toEqual({ status: "free" });
    expect(state.ports).toEqual([
      { op: "probe", port: "/dev/ttyACM0" },
      { op: "readEfuse", port: "/dev/ttyACM4" },
      { op: "reset", port: "/dev/ttyACM0" },
    ]);
    const messages = logger.lines.map((line) => line.message);
    expect(messages.filter((message) => message.startsWith(`cleanup of ${row.id}:`))).toEqual([]);
    expect(messages).toContain(`cleanup of ${row.id} (reset): done`);
    expect(messages.some((message) => message.startsWith("board removed:"))).toBe(false);
    // The port the last reset took away comes back to the board's window after the cleanup ended.
    await eventually(() => server.boards.interfaceOf(row.id, "usb-cdc")?.tty === "/dev/ttyACM4");
    expect(server.repo.db.select().from(board).where(eq(board.id, row.id)).get()?.status).toBe("free");
    expect(logger.lines.some((line) => line.message.startsWith("board removed:"))).toBe(false);
    expect(fake.callsOf("probe")).toHaveLength(2);
  });
});
