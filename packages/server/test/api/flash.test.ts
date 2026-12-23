import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FarmEvent,
  FlashResultSchema,
  LeaseRequestResultSchema,
  type LogEntry,
  LogReadSchema,
  ResetResultSchema,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_PARTS, receiveUpload, UPLOADS_DIR } from "../../src/api/flash.ts";
import { FakeClock } from "../../src/clock.ts";
import { boardHealth, leaseItem, operation } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import type { UsbReset } from "../../src/devices/usb-reset.ts";
import { FLASHER_ARGS } from "../../src/drivers/esp/image.ts";
import { FakeDriver, type FakeDriverOptions } from "../../src/drivers/fake.ts";
import { flashTimeoutMs, RETURN_WAIT_MS } from "../../src/leases/board-operations.ts";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import type { LineState } from "../../src/serial/transport.ts";
import { EspResetDetector } from "../../src/tunnel/esp-reset-detector.ts";
import { eventually, startTestServer } from "../helpers.ts";

const TTY = "/dev/ttyUSB0";
const BANNER = "ets Jun  8 2016 00:22:57\r\n\r\nrst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\n";
const BOOTLOADER = "I (31) boot: ESP-IDF v5.4 2nd stage bootloader\r\nI (120) boot: Loaded app\r\nentry 0x40080000\r\n";
const DOWNLOAD =
  "rst:0x1 (POWERON_RESET),boot:0x3 (DOWNLOAD_BOOT(UART0/UART1/SDIO_REI_REO_V2))\r\nwaiting for download\r\n";
const APP = "I (300) app: hello at 921600\r\n";
const FIXTURES = join(import.meta.dirname, "../fixtures/images");

const MAC = "7c:df:a1:00:00:01";
const USB_PATH = "1-2.2";
/** An ESP32-C3 on its USB-Serial/JTAG, as the device source shows it after a re-enumeration onto `tty`. */
const jtag = (tty: string) => ({ usbPath: USB_PATH, vid: "303a", pid: "1001", tty, serial: MAC.toUpperCase() });
/** An Arduino sketch with its own USB stack (TinyUSB) on an ESP32-S3: `usb-cdc` under the USB-Serial/JTAG ID. */
const sketch = (tty: string) => ({ ...jtag(tty), product: "ESP32S3_DEV", serial: MAC.replaceAll(":", "") });

/**
 * A server with one ESP32 on a CP2102 (or, with `native`, an ESP32-C3 on its USB-Serial/JTAG, and with `native`
 * `"usb-cdc"` an ESP32-S3 running an Arduino sketch on its USB-OTG port) and a fake board
 * behind its tty: a reset with the lines prints the ROM banner and the bootloader at 115200 and then the
 * application at 921600, or waits in download mode; bytes sent at a baud rate the port does not use arrive as
 * garbage, as on a real UART.
 */
async function setup(
  driverOptions: FakeDriverOptions = {},
  native: boolean | "usb-cdc" = false,
  usb: { refuseLines?: (lines: LineState) => void; usbReset?: UsbReset } = {},
) {
  const clock = new FakeClock();
  const devices = FakeDeviceSource.uh720();
  const usbPath = USB_PATH;
  const tty = native ? "/dev/ttyACM0" : TTY;
  devices.plug(
    native === "usb-cdc"
      ? sketch("ttyACM0")
      : native
        ? jtag("ttyACM0")
        : { usbPath, vid: "10c4", pid: "ea60", tty: "ttyUSB0" },
  );
  const chip = native === "usb-cdc" ? "esp32s3" : native ? "esp32c3" : "esp32";
  const driver = new FakeDriver(driverOptions).answer(usbPath, { chip, mac: MAC, flashSize: 4 * 1024 * 1024 });
  const transports = new FakeTransports();
  const detector = new EspResetDetector();
  let portBaud = 115200;
  const send = (text: string, baud: number) =>
    transports.emit(tty, portBaud === baud ? text : Buffer.alloc(text.length, 0xff));
  let app = false;
  transports.listen((call) => {
    if (call.path !== tty) return;
    if (call.op === "open") portBaud = call.baud;
    if (call.op === "baud") {
      portBaud = call.baud;
      if (app) {
        app = false;
        send(APP, 921600);
      }
    }
    if (call.op !== "lines") return;
    const reset = detector.change(call.lines);
    if (reset === "run") {
      send(BANNER + BOOTLOADER, 115200);
      app = true;
    } else if (reset === "bootloader") send(DOWNLOAD, 115200);
  });
  const { server, dataDir } = await startTestServer({
    clock,
    devices,
    drivers: [driver],
    openTransport: async (options, handlers) => {
      const transport = await transports.open(options, handlers);
      const { refuseLines } = usb;
      if (refuseLines === undefined || options.path !== tty) return transport;
      const set = transport.setLines.bind(transport);
      vi.spyOn(transport, "setLines").mockImplementation(async (lines) => {
        refuseLines(lines);
        return set(lines);
      });
      return transport;
    },
    ...(usb.usbReset && { usbReset: usb.usbReset }),
  });
  await server.boards.settled();
  const grant = LeaseRequestResultSchema.parse(
    await (
      await fetch(`${server.url}/api/v1/leases`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ selector: { chip } }),
      })
    ).json(),
  );
  if (grant.kind !== "lease") throw new Error("expected a lease");
  const id = grant.lease.id;
  const boardId = grant.lease.items[0]?.board.id ?? "";
  await server.recordings.readyPort(id, boardId);
  const events: FarmEvent[] = [];
  server.engine.scheduler.subscribe((event) => events.push(event));

  /** Waits for `work` while moving the fake clock, so resets and capture windows run out. */
  const drive = async <T>(work: Promise<T>): Promise<T> => {
    let done = false;
    work.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      },
    );
    await eventually(() => {
      if (!done) clock.advance(100);
      return done;
    }, 10_000);
    return work;
  };
  const flash = (form: FormData) => fetch(`${server.url}/api/v1/leases/${id}/flash`, { method: "POST", body: form });
  const post = (path: string, body: unknown) =>
    fetch(`${server.url}/api/v1/leases/${id}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return {
    server,
    dataDir,
    clock,
    devices,
    driver,
    transports,
    tty,
    events,
    id,
    boardId,
    drive,
    flash,
    post,
    lease: () => server.engine.getLease(id),
    lines: () => transports.calls.flatMap((call) => (call.op === "lines" ? [call.lines] : [])),
  };
}

/** A form with a single `.bin` and the text fields in `fields`. */
function binForm(fields: Record<string, string>, data = new Uint8Array(4096).fill(0xe9)) {
  const form = new FormData();
  form.append("image", new Blob([data]), "app.bin");
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  return form;
}

/** A form with an ESP-IDF build directory whose `flasher_args.json` is `args`. */
function buildForm(args: unknown) {
  const form = new FormData();
  form.append("files", new Blob([JSON.stringify(args)]), FLASHER_ARGS);
  for (const name of ["bootloader/bootloader.bin", "partition_table/partition-table.bin", "hello_world.bin"]) {
    form.append("files", new Blob([readFileSync(join(FIXTURES, "build", name))]), name);
  }
  return form;
}

const text = (entries: LogEntry[]) =>
  entries.map((entry) => (entry.kind === "line" ? entry.text : `[${entry.marker} ${entry.detail ?? ""}]`)).join("\n");

it("flashes a .bin at 0x10000 and captures the ROM banner from a reset done on the open port", async () => {
  const t = await setup();
  const response = await t.drive(t.flash(binForm({ offset: "0x10000", capture: "10" })));
  expect(response.status).toBe(200);
  const result = FlashResultSchema.parse(await response.json());
  expect(result).toMatchObject({ boardId: t.boardId, written: [{ offset: 0x10000, size: 4096 }], verified: true });
  const [call] = t.driver.callsOf("flash");
  expect(call?.options).toEqual({ reset: false });
  expect(call?.image?.parts.map((part) => part.offset)).toEqual([0x10000]);
  expect(t.lines()).toEqual([
    // Released when the lease's port opened, and again when it reopened after the driver's flash.
    { dtr: false, rts: false },
    { dtr: false, rts: false },
    // The reset on the open port.
    { dtr: false, rts: true },
    { dtr: false, rts: false },
  ]);
  const log = result.capture?.log;
  if (log?.format !== "lines") throw new Error("expected a lines capture");
  expect(result.capture?.from).toBe(result.logCursor);
  expect(result.capture?.duration).toBe(10);
  expect(log.entries[0]).toMatchObject({ kind: "marker", marker: "reset", detail: "run" });
  expect(text(log.entries)).toContain("rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)");
  expect(t.lease()?.state).toBe("active");
  const started = t.events.find((event) => event.type === "lease.operation.started");
  const finished = t.events.find((event) => event.type === "lease.operation.finished");
  expect(started?.data).toMatchObject({ leaseId: t.id, operation: { id: result.operationId, kind: "flash" } });
  expect(finished?.data).toMatchObject({ operationId: result.operationId, ok: true, error: null });
  const row = t.server.repo.db.select().from(operation).where(eq(operation.id, result.operationId)).get();
  expect(row).toMatchObject({ kind: "flash", state: "succeeded" });
  // The written range waits on the lease item for the cleanup's partial erase, and counts in flash health (U15).
  const item = t.server.repo.db.select().from(leaseItem).where(eq(leaseItem.leaseId, t.id)).get();
  expect(item?.flashRegions).toEqual([{ offset: 0x10000, size: 4096 }]);
  const health = t.server.repo.db.select().from(boardHealth).where(eq(boardHealth.boardId, t.boardId)).get();
  expect(health).toMatchObject({ flashWrites: 1, lastVerifyOk: true });
});

it("flashes a build directory by its flasher_args.json, without a capture", async () => {
  const t = await setup();
  // The fixture is a build for an ESP32-C6; the board here is an ESP32.
  const args = JSON.parse(readFileSync(join(FIXTURES, "build", FLASHER_ARGS), "utf8"));
  args.extra_esptool_args.chip = "esp32";
  const response = await t.drive(t.flash(buildForm(args)));
  expect(response.status).toBe(200);
  const result = FlashResultSchema.parse(await response.json());
  expect(result.capture).toBeNull();
  expect(result.written.map((region) => region.offset)).toEqual([0x0, 0x8000, 0x10000]);
  expect(t.driver.callsOf("flash")).toHaveLength(1);
});

it("switches from the bootloader's 115200 to the application's 921600 when the pattern appears", async () => {
  const t = await setup();
  const form = binForm({ offset: "0x10000", capture: "5", appBaud: "921600", baudSwitchPattern: "entry 0x" });
  const response = await t.drive(t.flash(form));
  expect(response.status).toBe(200);
  const log = FlashResultSchema.parse(await response.json()).capture?.log;
  if (log?.format !== "lines") throw new Error("expected a lines capture");
  const captured = text(log.entries);
  expect(captured).toContain("rst:0x1 (POWERON_RESET)");
  expect(captured).toContain("entry 0x40080000");
  expect(captured).toContain("[baud 921600]");
  expect(captured).toContain("I (300) app: hello at 921600");
  expect(captured).not.toContain("�");
});

it("captures raw bytes when asked", async () => {
  const t = await setup();
  const response = await t.drive(t.flash(binForm({ offset: "0x10000", capture: "2", format: "raw" })));
  const log = FlashResultSchema.parse(await response.json()).capture?.log;
  if (log?.format !== "raw") throw new Error("expected a raw capture");
  expect(Buffer.from(log.data, "base64").toString()).toContain("rst:0x1 (POWERON_RESET)");
});

it("refuses a flash on a board without the flash capability", async () => {
  const t = await setup({ capabilities: { reset: true, bootloader: true, flash: false, power_cycle: "emulated" } });
  const response = await t.flash(binForm({ offset: "0x10000" }));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: { code: "capability_missing", details: { capability: "flash" } },
  });
  expect(t.driver.callsOf("flash")).toHaveLength(0);
});

it("answers board_busy_operation to a second operation while a flash runs, and drops tunnel input", async () => {
  const t = await setup();
  const release = t.driver.holdNext("flash");
  const first = t.flash(binForm({ offset: "0x10000" }));
  await eventually(() => t.lease()?.state === "busy");
  expect(t.lease()?.idleExpiresAt).toBeNull();
  for (const second of [
    t.flash(binForm({ offset: "0x10000" })),
    t.post("/reset", { mode: "normal" }),
    t.post("/power", { action: "cycle" }),
  ]) {
    const response = await second;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: "board_busy_operation",
        message: `A flash of ${t.boardId} is running, and a lease runs one operation at a time.`,
      },
    });
  }
  expect(t.server.engine.acceptsTunnelInput(t.id)).toBe(false);
  release();
  expect((await t.drive(first)).status).toBe(200);
  expect(t.lease()?.state).toBe("active");
  expect(t.driver.callsOf("flash")).toHaveLength(1);
});

it("refuses a second upload to the same lease while the first is still arriving, before reading it", async () => {
  const t = await setup();
  const first = httpRequest(new URL(`${t.server.url}/api/v1/leases/${t.id}/flash`), {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=x" },
  });
  const answered = new Promise<number>((resolve, reject) => {
    first.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    first.on("error", reject);
  });
  first.write('--x\r\nContent-Disposition: form-data; name="offset"\r\n\r\n0x10000\r\n');
  // The first upload has started once its directory exists.
  const uploads = () => (existsSync(join(t.dataDir, UPLOADS_DIR)) ? readdirSync(join(t.dataDir, UPLOADS_DIR)) : []);
  await eventually(() => uploads().length === 1);
  const second = await t.flash(binForm({ offset: "0x10000" }));
  expect(second.status).toBe(409);
  expect(await second.json()).toMatchObject({
    error: {
      code: "board_busy_operation",
      message: `A flash of ${t.boardId} is running, and a lease runs one operation at a time.`,
    },
  });
  first.end(
    '--x\r\nContent-Disposition: form-data; name="image"; filename="app.bin"\r\n\r\n' +
      "\xe9".repeat(64) +
      "\r\n--x--\r\n",
  );
  expect(await t.drive(answered)).toBe(200);
  expect(uploads()).toEqual([]);
});

it("answers flash_failed with esptool's message and keeps the lease active", async () => {
  const t = await setup();
  const message = "A fatal error occurred: Failed to connect to ESP32: No serial data received.";
  t.driver.failNext("flash", message);
  const response = await t.drive(t.flash(binForm({ offset: "0x10000" })));
  expect(response.status).toBe(502);
  const body = (await response.json()) as { error: { code: string; message: string } };
  expect(body.error.code).toBe("flash_failed");
  expect(body.error.message).toContain(message);
  expect(t.lease()).toMatchObject({ state: "active", ended: null });
  const finished = t.events.find((event) => event.type === "lease.operation.finished");
  expect(finished?.data).toMatchObject({ ok: false, error: { code: "flash_failed" } });
  expect(t.server.repo.db.select().from(operation).all()).toMatchObject([
    { state: "failed", errorCode: "flash_failed" },
  ]);
  // A failed write may have written part of the range: the cleanup erases it, but no write is counted.
  const item = t.server.repo.db.select().from(leaseItem).where(eq(leaseItem.leaseId, t.id)).get();
  expect(item?.flashRegions).toEqual([{ offset: 0x10000, size: 4096 }]);
  const health = t.server.repo.db.select().from(boardHealth).where(eq(boardHealth.boardId, t.boardId)).get();
  expect(health?.flashWrites ?? 0).toBe(0);
  // The session log shows where the flash failed.
  const log = LogReadSchema.parse(await (await fetch(`${t.server.url}/api/v1/leases/${t.id}/log`)).json());
  if (log.format !== "lines") throw new Error("expected lines");
  expect(text(log.entries)).toContain(`[reset bootloader; failed: ${message}]`);
});

it("says the image was written when only the reset into it fails", async () => {
  const t = await setup();
  const stop = t.transports.listen((call) => {
    if (call.path === TTY && call.op === "lines" && call.lines.rts) t.transports.lose(TTY);
  });
  const response = await t.drive(t.flash(binForm({ offset: "0x10000" })));
  stop();
  expect(response.status).toBe(502);
  const body = (await response.json()) as { error: { code: string; message: string; details?: unknown } };
  expect(body.error).toMatchObject({
    code: "operation_failed",
    reason: "reset_failed",
    retryable: false,
    details: { written: true },
  });
  expect(body.error.message).toContain("The image was written and verified, but the reset into it failed");
  expect(body.error.message).not.toContain("POST /leases");
  expect(t.lease()).toMatchObject({ state: "active", ended: null });
});

it("ends the message of a failed reset with one full stop when the transport's message has one (#195)", async () => {
  const t = await setup();
  const stop = t.transports.listen((call) => {
    if (call.path === TTY && call.op === "lines") throw new Error("TIOCMSET failed: Broken pipe.");
  });
  const response = await t.drive(t.flash(binForm({ offset: "0x10000" })));
  stop();
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    error: {
      reason: "reset_failed",
      message: "The image was written and verified, but the reset into it failed: TIOCMSET failed: Broken pipe.",
    },
  });
});

it("says the image was written when the USB-Serial/JTAG device goes away before the reset into it", async () => {
  // The device goes away at the first change of the lines, the release that lets the chip's backlog through, before
  // the sequence's first step: the chip has not restarted, so the reset failed.
  const t = await setup({}, true);
  const stop = t.transports.listen((call) => {
    if (call.path === t.tty && call.op === "lines") t.transports.lose(t.tty);
  });
  const response = await t.drive(t.flash(binForm({ offset: "0x10000" })));
  stop();
  expect(response.status).toBe(502);
  const body = (await response.json()) as { error: { code: string; message: string; details?: unknown } };
  expect(body.error).toMatchObject({ code: "operation_failed", reason: "reset_failed", details: { written: true } });
  expect(body.error.message).toContain("The image was written and verified, but the reset into it failed");
  expect(t.driver.callsOf("flash")[0]?.options).toEqual({ reset: false });
  expect(t.lease()).toMatchObject({ state: "active", ended: null });
});

it("resets a board on USB-Serial/JTAG on the open port, so the capture holds its first lines (#167)", async () => {
  // Reset by esptool, firmware that printed for a quarter of a second after boot was done before the port reopened.
  const t = await setup({}, true);
  const flash = vi.spyOn(t.driver, "flash");
  const response = await t.drive(t.flash(binForm({ offset: "0x10000", capture: "10" })));
  expect(response.status).toBe(200);
  const result = FlashResultSchema.parse(await response.json());
  expect(t.driver.callsOf("flash")[0]?.options).toEqual({ reset: false });
  // A leased board's flash that leaves the chip in its bootloader gets no `current`, so the esp driver never follows
  // a successor with a 1200 baud touch here, which would leave the "force download boot" bit that only a watchdog
  // reset clears.
  expect(flash.mock.calls[0]?.[0].current).toBeUndefined();
  // No line change at the opens (USB-Serial/JTAG gets none); on the port just reopened both lines released, which
  // hands over the chip's backlog before the reset's marker, then esptool's USB hard reset.
  expect(t.lines()).toEqual([
    { dtr: false, rts: false },
    { dtr: false, rts: true },
    { dtr: false, rts: false },
  ]);
  const log = result.capture?.log;
  if (log?.format !== "lines") throw new Error("expected a lines capture");
  expect(log.entries[0]).toMatchObject({ kind: "marker", marker: "reset", detail: "run" });
  expect(text(log.entries)).toContain("rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)");
  expect(text(log.entries)).toContain("I (120) boot: Loaded app");

  const reset = ResetResultSchema.parse(await (await t.drive(t.post("/reset", { mode: "normal", capture: 5 }))).json());
  expect(t.driver.callsOf("reset")).toHaveLength(0);
  if (reset.capture?.log.format !== "lines") throw new Error("expected a lines capture");
  expect(text(reset.capture.log.entries)).toContain("rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)");
  expect(text(reset.capture.log.entries)).toContain("I (120) boot: Loaded app");
});

it("captures what a USB-Serial/JTAG board prints after it re-enumerates during the reset", async () => {
  // Firmware with its own USB stack takes the bus once the chip restarts: the reset is done, and the capture goes on
  // on the device that takes its place.
  const t = await setup({}, true);
  const stop = t.transports.listen((call) => {
    if (call.op === "lines" && call.lines.rts) {
      t.transports.lose(t.tty);
      t.devices.plug(jtag("ttyACM1"));
    }
    if (call.op === "open" && call.path === "/dev/ttyACM1") {
      setTimeout(() => t.transports.emit("/dev/ttyACM1", "I (300) app: back on the bus\r\n"), 0);
    }
  });
  const response = await t.drive(t.flash(binForm({ offset: "0x10000", capture: "10" })));
  stop();
  expect(response.status).toBe(200);
  const result = FlashResultSchema.parse(await response.json());
  const log = result.capture?.log;
  if (log?.format !== "lines") throw new Error("expected a lines capture");
  expect(text(log.entries)).toContain("[interface_changed /dev/ttyACM1 (usb-serial-jtag)]");
  expect(text(log.entries)).toContain("I (300) app: back on the bus");
  expect(t.lease()?.state).toBe("active");
  expect(result.warning).toBeNull();
});

/** What a warning says after the tty of the device that left (#182). */
const AWAY =
  "left after the reset and has not come back within 5 s: the board may have been unplugged, its hub reset or its power cut, or its firmware took over the USB port.";

it("warns when the USB-Serial/JTAG device that left during the reset has not come back (#182)", async () => {
  // The reset counts as done once the device leaves after its first step, whatever made it leave: unplugged, a hub
  // reset, the slot's power cut. The image is written, so the answer is no error, but it says the board is away.
  // The device goes from the device source too, as a real one does, so the registry's 10 s window runs meanwhile.
  for (const capture of [null, "1", "8"] as const) {
    const t = await setup({}, true);
    const stop = t.transports.listen((call) => {
      if (call.op === "lines" && call.lines.rts) {
        t.transports.lose(t.tty);
        t.devices.unplug(USB_PATH);
      }
    });
    const start = t.clock.monotonic();
    const response = await t.drive(t.flash(binForm({ offset: "0x10000", ...(capture && { capture }) })));
    stop();
    expect(response.status).toBe(200);
    const result = FlashResultSchema.parse(await response.json());
    expect(result.verified).toBe(true);
    expect(result.warning).toBe(`The image is written and verified, but the board's USB device ${t.tty} ${AWAY}`);
    // It waited RETURN_WAIT_MS after the reset, or the capture's window when that is longer.
    const waited = t.clock.monotonic() - start;
    expect({ capture, waited: waited >= RETURN_WAIT_MS }).toEqual({ capture, waited: true });
    expect(waited).toBeLessThan((capture === "8" ? 8_000 : RETURN_WAIT_MS) + 1_000);
    // The wait ends before the registry's window, which would end the lease with board_removed.
    expect(t.lease()?.ended).toBeNull();
    // The lease operation's event says so too.
    const finished = t.events.find((event) => event.type === "lease.operation.finished");
    expect(finished).toMatchObject({ level: "warning", data: { ok: true, warning: result.warning } });
  }
});

it("says nothing when the USB-Serial/JTAG device that left during the reset comes back in time", async () => {
  const t = await setup({}, true);
  const stop = t.transports.listen((call) => {
    if (call.op === "lines" && call.lines.rts) {
      t.transports.lose(t.tty);
      t.devices.unplug(USB_PATH);
      // Firmware with its own USB stack is back on the bus 3 s later.
      t.clock.setTimeout(() => t.devices.plug(jtag("ttyACM1")), 3_000);
    }
  });
  const response = await t.drive(t.post("/reset", { mode: "normal" }));
  stop();
  expect(response.status).toBe(200);
  const result = ResetResultSchema.parse(await response.json());
  expect(result.warning).toBeNull();
  const log = LogReadSchema.parse(
    await (await fetch(`${t.server.url}/api/v1/leases/${t.id}/log?since=${result.logCursor}`)).json(),
  );
  if (log.format !== "lines") throw new Error("expected lines");
  expect(text(log.entries)).toContain("[interface_changed /dev/ttyACM1 (usb-serial-jtag)]");
  expect(t.lease()?.ended).toBeNull();
  const finished = t.events.find((event) => event.type === "lease.operation.finished");
  expect(finished?.level).toBe("info");
  expect(finished?.data).not.toHaveProperty("warning");
});

it("waits for a board that a reset through the driver took off the bus, and warns when it stays away", async () => {
  // Without a line sequence the driver resets the board with the port lent to it; a device that re-enumerates after
  // the port's reopen attempts leaves the port gone until the registry reports it back.
  for (const back of [true, false]) {
    const t = await setup({ lines: false }, true);
    vi.spyOn(t.driver, "reset").mockImplementation(async () => {
      t.devices.unplug(USB_PATH);
      if (back) t.clock.setTimeout(() => t.devices.plug(jtag("ttyACM1")), 3_000);
    });
    const response = await t.drive(t.post("/reset", { mode: "normal" }));
    expect(response.status).toBe(200);
    const result = ResetResultSchema.parse(await response.json());
    expect({ back, warning: result.warning }).toEqual({
      back,
      warning: back ? null : `The board's USB device ${t.tty} ${AWAY}`,
    });
    expect(t.lease()?.ended).toBeNull();
  }
});

it("warns after a reset whose USB-Serial/JTAG device left and stayed away", async () => {
  const t = await setup({}, true);
  const stop = t.transports.listen((call) => {
    if (call.op === "lines" && call.lines.rts) {
      t.transports.lose(t.tty);
      t.devices.unplug(USB_PATH);
    }
  });
  const response = await t.drive(t.post("/reset", { mode: "normal", capture: 2 }));
  stop();
  expect(response.status).toBe(200);
  const result = ResetResultSchema.parse(await response.json());
  expect(result.warning).toBe(`The board's USB device ${t.tty} ${AWAY}`);
  if (result.capture?.log.format !== "lines") throw new Error("expected a lines capture");
  expect(text(result.capture.log.entries)).toContain(`[interface_changed ${t.tty} disconnected]`);
  expect(t.lease()?.ended).toBeNull();
});

/**
 * An ESP32-S3 whose sketch took the USB port without the host seeing a disconnect (#194): from the moment `silent` is
 * set, the USB-Serial/JTAG tty refuses every line change, and a reset from the host brings up the sketch's device.
 */
async function setupSilent() {
  const state = { silent: false, resets: 0 };
  const t: Awaited<ReturnType<typeof setup>> = await setup({}, true, {
    refuseLines: (lines) => {
      if (state.silent) throw new Error("TIOCMSET failed: Broken pipe.");
      if (lines.rts) state.silent = true;
    },
    usbReset: async () => {
      if (!state.silent) return "unchanged";
      state.silent = false;
      state.resets++;
      t.transports.lose(t.tty);
      t.devices.unplug(USB_PATH);
      t.clock.setTimeout(() => t.devices.plug(sketch("ttyACM1")), 500);
      return "left";
    },
  });
  return { ...t, state };
}

it("answers verified when the new firmware took the USB port and the host saw no disconnect (#194)", async () => {
  const t = await setupSilent();
  const response = await t.drive(t.flash(binForm({ offset: "0x10000", capture: "3" })));
  expect(response.status).toBe(200);
  const result = FlashResultSchema.parse(await response.json());
  expect(result).toMatchObject({ verified: true, warning: null });
  expect(t.state.resets).toBe(1);
  expect(t.driver.callsOf("flash")).toHaveLength(1);
  if (result.capture?.log.format !== "lines") throw new Error("expected a lines capture");
  expect(text(result.capture.log.entries)).toContain("[interface_changed /dev/ttyACM1 (usb-cdc)]");
  expect(t.lease()).toMatchObject({ state: "active", ended: null });
});

it("resets a board that stopped answering earlier through the interface it comes back with (#194)", async () => {
  const t = await setupSilent();
  t.state.silent = true;
  const reset = vi.spyOn(t.driver, "reset").mockImplementation(async () => {
    // The capture's window opens after this reset, not at the first try.
    t.clock.setTimeout(() => t.transports.emit("/dev/ttyACM1", "I (300) app: sketch is back\r\n"), 1_000);
  });
  const response = await t.drive(t.post("/reset", { mode: "normal", capture: 2 }));
  expect(response.status).toBe(200);
  const result = ResetResultSchema.parse(await response.json());
  expect(result.warning).toBeNull();
  expect(t.state.resets).toBe(1);
  expect(reset.mock.calls.map(([target]) => target.port)).toEqual(["/dev/ttyACM1"]);
  if (result.capture?.log.format !== "lines") throw new Error("expected a lines capture");
  expect(text(result.capture.log.entries)).toContain("I (300) app: sketch is back");
  expect(t.lease()?.ended).toBeNull();
});

it("writes the image again on the device that comes back after the driver reset the USB device (#194)", async () => {
  const t = await setupSilent();
  const message = "esptool write-flash failed: exit code 1";
  t.driver.failNext("flash", message, "usb_reset");
  const release = t.driver.holdNext("flash");
  const flashing = t.flash(binForm({ offset: "0x10000" }));
  await eventually(() => t.driver.callsOf("flash").length === 1);
  t.devices.unplug(USB_PATH);
  t.clock.setTimeout(() => t.devices.plug(sketch("ttyACM1")), 500);
  release();
  const response = await t.drive(flashing);
  expect(response.status).toBe(200);
  expect(FlashResultSchema.parse(await response.json())).toMatchObject({ verified: true, warning: null });
  // The sketch's own USB has no line sequence, so the driver resets it into the new firmware.
  expect(t.driver.callsOf("flash").map(({ port, options }) => ({ port, options }))).toEqual([
    { port: "/dev/ttyACM0", options: { reset: false } },
    { port: "/dev/ttyACM1", options: { reset: true } },
  ]);
  // The range is on the lease item once.
  const item = t.server.repo.db.select().from(leaseItem).where(eq(leaseItem.leaseId, t.id)).get();
  expect(item?.flashRegions).toEqual([{ offset: 0x10000, size: 4096 }]);
});

it("keeps the first failure when the board does not come back after the USB reset (#194)", async () => {
  const t = await setup({}, true);
  t.driver.failNext("flash", "esptool write-flash failed: exit code 1", "usb_reset");
  const release = t.driver.holdNext("flash");
  const flashing = t.flash(binForm({ offset: "0x10000" }));
  await eventually(() => t.driver.callsOf("flash").length === 1);
  t.transports.lose(t.tty);
  t.devices.unplug(USB_PATH);
  release();
  const response = await t.drive(flashing);
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({ error: { code: "flash_failed" } });
  expect(t.driver.callsOf("flash")).toHaveLength(1);
});

it("gives the port its device back when the USB reset leaves the same device (#194)", async () => {
  // The kernel keeps the device number, and no scan saw the tty go: the device source reports nothing.
  let resets = 0;
  const t: Awaited<ReturnType<typeof setup>> = await setup({}, true, {
    refuseLines: () => {
      if (resets === 0) throw new Error("TIOCMSET failed: Broken pipe.");
    },
    usbReset: async () => {
      resets++;
      t.transports.lose(t.tty);
      t.transports.restore(t.tty);
      return "reset";
    },
  });
  const response = await t.drive(t.post("/reset", { mode: "normal", capture: 1 }));
  expect(response.status).toBe(200);
  const result = ResetResultSchema.parse(await response.json());
  if (result.capture?.log.format !== "lines") throw new Error("expected a lines capture");
  expect(text(result.capture.log.entries)).toContain("rst:0x1 (POWERON_RESET)");
  expect(resets).toBe(1);
  const log = LogReadSchema.parse(await (await fetch(`${t.server.url}/api/v1/leases/${t.id}/log`)).json());
  if (log.format !== "lines") throw new Error("expected lines");
  expect(text(log.entries)).toContain(
    `[interface_changed ${t.tty} disconnected]\n[interface_changed ${t.tty} (usb-serial-jtag)]`,
  );
});

it("refuses flasher_args.json paths outside the build directory before esptool runs", async () => {
  const t = await setup();
  for (const file of ["../../data/boardyard.db", "/data/auth-secret"]) {
    const response = await t.flash(
      buildForm({ flash_files: { "0x10000": file }, extra_esptool_args: { chip: "esp32" } }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("invalid_request");
    expect(body.error.message).toContain(JSON.stringify(file));
  }
  const form = new FormData();
  form.append("files", new Blob(["{}"]), FLASHER_ARGS);
  form.append("files", new Blob([new Uint8Array(16)]), "../escape.bin");
  const response = await t.flash(form);
  expect(response.status).toBe(400);
  expect(t.driver.callsOf("flash")).toHaveLength(0);
});

it("refuses a .bin built for another chip before esptool runs (#220)", async () => {
  const t = await setup();
  // The first bytes of an ESP32-C6 application; the board is an ESP32.
  const data = new Uint8Array(4096);
  data.set(Buffer.from("e905021036038040ee0000000d000000", "hex"));
  const response = await t.flash(binForm({ offset: "0x10000" }, data));
  expect(response.status).toBe(400);
  expect(((await response.json()) as { error: unknown }).error).toMatchObject({
    code: "invalid_request",
    message: "The build is for esp32c6, and the board is an esp32.",
    hint: "Build for esp32 (idf.py set-target esp32), or lease an esp32c6 board for this build.",
  });
  expect(t.driver.callsOf("flash")).toHaveLength(0);
  expect(t.lease()?.state).toBe("active");
});

it("answers a refusal that follows a large file, removes the upload and takes the next flash (#216)", async () => {
  const t = await setup();
  const refusals: [message: string, add: (form: FormData) => void][] = [
    ["The build directory has app.bin twice.", (form) => form.append("files", new Blob(["x"]), "app.bin")],
    ["leaves the build directory with ..", (form) => form.append("files", new Blob(["x"]), "../data.bin")],
    ["is an absolute path", (form) => form.append("files", new Blob(["x"]), "/data.bin")],
    ["The field board is longer than 4096 bytes.", (form) => form.append("board", "x".repeat(5000))],
    [
      `The upload has more than ${MAX_UPLOAD_PARTS} parts.`,
      (form) => {
        for (let n = 0; n < MAX_UPLOAD_PARTS; n++) form.append("files", new Blob(["x"]), `${n}.bin`);
      },
    ],
  ];
  for (const [message, add] of refusals) {
    const form = new FormData();
    form.append("files", new Blob([new Uint8Array(1_000_000)]), "app.bin");
    add(form);
    const response = await t.flash(form);
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("invalid_request");
    expect(body.error.message).toContain(message);
    expect(readdirSync(join(t.dataDir, UPLOADS_DIR))).toEqual([]);
  }
  expect(t.driver.callsOf("flash")).toHaveLength(0);
  expect((await t.drive(t.flash(binForm({ offset: "0x10000" })))).status).toBe(200);
});

it("refuses a body that passes the limit right after a large file (#216)", async () => {
  const form = new FormData();
  form.append("files", new Blob([new Uint8Array(1_000_000)]), "app.bin");
  form.append("files", new Blob([new Uint8Array(100_000)]), "data.bin");
  const dir = mkdtempSync(join(tmpdir(), "boardyard-upload-"));
  try {
    const request = new Request("http://farm.example/", { method: "POST", body: form });
    await expect(receiveUpload(request, dir, 1_050_000)).rejects.toMatchObject({ code: "payload_too_large" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("answers internal_error when a file cannot be written while the body arrives, and takes the next flash", async () => {
  const t = await setup();
  const uploads = () => (existsSync(join(t.dataDir, UPLOADS_DIR)) ? readdirSync(join(t.dataDir, UPLOADS_DIR)) : []);
  // Below and above what the streams buffer: the large file's write fails while the parser waits for its reader.
  for (const size of [1_000, 1_000_000]) {
    const req = httpRequest(new URL(`${t.server.url}/api/v1/leases/${t.id}/flash`), {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x" },
    });
    const answered = new Promise<{ status: number; body: string }>((resolve, reject) => {
      req.on("response", async (res) => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(await res.toArray()).toString() });
      });
      req.on("error", reject);
    });
    req.write('--x\r\nContent-Disposition: form-data; name="offset"\r\n\r\n0x10000\r\n');
    await eventually(() => uploads().length === 1);
    // A taken name stands in for a full disk: the write stream fails with a system error either way.
    writeFileSync(join(t.dataDir, UPLOADS_DIR, uploads()[0] ?? "", "part-0"), "");
    req.write('--x\r\nContent-Disposition: form-data; name="image"; filename="app.bin"\r\n\r\n');
    req.write(Buffer.alloc(size, 0xe9));
    req.end("\r\n--x--\r\n");
    const { status, body } = await answered;
    expect(status).toBe(500);
    expect(JSON.parse(body)).toMatchObject({ error: { code: "internal_error" } });
    expect(body).not.toContain(UPLOADS_DIR);
    expect(uploads()).toEqual([]);
  }
  expect((await t.drive(t.flash(binForm({ offset: "0x10000" })))).status).toBe(200);
});

it("refuses an upload without an image, or with an image and no offset", async () => {
  const t = await setup();
  const empty = new FormData();
  empty.append("offset", "0x10000");
  for (const form of [empty, binForm({})]) {
    const response = await t.flash(form);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
  }
});

it("refuses a body over the upload limit with 413 before reading it", async () => {
  const t = await setup();
  const url = new URL(`${t.server.url}/api/v1/leases/${t.id}/flash`);
  const answer = (chunked: boolean) =>
    new Promise<{ status: number; sent: number }>((resolve, reject) => {
      let sent = 0;
      const req = httpRequest(
        url,
        {
          method: "POST",
          headers: {
            "content-type": "multipart/form-data; boundary=x",
            ...(chunked ? {} : { "content-length": String(4 * MAX_UPLOAD_BYTES) }),
          },
        },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0, sent });
          req.destroy();
        },
      );
      req.on("error", (error) => {
        if (!req.destroyed) reject(error);
      });
      const head = Buffer.from('--x\r\nContent-Disposition: form-data; name="image"; filename="a.bin"\r\n\r\n');
      const chunk = Buffer.alloc(1024 * 1024, 0xe9);
      const pump = () => {
        if (req.destroyed) return;
        if (sent === 0) {
          sent += head.length;
          req.write(head);
        }
        while (!req.destroyed && sent < 4 * MAX_UPLOAD_BYTES) {
          sent += chunk.length;
          if (!req.write(chunk)) return void req.once("drain", pump);
        }
      };
      if (chunked) pump();
      else req.write(head);
    });
  expect(await answer(false)).toMatchObject({ status: 413 });
  const streamed = await answer(true);
  expect(streamed.status).toBe(413);
  expect(streamed.sent).toBeLessThan(4 * MAX_UPLOAD_BYTES);
  expect(t.driver.callsOf("flash")).toHaveLength(0);
});

it("resets into the bootloader with esptool's classic sequence and answers the log cursor at the reset", async () => {
  const t = await setup();
  const response = await t.drive(t.post("/reset", { mode: "bootloader" }));
  expect(response.status).toBe(200);
  const result = ResetResultSchema.parse(await response.json());
  expect(result).toMatchObject({ boardId: t.boardId, mode: "bootloader", capture: null });
  const detector = new EspResetDetector();
  // The first change is the port's own release of both lines when it opened.
  expect(t.lines().map((lines) => detector.change(lines))).toEqual(["pass", "hold", "bootloader", "pass"]);
  const log = LogReadSchema.parse(
    await (await fetch(`${t.server.url}/api/v1/leases/${t.id}/log?since=${result.logCursor}`)).json(),
  );
  if (log.format !== "lines") throw new Error("expected lines");
  expect(log.entries[0]).toMatchObject({ kind: "marker", marker: "reset", detail: "bootloader" });
  expect(text(log.entries)).toContain("waiting for download");
  expect(t.lease()?.state).toBe("active");
});

it("resets through the driver when it has no line sequence for the interface", async () => {
  const t = await setup({ lines: false });
  const response = await t.drive(t.post("/reset", { mode: "normal" }));
  expect(response.status).toBe(200);
  expect(t.driver.callsOf("reset")).toHaveLength(1);
  expect(t.lines()).toEqual([]);
});

it("lets the driver follow a leased usb-cdc board only through a reset or flash into its firmware (#180)", async () => {
  // Firmware that ignores esptool's reset is reached with a 1200 baud touch, which only a run that ends with a
  // watchdog reset may take: it clears the "force download boot" bit that the touch sets.
  const t = await setup({}, "usb-cdc");
  const reset = vi.spyOn(t.driver, "reset");
  const flash = vi.spyOn(t.driver, "flash");
  const bootloader = vi.spyOn(t.driver, "enterBootloader");
  expect((await t.drive(t.post("/reset", { mode: "normal" }))).status).toBe(200);
  expect(reset.mock.calls[0]?.[0].device.interfaceType).toBe("usb-cdc");
  expect(reset.mock.calls[0]?.[0].current?.()).toMatchObject({ tty: "/dev/ttyACM0" });
  expect((await t.drive(t.flash(binForm({ offset: "0x10000" })))).status).toBe(200);
  expect(t.driver.callsOf("flash")[0]?.options).toEqual({ reset: true });
  expect(flash.mock.calls[0]?.[0].current?.()).toMatchObject({ tty: "/dev/ttyACM0" });
  expect((await t.drive(t.post("/reset", { mode: "bootloader" }))).status).toBe(200);
  expect(bootloader.mock.calls[0]?.[0].current).toBeUndefined();
  expect(t.lines()).toEqual([]);
});

it("says what to do when the firmware on usb-cdc does not answer the reset into the bootloader (#180)", async () => {
  const t = await setup({}, "usb-cdc");
  const message = "esptool chip-id failed: Failed to connect to Espressif device: No serial data received.";
  t.driver.failNext("enterBootloader", message, "connect");
  const response = await t.drive(t.post("/reset", { mode: "bootloader" }));
  expect(response.status).toBe(502);
  const body = (await response.json()) as { error: { code: string; message: string; hint: string } };
  expect(body.error).toMatchObject({
    code: "operation_failed",
    retryable: true,
    message: `The reset failed: ${message}`,
  });
  expect(body.error.hint).toContain("this firmware did not answer esptool's reset");
  expect(body.error.hint).toContain(`POST /leases/${t.id}/reset with mode normal restarts it into its firmware`);
  // The touch through the tunnel sets the bit that only a watchdog reset clears: the hint says how to end.
  expect(body.error.hint).toContain("end with --after watchdog-reset");
  expect(t.lease()).toMatchObject({ state: "active", ended: null });
  expect(t.server.repo.db.select().from(operation).all()).toMatchObject([
    { state: "failed", errorCode: "operation_failed" },
  ]);

  // Any other failure, and the same one on another interface, keeps the plain error.
  t.driver.failNext("enterBootloader", "esptool chip-id failed: Could not open /dev/ttyACM0.");
  const other = (await (await t.drive(t.post("/reset", { mode: "bootloader" }))).json()) as {
    error: { hint: string };
  };
  expect(other.error.hint).not.toContain("1200 baud");
  const onJtag = await setup({ lines: false }, true);
  onJtag.driver.failNext("enterBootloader", message, "connect");
  const plain = (await (await onJtag.drive(onJtag.post("/reset", { mode: "bootloader" }))).json()) as {
    error: { hint: string };
  };
  expect(plain.error.hint).not.toContain("1200 baud");
});

it("follows a leased usb-cdc board through the touch's re-enumerations in a reset into the firmware (#180)", async () => {
  // The driver's touch takes the sketch off the bus, the ROM's USB-Serial/JTAG comes back, and the watchdog reset
  // brings the sketch back on another tty, all while the driver holds the port.
  const t = await setup({}, "usb-cdc");
  const states: (string | undefined)[] = [];
  vi.spyOn(t.driver, "reset").mockImplementation(async (target) => {
    // Longer than the capture: on the farm the touch's path took about 12 s, and the window starts as the port
    // reopens, not at the call.
    const called = t.clock.monotonic();
    await eventually(() => t.clock.monotonic() - called > 6000, 10_000);
    const away = async () => {
      t.transports.lose(target.current?.()?.tty ?? "");
      t.devices.unplug(USB_PATH);
      await eventually(() => target.current?.() === null);
      states.push(t.lease()?.state);
    };
    await away();
    t.devices.plug(jtag("ttyACM1"));
    await eventually(() => target.current?.()?.tty === "/dev/ttyACM1");
    await away();
    t.devices.plug(sketch("ttyACM2"));
    await eventually(() => target.current?.()?.tty === "/dev/ttyACM2");
  });
  const stop = t.transports.listen((call) => {
    // The sketch's first heartbeat came about 0.4 s after the port reopened on the farm.
    if (call.op === "open" && call.path === "/dev/ttyACM2") {
      t.clock.setTimeout(() => t.transports.emit("/dev/ttyACM2", "I (300) app: sketch is back\r\n"), 1000);
    }
  });
  const response = await t.drive(t.post("/reset", { mode: "normal", capture: 5 }));
  stop();
  expect(response.status).toBe(200);
  const result = ResetResultSchema.parse(await response.json());
  // The window adds a `reenumerating` activity; the operation keeps the lease `busy`.
  expect(states).toEqual(["busy", "busy"]);
  if (result.capture?.log.format !== "lines") throw new Error("expected a lines capture");
  expect(text(result.capture.log.entries)).toContain("I (300) app: sketch is back");
  expect(t.transports.isOpen("/dev/ttyACM2")).toBe(true);
  const log = LogReadSchema.parse(await (await fetch(`${t.server.url}/api/v1/leases/${t.id}/log`)).json());
  if (log.format !== "lines") throw new Error("expected lines");
  const all = text(log.entries);
  const rom = all.indexOf("[interface_changed /dev/ttyACM1 (usb-serial-jtag)]");
  const back = all.indexOf("[interface_changed /dev/ttyACM2 (usb-cdc)]");
  const marker = all.indexOf("[reset run]");
  expect(rom).toBeGreaterThan(-1);
  expect(back).toBeGreaterThan(rom);
  expect(marker).toBeGreaterThan(back);
  expect(all.indexOf("I (300) app: sketch is back")).toBeGreaterThan(marker);
  expect(t.events.filter((event) => event.type === "board.removed")).toEqual([]);
  expect(t.lease()).toMatchObject({ state: "active", ended: null });
  expect(t.server.repo.db.select().from(operation).all()).toMatchObject([{ kind: "reset", state: "succeeded" }]);
});

it("reads only the lines after a cursor", async () => {
  const t = await setup();
  t.transports.emit(TTY, "old line\r\n");
  const result = ResetResultSchema.parse(await (await t.drive(t.post("/reset", { mode: "normal" }))).json());
  t.transports.emit(TTY, "new line\r\n");
  const read = async (query: string) =>
    LogReadSchema.parse(await (await fetch(`${t.server.url}/api/v1/leases/${t.id}/log?${query}`)).json());
  const after = await read(`format=lines&since=${result.logCursor}`);
  if (after.format !== "lines") throw new Error("expected lines");
  expect(text(after.entries)).toContain("new line");
  expect(text(after.entries)).not.toContain("old line");
  const all = await read("format=lines");
  if (all.format !== "lines") throw new Error("expected lines");
  expect(text(all.entries)).toContain("old line");
  const raw = await read("format=raw");
  if (raw.format !== "raw") throw new Error("expected raw");
  expect(Buffer.from(raw.data, "base64").toString()).toContain("old line\r\n");
});

it("gives esptool a minute plus the image's time at 115200 baud uncompressed", () => {
  // The documented figures: about 25 minutes for 16 MiB, 3 minutes for a 1 MiB application.
  expect(flashTimeoutMs(0)).toBe(60_000);
  expect(Math.round(flashTimeoutMs(16 * 1024 * 1024) / 60_000)).toBe(25);
  expect(Math.round(flashTimeoutMs(1024 * 1024) / 60_000)).toBe(3);
});
