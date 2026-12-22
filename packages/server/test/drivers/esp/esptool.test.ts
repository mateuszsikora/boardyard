import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { InterfaceType } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { boardIdFor } from "../../../src/boards/identity.ts";
import { FakeClock } from "../../../src/clock.ts";
import type { SerialDevice } from "../../../src/devices/topology.ts";
import type { UsbResetOutcome } from "../../../src/devices/usb-reset.ts";
import { DriverError, type DriverTarget, withDeadline } from "../../../src/drivers/contract.ts";
import { EspDriver } from "../../../src/drivers/esp/driver.ts";
import {
  cleanOutput,
  Esptool,
  esptoolArgs,
  failureOf,
  flashSizeBytes,
  parseChipInfo,
  parseEfuseSummary,
  parseHardware,
  parseVersion,
  TOOL_DEADLINE_MARGIN_MS,
} from "../../../src/drivers/esp/esptool.ts";
import { openLines, resetInvocation, resetLines, resetStrategy } from "../../../src/drivers/esp/reset.ts";
import { TOUCH_BAUD, touchThrough } from "../../../src/drivers/esp/touch.ts";
import { EspResetDetector } from "../../../src/tunnel/esp-reset-detector.ts";
import { tempDir } from "../../db/helpers.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "../../fixtures/esptool");
const fixture = (name: string) => readFileSync(join(fixtures, name), "utf8");

type Answer = {
  version?: string;
  versionOutput?: string;
  versionExit?: number;
  print?: string;
  stderr?: string;
  stdoutLater?: string;
  exit?: number;
  efuse?: string;
  hang?: boolean;
  ignoreTerm?: boolean;
  fill?: number;
  short?: number;
  before?: Record<string, Answer>;
};

/** The fake esptool as a command, and what it logged: one entry per run. */
function fakeTool(answer: Answer) {
  const log = join(tempDir("boardyard-esptool-"), "calls.jsonl");
  writeFileSync(log, "");
  const command = [process.execPath, join(fixtures, "fake-esptool.ts"), log, JSON.stringify(answer)];
  const entries = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((text) => text !== "")
      .map((text) => JSON.parse(text) as { args?: string[]; files?: Record<string, number>; pid?: number });
  return {
    command,
    runs: () => entries().flatMap((entry) => (entry.args === undefined ? [] : [entry])),
    pid: () => entries().find((entry) => entry.pid !== undefined)?.pid,
  };
}

function device(interfaceType: InterfaceType, overrides: Partial<SerialDevice> = {}): SerialDevice {
  const ids = { uart: ["10c4", "ea60"], "usb-serial-jtag": ["303a", "1001"], "usb-cdc": ["303a", "4001"] }[
    interfaceType
  ];
  return {
    key: "k",
    slot: "1-2.1:3",
    hubPath: "1-2.1",
    port: 3,
    usbPath: "1-2.1.3",
    interfaceNumber: 0,
    interfaceType,
    vid: ids[0] ?? "",
    pid: ids[1] ?? "",
    serial: null,
    product: null,
    manufacturer: null,
    driver: null,
    tty: interfaceType === "uart" ? "/dev/ttyUSB0" : "/dev/ttyACM0",
    busnum: 1,
    devnum: 5,
    ...overrides,
  };
}

const target = (interfaceType: InterfaceType): DriverTarget => {
  const dev = device(interfaceType);
  return { port: dev.tty, device: dev };
};

/**
 * How long a hanging stand-in runs before the driver stops it, in the tests of that stop, on a FakeClock that the
 * test moves once the stand-in has printed everything and hangs.
 */
const RUN_WINDOW_MS = 500;

/** A call whose deadline is far away on the real monotonic clock, the esp driver's default. */
const call = (signal = new AbortController().signal) => ({ deadline: performance.now() + 60_000, signal });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("parseChipInfo", () => {
  it("reads chip esp32c6, its base MAC and its flash size from esptool 5's flash-id output", () => {
    const info = parseChipInfo(fixture("esp32c6-flash-id.txt"));
    expect(info).toEqual({
      chip: "esp32c6",
      description: "ESP32-C6FH4 (QFN32) (revision v0.2)",
      mac: "40:4c:ca:5a:7b:2c",
      flashSize: 4 * 1024 * 1024,
      usbMode: "USB-Serial/JTAG",
    });
  });

  it.each([
    ["esp32-flash-id.txt", "esp32", "a8:42:e3:4b:1c:20", 4, null],
    ["esp32s3-flash-id.txt", "esp32s3", "f4:12:fa:43:5e:90", 16, null],
    ["esp32c3-flash-id.txt", "esp32c3", "34:85:18:01:a2:b4", 4, "USB-Serial/JTAG"],
  ])("reads %s", (file, chip, mac, megabytes, usbMode) => {
    expect(parseChipInfo(fixture(file))).toMatchObject({ chip, mac, flashSize: megabytes * 1024 * 1024, usbMode });
  });

  it("reads esptool 4's banner too, and leaves out what is missing", () => {
    const output = [
      "esptool.py v4.12.0",
      "Serial port /dev/ttyUSB0",
      "Connecting....",
      "Detecting chip type... ESP32",
      "Chip is ESP32-D0WD-V3 (revision v3.1)",
      "Crystal is 40MHz",
      "MAC: a8:42:e3:4b:1c:20",
      "Detected flash size: Unknown",
    ].join("\r\n");
    expect(parseChipInfo(output)).toEqual({
      chip: "esp32",
      description: "ESP32-D0WD-V3 (revision v3.1)",
      mac: "a8:42:e3:4b:1c:20",
      flashSize: null,
      usbMode: null,
    });
    expect(parseChipInfo("esptool v5.7.0\n")).toEqual({
      chip: null,
      description: null,
      mac: null,
      flashSize: null,
      usbMode: null,
    });
  });

  it("takes MAC as the fingerprint on a chip without an EUI-64, which prints no BASE MAC", () => {
    const output = fixture("esp32-flash-id.txt");
    expect(output).not.toContain("BASE MAC");
    expect(parseChipInfo(output).mac).toBe("a8:42:e3:4b:1c:20");
  });

  it("strips ANSI escapes", () => {
    expect(cleanOutput("\u001b[1mMAC:\u001b[0m a\r\n")).toBe("MAC: a\n");
  });

  it("converts flash sizes", () => {
    expect(flashSizeBytes("512KB")).toBe(512 * 1024);
    expect(flashSizeBytes("32MB")).toBe(32 * 1024 * 1024);
    expect(flashSizeBytes("Unknown")).toBeNull();
  });

  it("gives the board ID c6-<6 hex> from the probed MAC", () => {
    const info = parseChipInfo(fixture("esp32c6-flash-id.txt"));
    expect(boardIdFor("esp", info.chip, { kind: "mac", value: info.mac ?? "" })).toMatch(/^c6-[0-9a-f]{6}$/);
  });
});

describe("parseHardware", () => {
  it("reads the chip line, features, crystal, MACs, flash IDs and esptool's version of an ESP32-C6", () => {
    expect(parseHardware(fixture("esp32c6-flash-id.txt"))).toEqual({
      description: "ESP32-C6FH4 (QFN32) (revision v0.2)",
      model: "ESP32-C6FH4",
      package: "QFN32",
      revision: "v0.2",
      features: ["Wi-Fi 6", "BT 5 (LE)", "IEEE802.15.4", "Single Core + LP Core", "160MHz", "Embedded Flash 4MB"],
      crystal: "40MHz",
      usbMode: "USB-Serial/JTAG",
      mac: "40:4c:ca:5a:7b:2c",
      eui64: "40:4c:ca:ff:fe:5a:7b:2c",
      flash: { manufacturer: "46", device: "4016", size: 4 * 1024 * 1024, type: null, voltage: null },
      esptool: "5.7.0",
    });
  });

  it("reads the revision of an ESP32-C3 on USB-Serial/JTAG, and the vendor of its embedded flash", () => {
    expect(parseHardware(fixture("esp32c3-flash-id.txt"))).toMatchObject({
      model: "ESP32-C3",
      package: "QFN32",
      revision: "v0.4",
      features: ["Wi-Fi", "BT 5 (LE)", "Single Core", "160MHz", "Embedded Flash 4MB (XMC)"],
      eui64: null,
      flash: { manufacturer: "46", device: "4016", size: 4 * 1024 * 1024 },
    });
  });

  it("reads a chip without a package, the flash type and voltage, and a chip without a revision", () => {
    expect(parseHardware(fixture("esp32-flash-id.txt"))).toMatchObject({
      model: "ESP32-D0WDQ6",
      package: null,
      revision: "v1.0",
      flash: { manufacturer: "20", type: null, voltage: "3.3V (strapping pin)" },
    });
    expect(parseHardware(fixture("esp32s3-flash-id.txt"))).toMatchObject({
      package: "QFN56",
      features: ["Wi-Fi", "BT 5 (LE)", "Dual Core + LP Core", "240MHz", "Embedded PSRAM 8MB (AP_3v3)"],
      flash: { size: 16 * 1024 * 1024, type: "quad (4 data lines)", voltage: "3.3V (eFuse)" },
    });
    expect(parseHardware(fixture("esp8266-flash-id.txt"))).toMatchObject({
      description: "ESP8266EX",
      model: "ESP8266EX",
      package: null,
      revision: null,
      crystal: "26MHz",
    });
  });

  it("reads esptool 4's banner, and leaves out what is missing", () => {
    const output = ["esptool.py v4.12.0", "Chip is ESP32-D0WD-V3 (revision v3.1)", "Crystal is 40MHz"].join("\r\n");
    expect(parseHardware(output)).toMatchObject({ revision: "v3.1", crystal: "40MHz", esptool: "4.12.0" });
    expect(parseHardware("")).toEqual({
      description: null,
      model: null,
      package: null,
      revision: null,
      features: [],
      crystal: null,
      usbMode: null,
      mac: null,
      eui64: null,
      flash: { manufacturer: null, device: null, size: null, type: null, voltage: null },
      esptool: null,
    });
  });
});

describe("esptool output", () => {
  it("parses the version of esptool 5 and of esptool 4", () => {
    expect(parseVersion("esptool v5.7.0\n5.7.0\n")).toEqual({ text: "5.7.0", major: 5 });
    expect(parseVersion("esptool.py v4.12.0\n4.12.0")).toEqual({ text: "4.12.0", major: 4 });
    expect(parseVersion("usage: esptool")).toBeNull();
  });

  it("takes esptool's fatal error, or pySerial's, as the failure", () => {
    const run = (name: string) => ({
      code: 2,
      signal: null,
      stdout: fixture(`${name}.txt`),
      stderr: fixture(`${name}.stderr.txt`),
    });
    expect(failureOf(run("connect-failed"))).toBe("Failed to connect to Espressif device: No serial data received.");
    expect(failureOf(run("port-missing"))).toBe("Could not open /dev/ttyUSB0, the port is busy or doesn't exist.");
    expect(failureOf(run("serial-exception"))).toBe(
      "device reports readiness to read but returned no data (device disconnected or multiple access on port?)",
    );
    expect(failureOf({ code: 2, signal: null, stdout: "", stderr: "ERROR: something new\nHint: x\n" })).toBe(
      "something new",
    );
    expect(failureOf({ code: 1, signal: null, stdout: "", stderr: "Traceback\nOSError: busy\n\n" })).toBe(
      "OSError: busy",
    );
    expect(failureOf({ code: null, signal: "SIGKILL", stdout: "", stderr: "" })).toBe("killed by SIGKILL");
  });

  it("turns espefuse's JSON summary into each eFuse's raw value", () => {
    const dump = parseEfuseSummary(fixture("esp32c6-espefuse-summary.json"));
    expect(Object.keys(dump)).toHaveLength(64);
    expect(dump.WR_DIS).toBe("0x00000000");
    expect(dump.SPI_BOOT_CRYPT_CNT).toBe("0x0");
    expect(dump.BLOCK_KEY0).toMatch(/^0x0{64}$/);
    expect(parseEfuseSummary('{"A": {"value": 3}}')).toEqual({ A: "3" });
    expect(() => parseEfuseSummary("Connecting...")).toThrow(/no JSON summary/);
    expect(() => parseEfuseSummary("{}")).toThrow(/lists no eFuses/);
  });
});

describe("reset choices", () => {
  it("resets UART bridges, USB-Serial/JTAG and other native USB the way each needs", () => {
    expect(resetStrategy("uart")).toEqual({ before: "default-reset", hardReset: "hard-reset" });
    expect(resetStrategy("usb-serial-jtag")).toEqual({ before: "usb-reset", hardReset: "hard-reset" });
    expect(resetStrategy("usb-cdc")).toEqual({ before: "default-reset", hardReset: "watchdog-reset" });
  });

  it("builds the esptool runs of a reset and of a bootloader entry", () => {
    expect(esptoolArgs(resetInvocation("run", "/dev/ttyUSB0", "uart"))).toEqual([
      "--port",
      "/dev/ttyUSB0",
      "--before",
      "default-reset",
      "--after",
      "hard-reset",
      "--no-stub",
      "chip-id",
    ]);
    expect(esptoolArgs(resetInvocation("bootloader", "/dev/ttyACM0", "usb-serial-jtag"))).toEqual([
      "--port",
      "/dev/ttyACM0",
      "--before",
      "usb-reset",
      "--after",
      "no-reset",
      "--no-stub",
      "chip-id",
    ]);
  });
});

describe("EspDriver", () => {
  it("matches the spec's USB IDs and fingerprints USB-Serial/JTAG by the MAC in its serial", () => {
    const driver = new EspDriver();
    expect(driver.match(device("uart"))).toBe(true);
    expect(driver.match(device("uart", { vid: "1a86", pid: "7523" }))).toBe(true);
    expect(driver.match(device("uart", { vid: "1a86", pid: "55d4" }))).toBe(true);
    expect(driver.match(device("uart", { vid: "1a86", pid: "55d3" }))).toBe(true);
    expect(driver.match(device("usb-cdc"))).toBe(true);
    expect(driver.match(device("uart", { vid: "0403", pid: "6001" }))).toBe(false);
    expect(driver.fingerprintOf(device("usb-serial-jtag", { serial: "40:4C:CA:5A:7B:2C" }))).toEqual({
      kind: "mac",
      value: "40:4c:ca:5a:7b:2c",
    });
    expect(driver.fingerprintOf(device("uart", { serial: "0001" }))).toBeNull();
    expect(driver.fingerprintOf(device("usb-serial-jtag", { serial: "12345678" }))).toBeNull();
    expect(driver.fingerprintOf(device("usb-serial-jtag"))).toBeNull();
    expect(driver.capabilities).toEqual({ reset: true, bootloader: true, flash: true, power_cycle: "emulated" });
  });

  it("probes an ESP32-C6 on USB-Serial/JTAG: chip, MAC fingerprint and flash size, checking the version once", async () => {
    const tool = fakeTool({ print: "esp32c6-flash-id.txt" });
    const driver = new EspDriver({ esptool: tool.command });
    const result = await driver.probe(target("usb-serial-jtag"), call());
    expect(result).toEqual({
      family: "esp",
      chip: "esp32c6",
      fingerprint: { kind: "mac", value: "40:4c:ca:5a:7b:2c" },
      flashSize: 4 * 1024 * 1024,
      hardware: {
        description: "ESP32-C6FH4 (QFN32) (revision v0.2)",
        model: "ESP32-C6FH4",
        package: "QFN32",
        revision: "v0.2",
        features: ["Wi-Fi 6", "BT 5 (LE)", "IEEE802.15.4", "Single Core + LP Core", "160MHz", "Embedded Flash 4MB"],
        crystal: "40MHz",
        usbMode: "USB-Serial/JTAG",
        mac: "40:4c:ca:5a:7b:2c",
        eui64: "40:4c:ca:ff:fe:5a:7b:2c",
        flash: { manufacturer: "46", device: "4016", size: 4 * 1024 * 1024, type: null, voltage: null },
        esptool: "5.7.0",
      },
    });
    await driver.probe(target("usb-serial-jtag"), call());
    expect(tool.runs().map((run) => run.args)).toEqual([
      ["version"],
      ["--port", "/dev/ttyACM0", "--before", "usb-reset", "--after", "hard-reset", "flash-id"],
      ["--port", "/dev/ttyACM0", "--before", "usb-reset", "--after", "hard-reset", "flash-id"],
    ]);
  });

  it("fails a probe with esptool's error, and when the output has no MAC", async () => {
    const failing = new EspDriver({ esptool: fakeTool({ print: "connect-failed.txt", exit: 2 }).command });
    await expect(failing.probe(target("uart"), call())).rejects.toMatchObject({
      name: "DriverError",
      kind: "failed",
      operation: "probe",
      message: "esptool flash-id failed: Failed to connect to Espressif device: No serial data received.",
    });
    const unplugged = new EspDriver({ esptool: fakeTool({ print: "serial-exception.txt", exit: 2 }).command });
    await expect(unplugged.probe(target("usb-serial-jtag"), call())).rejects.toMatchObject({
      message:
        "esptool flash-id failed: device reports readiness to read but returned no data (device disconnected or multiple access on port?)",
    });
    const secure = new EspDriver({ esptool: fakeTool({ print: "secure-download-mode.txt", exit: 2 }).command });
    await expect(secure.probe(target("usb-serial-jtag"), call())).rejects.toMatchObject({
      message: "esptool flash-id failed: The 'flash-id' command is not available in Secure Download Mode.",
    });
    const silent = new EspDriver({ esptool: fakeTool({}).command });
    await expect(silent.probe(target("uart"), call())).rejects.toMatchObject({
      message: "esptool flash-id named no chip",
    });
  });

  it("refuses an ESP8266, whose eFuses espefuse cannot read", async () => {
    const driver = new EspDriver({ esptool: fakeTool({ print: "esp8266-flash-id.txt" }).command });
    await expect(driver.probe(target("uart"), call())).rejects.toMatchObject({
      kind: "failed",
      message: "esptool flash-id found an esp8266; the esp driver takes ESP32 chips only, whose eFuses espefuse reads",
    });
  });

  it("fails when esptool version fails or prints no version", async () => {
    const failing = new EspDriver({
      esptool: fakeTool({ versionOutput: "", versionExit: 1 }).command,
    });
    await expect(failing.reset(target("uart"), call())).rejects.toMatchObject({
      message: "esptool version failed: exit code 1",
    });
    const garbled = new EspDriver({ esptool: fakeTool({ versionOutput: "usage: esptool\n" }).command });
    await expect(garbled.reset(target("uart"), call())).rejects.toMatchObject({
      message: "esptool version printed no version",
    });
  });

  it("refuses an esptool older than 5, and says when esptool is missing", async () => {
    const old = new EspDriver({ esptool: fakeTool({ version: "4.12.0" }).command });
    await expect(old.probe(target("uart"), call())).rejects.toMatchObject({
      kind: "failed",
      message: "esptool 4.12.0 is too old; the esp driver needs esptool 5 or later",
    });
    const missing = new EspDriver({ esptool: ["boardyard-no-such-esptool"] });
    await expect(missing.probe(target("uart"), call())).rejects.toMatchObject({
      kind: "failed",
      message: "boardyard-no-such-esptool is not installed: the esp driver needs esptool 5 or later on PATH",
    });
  });

  it("resets and enters the bootloader through esptool", async () => {
    const tool = fakeTool({});
    const driver = new EspDriver({ esptool: tool.command });
    await driver.reset(target("uart"), call());
    await driver.enterBootloader(target("usb-serial-jtag"), call());
    await driver.erase(target("usb-cdc"), call());
    expect(tool.runs().map((run) => run.args?.slice(2))).toEqual([
      [],
      ["--before", "default-reset", "--after", "hard-reset", "--no-stub", "chip-id"],
      ["--before", "usb-reset", "--after", "no-reset", "--no-stub", "chip-id"],
      ["--before", "default-reset", "--after", "watchdog-reset", "erase-flash"],
    ]);
  });

  it("erases a region and reads flash back through a temporary file (plan U15)", async () => {
    const tool = fakeTool({ fill: 0xab });
    const driver = new EspDriver({ esptool: tool.command });
    await driver.eraseRegion(target("uart"), 0x9000, 0x6000, call());
    const read = await driver.readFlash(target("usb-serial-jtag"), 0x8000, 0xc00, call());
    expect(read).toHaveLength(0xc00);
    expect(read[0]).toBe(0xab);
    const runs = tool.runs().map((run) => run.args?.slice(2));
    expect(runs[1]).toEqual(["--before", "default-reset", "--after", "hard-reset", "erase-region", "0x9000", "0x6000"]);
    expect(runs[2]?.slice(0, 7)).toEqual([
      "--before",
      "usb-reset",
      "--after",
      "hard-reset",
      "read-flash",
      "0x8000",
      "0xc00",
    ]);
    const short = new EspDriver({ esptool: fakeTool({ fill: 0, short: 1 }).command });
    await expect(short.readFlash(target("uart"), 0x8000, 0xc00, call())).rejects.toThrow(
      "esptool read-flash returned 3071 of 3072 bytes",
    );
  });

  it("tells a verify failure and a chip out of download mode from other failures", async () => {
    const verify = new EspDriver({
      esptool: fakeTool({
        stderr: "ERROR: A fatal error occurred: MD5 of file does not match data in flash!\n",
        exit: 2,
      }).command,
    });
    const image = { parts: [{ offset: 0, data: new Uint8Array(8) }] };
    await expect(verify.flash(target("uart"), image, call())).rejects.toMatchObject({ failure: "verify" });
    const connect = new EspDriver({ esptool: fakeTool({ print: "connect-failed.txt", exit: 2 }).command });
    await expect(connect.eraseRegion(target("uart"), 0, 0x1000, call())).rejects.toMatchObject({ failure: "connect" });
    const other = new EspDriver({ esptool: fakeTool({ print: "serial-exception.txt", exit: 2 }).command });
    await expect(other.erase(target("uart"), call())).rejects.toMatchObject({ failure: null });
    const efuse = fakeTool({ print: "connect-failed.txt", exit: 2 });
    const espefuse = new EspDriver({ esptool: fakeTool({}).command, espefuse: efuse.command });
    await expect(espefuse.readEfuse(target("uart"), call())).rejects.toMatchObject({ failure: "connect" });
    // Eight runs of the stand-in esptool, each a Node process: slow on a loaded machine.
  }, 20_000);

  it("flashes every part at its offset from temporary files, removed afterwards", async () => {
    const tool = fakeTool({});
    const driver = new EspDriver({ esptool: tool.command });
    const image = {
      parts: [
        { offset: 0x0, data: new Uint8Array(100) },
        { offset: 0x10000, data: new Uint8Array(2048) },
      ],
    };
    await driver.flash(target("uart"), image, call());
    const run = tool.runs()[1];
    const args = run?.args ?? [];
    expect(args.slice(0, 10)).toEqual([
      "--port",
      "/dev/ttyUSB0",
      "--baud",
      "460800",
      "--before",
      "default-reset",
      "--after",
      "hard-reset",
      "write-flash",
      "--no-progress",
    ]);
    const [first, firstFile, second, secondFile] = args.slice(10);
    expect([first, second]).toEqual(["0x0", "0x10000"]);
    expect(run?.files).toEqual({ [firstFile ?? ""]: 100, [secondFile ?? ""]: 2048 });
    expect(existsSync(dirname(firstFile ?? ""))).toBe(false);
  });

  it("flashes over USB-Serial/JTAG and other native USB with their resets, and refuses an empty image", async () => {
    const tool = fakeTool({});
    const driver = new EspDriver({ esptool: tool.command });
    const image = { parts: [{ offset: 0x10000, data: new Uint8Array(8) }] };
    await driver.flash(target("usb-serial-jtag"), image, call());
    await driver.flash(target("usb-cdc"), image, call());
    expect(tool.runs().map((run) => run.args?.slice(2, 7))).toEqual([
      [],
      ["--before", "usb-reset", "--after", "hard-reset", "write-flash"],
      ["--before", "default-reset", "--after", "watchdog-reset", "write-flash"],
    ]);
    await expect(driver.flash(target("uart"), { parts: [] }, call())).rejects.toMatchObject({
      operation: "flash",
      message: "the image has no parts",
    });
  });

  it("leaves the chip in the bootloader after the write when the caller resets it", async () => {
    const tool = fakeTool({});
    const driver = new EspDriver({ esptool: tool.command });
    await driver.flash(target("uart"), { parts: [{ offset: 0x10000, data: new Uint8Array(8) }] }, call(), {
      reset: false,
    });
    expect(tool.runs()[1]?.args?.slice(2, 9)).toEqual([
      "--baud",
      "460800",
      "--before",
      "default-reset",
      "--after",
      "no-reset",
      "write-flash",
    ]);
  });

  it("gives esptool's line sequences for a UART bridge, its USB hard reset on USB-Serial/JTAG, and none on usb-cdc", () => {
    // The DevKit auto-reset model of plan KTD9 reads them as the reset they are.
    const kinds = (steps: ReturnType<typeof resetLines>) => {
      const detector = new EspResetDetector();
      return (steps ?? []).map((step) => detector.change(step)).filter((kind) => kind !== "hold" && kind !== "pass");
    };
    expect(kinds(resetLines("uart", "run"))).toEqual(["run"]);
    expect(kinds(resetLines("uart", "bootloader"))).toEqual(["bootloader"]);
    // esptool's HardReset with uses_usb: RTS held for 200 ms, and 200 ms after the release (#167).
    expect(resetLines("usb-serial-jtag", "run")).toEqual([
      { dtr: false, rts: true, ms: 200 },
      { dtr: false, rts: false, ms: 200 },
    ]);
    expect(kinds(resetLines("usb-serial-jtag", "run"))).toEqual(["run"]);
    expect(resetLines("usb-serial-jtag", "bootloader")).toBeNull();
    expect(resetLines("usb-cdc", "run")).toBeNull();
    expect(new EspDriver().resetLines("uart", "run")).toEqual(resetLines("uart", "run"));
  });

  it("releases both lines after opening a UART bridge, and leaves native USB alone", () => {
    // Both released is "run" on every auto-reset circuit, the DevKit's and one that holds EN low on RTS alone (#86).
    expect(openLines("uart")).toEqual({ dtr: false, rts: false });
    expect(new EspResetDetector().change({ dtr: false, rts: false })).toBe("pass");
    expect(openLines("usb-serial-jtag")).toBeNull();
    expect(openLines("usb-cdc")).toBeNull();
    expect(new EspDriver().openLines("uart")).toEqual(openLines("uart"));
  });

  it("reads the eFuse dump with espefuse into raw values", async () => {
    const tool = fakeTool({ efuse: "esp32c6-espefuse-summary.json" });
    const driver = new EspDriver({ esptool: tool.command, espefuse: tool.command });
    const dump = await driver.readEfuse(target("usb-serial-jtag"), call());
    expect(dump.MAC).toBe("0x000000000000");
    const args = tool.runs()[1]?.args ?? [];
    expect(args.slice(0, 10)).toEqual([
      "--port",
      "/dev/ttyACM0",
      "--before",
      "usb-reset",
      "--after",
      "hard-reset",
      "summary",
      "--format",
      "json",
      "--file",
    ]);
  });

  it("reads the eFuses of a usb-cdc board without espefuse's watchdog reset, and resets it through esptool", async () => {
    // espefuse 5 closes the port before its `--after` reset, and a watchdog reset needs the port open (#88).
    const efuse = fakeTool({ efuse: "esp32c6-espefuse-summary.json" });
    const tool = fakeTool({});
    const driver = new EspDriver({ esptool: tool.command, espefuse: efuse.command });
    const dump = await driver.readEfuse(target("usb-cdc"), call());
    expect(dump.MAC).toBe("0x000000000000");
    expect(efuse.runs()[0]?.args?.slice(0, 7)).toEqual([
      "--port",
      "/dev/ttyACM0",
      "--before",
      "default-reset",
      "--after",
      "no-reset",
      "summary",
    ]);
    expect(tool.runs().map((run) => run.args)).toEqual([
      ["version"],
      ["--port", "/dev/ttyACM0", "--before", "default-reset", "--after", "watchdog-reset", "--no-stub", "chip-id"],
    ]);
  });

  it("fails the eFuse read with espefuse's error", async () => {
    const tool = fakeTool({
      stderr: "A fatal error occurred: Failed to connect to ESP32-C6: No serial data received.\n",
      exit: 2,
    });
    const driver = new EspDriver({ esptool: fakeTool({}).command, espefuse: tool.command });
    await expect(driver.readEfuse(target("usb-serial-jtag"), call())).rejects.toMatchObject({
      operation: "readEfuse",
      message: "espefuse summary failed: Failed to connect to ESP32-C6: No serial data received.",
    });
  });

  it("fails the eFuse read when espefuse writes no summary", async () => {
    const tool = fakeTool({});
    const driver = new EspDriver({ esptool: tool.command, espefuse: tool.command });
    await expect(driver.readEfuse(target("uart"), call())).rejects.toMatchObject({
      message: "espefuse summary wrote no file",
    });
  });

  it("kills an esptool that hangs past the timeout and returns a driver timeout error", async () => {
    const clock = new FakeClock();
    const tool = fakeTool({ hang: true });
    const driver = new EspDriver({ esptool: tool.command, clock });
    const probe = withDeadline(clock, "probe", 30_000, (c) => driver.probe(target("uart"), c));
    const outcome = probe.catch((error: unknown) => error);
    await until(() => tool.pid() !== undefined);
    const pid = tool.pid() ?? 0;
    expect(alive(pid)).toBe(true);
    clock.advance(30_000);
    const error = await outcome;
    expect(error).toBeInstanceOf(DriverError);
    expect(error).toMatchObject({ kind: "timeout", operation: "probe", message: "probe did not finish within 30 s" });
    await until(() => !alive(pid));
  });

  it("kills an esptool that ignores SIGTERM with SIGKILL", async () => {
    const tool = fakeTool({ hang: true, ignoreTerm: true });
    const esptool = new Esptool({ esptool: tool.command, killGraceMs: 100 });
    const controller = new AbortController();
    const run = esptool.run(resetInvocation("run", "/dev/ttyUSB0", "uart"), "reset", call(controller.signal));
    const outcome = run.catch((error: unknown) => error);
    await until(() => tool.pid() !== undefined);
    const pid = tool.pid() ?? 0;
    const reason = new DriverError("timeout", "reset", "reset did not finish within 1 s");
    controller.abort(reason);
    expect(await outcome).toBe(reason);
    expect(alive(pid)).toBe(false);
  });

  it("stops an esptool that hangs before the call's deadline and quotes its last lines", async () => {
    const lines = ["Connecting...", "Chip is ESP32-S3", "Writing at 0x00010000...", "", "Writing at 0x00014000..."];
    const tool = fakeTool({ hang: true, stderr: `${lines.join("\r\n")}\r\n` });
    // The tool is stopped KILL_GRACE_MS (100 ms here) + TOOL_DEADLINE_MARGIN_MS before the call's deadline, so the
    // driver's error, with the output, comes before withDeadline's own: the clock moves only to the stop.
    const clock = new FakeClock();
    const driver = new EspDriver({ esptool: tool.command, killGraceMs: 100, clock });
    const image = { parts: [{ offset: 0, data: new Uint8Array(16) }] };
    const timeoutMs = 100 + TOOL_DEADLINE_MARGIN_MS + RUN_WINDOW_MS;
    const flash = withDeadline(clock, "idleFlash", timeoutMs, (c) => driver.flash(target("uart"), image, c));
    const outcome = flash.catch((caught: unknown) => caught);
    await until(() => tool.pid() !== undefined);
    clock.advance(RUN_WINDOW_MS);
    const error = await outcome;
    expect(error).toBeInstanceOf(DriverError);
    expect(error).toMatchObject({
      kind: "timeout",
      operation: "flash",
      message:
        "esptool write-flash did not finish before the deadline of flash and was stopped; its last output: " +
        "Connecting... | Chip is ESP32-S3 | Writing at 0x00010000... | Writing at 0x00014000...",
    });
    expect(alive(tool.pid() ?? 0)).toBe(false);
  });

  it("quotes the last lines in the order esptool printed them on stdout and stderr", async () => {
    const warnings = ["warning 1", "warning 2", "warning 3", "warning 4", "warning 5"];
    const tool = fakeTool({
      hang: true,
      stderr: `${warnings.join("\n")}\n`,
      stdoutLater: "Writing at 0x00010000...\n",
    });
    const clock = new FakeClock();
    const esptool = new Esptool({ esptool: tool.command, killGraceMs: 100, clock });
    const run = esptool.run(resetInvocation("run", "/dev/ttyUSB0", "uart"), "reset", {
      deadline: clock.monotonic() + 100 + TOOL_DEADLINE_MARGIN_MS + RUN_WINDOW_MS,
      signal: new AbortController().signal,
    });
    const outcome = run.catch((error: unknown) => error);
    await until(() => tool.pid() !== undefined);
    clock.advance(RUN_WINDOW_MS);
    expect(await outcome).toMatchObject({
      kind: "timeout",
      message:
        "esptool chip-id did not finish before the deadline of reset and was stopped; its last output: " +
        "warning 2 | warning 3 | warning 4 | warning 5 | Writing at 0x00010000...",
    });
  });

  it("leaves a run started too close to the deadline to withDeadline, without its output", async () => {
    // On the fake clock the deadline comes only once the run hangs, however long the two starts of the fake tool
    // (its version, then the reset) take on a loaded machine.
    const clock = new FakeClock();
    const tool = fakeTool({ hang: true, stderr: "Connecting...\n" });
    const driver = new EspDriver({ esptool: tool.command, killGraceMs: 100, clock });
    const reset = withDeadline(clock, "reset", 500, (c) => driver.reset(target("uart"), c));
    const outcome = reset.catch((error: unknown) => error);
    await until(() => tool.pid() !== undefined);
    const pid = tool.pid() ?? 0;
    clock.advance(500);
    expect(await outcome).toMatchObject({ kind: "timeout", message: "reset did not finish within 0.5 s" });
    await until(() => !alive(pid));
  });

  it("says a stopped esptool printed nothing when it did not", async () => {
    const tool = fakeTool({ hang: true });
    const clock = new FakeClock();
    const esptool = new Esptool({ esptool: tool.command, killGraceMs: 100, clock });
    const signal = new AbortController().signal;
    const run = esptool.run(resetInvocation("run", "/dev/ttyUSB0", "uart"), "reset", {
      deadline: clock.monotonic() + 100 + TOOL_DEADLINE_MARGIN_MS + RUN_WINDOW_MS,
      signal,
    });
    const outcome = run.catch((error: unknown) => error);
    await until(() => tool.pid() !== undefined);
    clock.advance(RUN_WINDOW_MS);
    expect(await outcome).toMatchObject({
      kind: "timeout",
      message: "esptool chip-id did not finish before the deadline of reset and was stopped; it printed nothing",
    });
  });
});

describe("the 1200 baud touch on usb-cdc", () => {
  const timings = { pollMs: 5, goneMs: 200, leaveMs: 300, returnMs: 2000, minMs: 1000 };
  /** An Arduino TinyUSB sketch under the USB-Serial/JTAG ID, as `interfaceTypeOf` types it. */
  const sketch = (key: string, tty = "/dev/ttyACM0") =>
    device("usb-cdc", { key, tty, vid: "303a", pid: "1001", product: "ESP32S3_DEV", serial: "F412FA000002" });
  const rom = device("usb-serial-jtag", { key: "rom", tty: "/dev/ttyACM1", product: "USB JTAG/serial debug unit" });

  /**
   * A board whose sketch ignores esptool's reset: the touch takes it off the bus after `leaveAfter` ms (default 0)
   * for `awayMs` (default 30), and it comes back as the ROM's USB-Serial/JTAG. With `reboots`, once the watchdog reset
   * after the touch's run has started (the tool's fourth run), the ROM leaves the bus for 50 ms and the sketch comes
   * back on another tty.
   */
  function board(
    tool: { runs: () => unknown[] },
    options: { reboots?: boolean; ignoresTouch?: boolean; leaveAfter?: number; awayMs?: number } = {},
  ) {
    const first = sketch("sketch");
    const again = sketch("sketch-again", "/dev/ttyACM2");
    const touched: string[] = [];
    const seen: string[] = [];
    let touchedAt: number | undefined;
    let ranAt: number | undefined;
    const now = (): SerialDevice | null => {
      if (touchedAt === undefined || Date.now() < touchedAt + (options.leaveAfter ?? 0)) return first;
      if (Date.now() < touchedAt + (options.leaveAfter ?? 0) + (options.awayMs ?? 30)) return null;
      if (!options.reboots || tool.runs().length < 4) return rom;
      ranAt ??= Date.now();
      return Date.now() < ranAt + 50 ? null : again;
    };
    const current = () => {
      const device = now();
      if (device !== null && seen.at(-1) !== device.key) seen.push(device.key);
      return device;
    };
    const touch = async (port: string) => {
      touched.push(port);
      if (!options.ignoresTouch) touchedAt = Date.now();
    };
    return { target: { port: first.tty, device: first, current } satisfies DriverTarget, touch, touched, seen };
  }

  const failsThenAnswers = (answer: Answer = {}) =>
    fakeTool({ print: "connect-failed.txt", exit: 2, before: { "no-reset": answer } });

  it("types the sketch usb-cdc and resets it with default-reset first", () => {
    expect(resetStrategy(sketch("k").interfaceType)).toEqual({ before: "default-reset", hardReset: "watchdog-reset" });
  });

  it("touches a sketch that does not answer, and probes the ROM that comes back with --before no-reset", async () => {
    const tool = failsThenAnswers({ print: "esp32s3-flash-id.txt" });
    const b = board(tool);
    const driver = new EspDriver({ esptool: tool.command, touch: b.touch, touchTimings: timings });
    const result = await driver.probe(b.target, call());
    expect(result).toMatchObject({ family: "esp", chip: "esp32s3" });
    expect(b.touched).toEqual(["/dev/ttyACM0"]);
    expect(tool.runs().map((run) => run.args)).toEqual([
      ["version"],
      ["--port", "/dev/ttyACM0", "--before", "default-reset", "--after", "watchdog-reset", "flash-id"],
      ["--port", "/dev/ttyACM1", "--before", "no-reset", "--after", "no-reset", "flash-id"],
      ["--port", "/dev/ttyACM1", "--before", "no-reset", "--after", "watchdog-reset", "--no-stub", "chip-id"],
    ]);
  });

  it("holds the call until the sketch the final reset starts is back on the bus", async () => {
    const tool = failsThenAnswers();
    const b = board(tool, { reboots: true });
    const driver = new EspDriver({ esptool: tool.command, touch: b.touch, touchTimings: timings });
    await driver.eraseRegion(b.target, 0x9000, 0x6000, call());
    expect(b.seen).toEqual(["sketch", "rom", "sketch-again"]);
    expect(tool.runs()[2]?.args).toEqual([
      "--port",
      "/dev/ttyACM1",
      "--before",
      "no-reset",
      "--after",
      "no-reset",
      "erase-region",
      "0x9000",
      "0x6000",
    ]);
    expect(tool.runs()[3]?.args?.slice(2)).toEqual([
      "--before",
      "no-reset",
      "--after",
      "watchdog-reset",
      "--no-stub",
      "chip-id",
    ]);
  });

  it("flashes the idle image after the touch, and leaves the chip in the bootloader with reset: false", async () => {
    const image = { parts: [{ offset: 0x0, data: new Uint8Array(64) }] };
    const resetting = failsThenAnswers();
    const b = board(resetting, { reboots: true });
    const driver = new EspDriver({ esptool: resetting.command, touch: b.touch, touchTimings: timings });
    await driver.flash(b.target, image, call());
    expect(b.seen).toEqual(["sketch", "rom", "sketch-again"]);
    expect(resetting.runs()[2]?.args?.slice(0, 7)).toEqual([
      "--port",
      "/dev/ttyACM1",
      "--before",
      "no-reset",
      "--after",
      "no-reset",
      "write-flash",
    ]);
    expect(resetting.runs()[3]?.args?.slice(4)).toEqual(["--after", "watchdog-reset", "--no-stub", "chip-id"]);

    const staying = failsThenAnswers();
    const c = board(staying, { reboots: true });
    const bootloader = new EspDriver({ esptool: staying.command, touch: c.touch, touchTimings: timings });
    await bootloader.flash(c.target, image, call(), { reset: false });
    expect(c.seen).toEqual(["sketch", "rom"]);
    expect(staying.runs()[2]?.args?.slice(2, 7)).toEqual([
      "--before",
      "no-reset",
      "--after",
      "no-reset",
      "write-flash",
    ]);
    expect(staying.runs()).toHaveLength(3);
  });

  it("does not wait after a run that leaves the chip in the bootloader", async () => {
    const tool = failsThenAnswers();
    const b = board(tool, { reboots: true });
    const driver = new EspDriver({ esptool: tool.command, touch: b.touch, touchTimings: timings });
    await driver.enterBootloader(b.target, call());
    expect(b.seen).toEqual(["sketch", "rom"]);
    expect(tool.runs()[2]?.args?.slice(2)).toEqual([
      "--before",
      "no-reset",
      "--after",
      "no-reset",
      "--no-stub",
      "chip-id",
    ]);
    expect(tool.runs()).toHaveLength(3);
  });

  it("reads the eFuses through espefuse after the touch, and restarts the chip with esptool", async () => {
    const efuse = failsThenAnswers({ efuse: "esp32c6-espefuse-summary.json" });
    const b = board(efuse);
    const esptool = fakeTool({});
    const driver = new EspDriver({
      esptool: esptool.command,
      espefuse: efuse.command,
      touch: b.touch,
      touchTimings: timings,
    });
    const dump = await driver.readEfuse(b.target, call());
    expect(Object.keys(dump).length).toBeGreaterThan(0);
    expect(efuse.runs().map((run) => run.args?.slice(0, 6))).toEqual([
      ["--port", "/dev/ttyACM0", "--before", "default-reset", "--after", "no-reset"],
      ["--port", "/dev/ttyACM1", "--before", "no-reset", "--after", "no-reset"],
    ]);
    expect(esptool.runs().map((run) => run.args)).toEqual([
      ["version"],
      ["--port", "/dev/ttyACM1", "--before", "no-reset", "--after", "watchdog-reset", "--no-stub", "chip-id"],
    ]);
  });

  it("counts the time to come back from when the device left the bus", async () => {
    const tool = failsThenAnswers();
    // Leaves 250 ms after the touch and is away 150 ms: back 400 ms after the touch, past returnMs (300) from the
    // touch but within it from leaving; leaveMs (1000) leaves room for a slow machine.
    const b = board(tool, { leaveAfter: 250, awayMs: 150 });
    const driver = new EspDriver({
      esptool: tool.command,
      touch: b.touch,
      touchTimings: { ...timings, returnMs: 300, leaveMs: 1000 },
    });
    await driver.reset(b.target, call());
    expect(b.seen).toEqual(["sketch", "rom"]);
  });

  it("follows a device the registry reports gone only after esptool failed, without touching it", async () => {
    const tool = fakeTool({ print: "serial-exception.txt", exit: 2, before: { "no-reset": {} } });
    let failedAt: number | undefined;
    const first = sketch("sketch");
    const target: DriverTarget = {
      port: first.tty,
      device: first,
      current: () => {
        if (tool.runs().length < 2) return first;
        failedAt ??= Date.now();
        // The registry hears of the removal 60 ms after esptool failed, and of the ROM 30 ms later.
        const late = Date.now() - failedAt;
        return late < 60 ? first : late < 90 ? null : rom;
      },
    };
    const touched: string[] = [];
    const driver = new EspDriver({
      esptool: tool.command,
      touch: async (port) => {
        touched.push(port);
      },
      touchTimings: timings,
    });
    await driver.reset(target, call());
    expect(touched).toEqual([]);
    expect(tool.runs()[2]?.args?.slice(0, 4)).toEqual(["--port", "/dev/ttyACM1", "--before", "no-reset"]);
  });

  it("starts over on the sketch that took the bus from USB-Serial/JTAG while the run failed", async () => {
    // The previous call's reset started the sketch only after that call returned: this run met the ROM's
    // USB-Serial/JTAG on its way out, on the tty name the sketch then took.
    const tool = fakeTool({ print: "connect-failed.txt", exit: 2, before: { "no-reset": {} } });
    const leaving = device("usb-serial-jtag", { key: "rom-leaving", product: "USB JTAG/serial debug unit" });
    const running = sketch("sketch");
    let touchedAt: number | undefined;
    const touched: string[] = [];
    const target: DriverTarget = {
      port: leaving.tty,
      device: leaving,
      current: () => {
        if (tool.runs().length < 2) return leaving;
        if (touchedAt === undefined) return running;
        return Date.now() < touchedAt + 30 ? null : rom;
      },
    };
    const driver = new EspDriver({
      esptool: tool.command,
      touch: async (port) => {
        touched.push(port);
        touchedAt = Date.now();
      },
      touchTimings: timings,
    });
    await driver.eraseRegion(target, 0x9000, 0x1000, call());
    expect(touched).toEqual(["/dev/ttyACM0"]);
    expect(tool.runs().map((run) => run.args?.slice(0, 6))).toEqual([
      ["version"],
      ["--port", "/dev/ttyACM0", "--before", "usb-reset", "--after", "hard-reset"],
      ["--port", "/dev/ttyACM0", "--before", "default-reset", "--after", "watchdog-reset"],
      ["--port", "/dev/ttyACM1", "--before", "no-reset", "--after", "no-reset"],
      ["--port", "/dev/ttyACM1", "--before", "no-reset", "--after", "watchdog-reset"],
    ]);
  });

  it("fails as unreachable when the touch does not restart the board, with the reason of a touch that failed", async () => {
    const tool = fakeTool({ print: "connect-failed.txt", exit: 2 });
    const b = board(tool, { ignoresTouch: true });
    const driver = new EspDriver({ esptool: tool.command, touch: b.touch, touchTimings: timings });
    await expect(driver.probe(b.target, call())).rejects.toMatchObject({
      kind: "failed",
      failure: "connect",
      message:
        "esptool flash-id failed: Failed to connect to Espressif device: No serial data received; a 1200 baud touch did not restart the board into download mode",
    });
    expect(b.touched).toEqual(["/dev/ttyACM0"]);
    expect(tool.runs()).toHaveLength(2);

    const busy = new EspDriver({
      esptool: tool.command,
      touch: async () => {
        throw new Error("Error Resource temporarily unavailable Cannot lock port");
      },
      touchTimings: timings,
    });
    await expect(busy.probe(b.target, call())).rejects.toMatchObject({
      failure: "connect",
      message:
        "esptool flash-id failed: Failed to connect to Espressif device: No serial data received; the 1200 baud touch failed: Error Resource temporarily unavailable Cannot lock port",
    });
  });

  it("does not touch with too little time left before the deadline", async () => {
    const tool = fakeTool({ print: "connect-failed.txt", exit: 2 });
    const b = board(tool);
    const driver = new EspDriver({ esptool: tool.command, touch: b.touch, touchTimings: timings });
    const late = { deadline: performance.now() + 500, signal: new AbortController().signal };
    await expect(driver.probe(b.target, late)).rejects.toMatchObject({
      failure: "connect",
      message:
        "esptool flash-id failed: Failed to connect to Espressif device: No serial data received; too little time was left for a 1200 baud touch",
    });
    expect(b.touched).toEqual([]);
  });

  it("stops waiting for the board when the call's signal aborts", async () => {
    const tool = fakeTool({ print: "connect-failed.txt", exit: 2 });
    const b = board(tool, { ignoresTouch: true });
    const driver = new EspDriver({
      esptool: tool.command,
      touch: b.touch,
      touchTimings: { ...timings, leaveMs: 60_000 },
    });
    const controller = new AbortController();
    const probe = driver.probe(b.target, call(controller.signal));
    await until(() => b.touched.length === 1);
    const reason = new DriverError("timeout", "probe", "probe did not finish within 30 s");
    controller.abort(reason);
    await expect(probe).rejects.toBe(reason);
  });

  it("touches nothing on another interface, on a target it cannot follow, or for a failure that keeps the device", async () => {
    const touched: string[] = [];
    const touch = async (port: string) => {
      touched.push(port);
    };
    const failing = new EspDriver({
      esptool: fakeTool({ print: "connect-failed.txt", exit: 2 }).command,
      touch,
      touchTimings: timings,
    });
    const jtag = { ...target("usb-serial-jtag"), current: () => device("usb-serial-jtag") };
    await expect(failing.probe(jtag, call())).rejects.toMatchObject({ failure: "connect" });
    await expect(failing.probe(target("usb-cdc"), call())).rejects.toMatchObject({ failure: "connect" });
    const secure = new EspDriver({
      esptool: fakeTool({ print: "secure-download-mode.txt", exit: 2 }).command,
      touch,
      touchTimings: timings,
    });
    const cdc = target("usb-cdc");
    await expect(secure.probe({ ...cdc, current: () => cdc.device }, call())).rejects.toMatchObject({
      failure: null,
      message: "esptool flash-id failed: The 'flash-id' command is not available in Secure Download Mode.",
    });
    expect(touched).toEqual([]);
  });
});

describe("a USB-Serial/JTAG device that stopped answering (#194)", () => {
  const timings = { pollMs: 5, goneMs: 30, leaveMs: 300, returnMs: 2000, minMs: 1000 };
  const silent = device("usb-serial-jtag", { key: "silent", product: "USB JTAG/serial debug unit" });
  const cdc = device("usb-cdc", { key: "cdc", tty: "/dev/ttyACM1", pid: "0009" });
  /** esptool fails on `--before usb-reset` and works on the firmware's own USB (`default-reset`). */
  const tool = () => fakeTool({ print: "connect-failed.txt", exit: 2, before: { "default-reset": {} } });
  const setup = (outcome: UsbResetOutcome, followed: boolean) => {
    const esptool = tool();
    const resets: string[] = [];
    let now = silent;
    const driver = new EspDriver({
      esptool: esptool.command,
      touchTimings: timings,
      usbReset: async ({ tty }) => {
        resets.push(tty);
        if (outcome === "left") now = cdc;
        return outcome;
      },
    });
    const target: DriverTarget = {
      port: silent.tty,
      device: silent,
      ...(followed && { current: () => now }),
    };
    return { driver, target, resets, ports: () => esptool.runs().map((run) => run.args?.[1]) };
  };

  it("resets it from the host and runs again on the device that takes its place", async () => {
    const t = setup("left", true);
    await t.driver.eraseRegion(t.target, 0x9000, 0x1000, call());
    expect(t.resets).toEqual(["/dev/ttyACM0"]);
    expect(t.ports().slice(1)).toEqual(["/dev/ttyACM0", "/dev/ttyACM1"]);
  });

  it("fails with usb_reset when the call cannot follow the board, so the caller runs it again", async () => {
    const t = setup("left", false);
    await expect(t.driver.reset(t.target, call())).rejects.toMatchObject({
      kind: "failed",
      failure: "usb_reset",
      message: expect.stringMatching(/; its USB device had stopped answering and was reset from the host$/),
    });
    expect(t.ports().slice(1)).toEqual(["/dev/ttyACM0"]);
  });

  it("runs once more on the same device when the reset brought it back, and only once", async () => {
    for (const followed of [true, false]) {
      const t = setup("reset", followed);
      await expect(t.driver.reset(t.target, call())).rejects.toMatchObject({ failure: "connect" });
      expect(t.resets).toEqual(["/dev/ttyACM0"]);
      expect(t.ports().slice(1)).toEqual(["/dev/ttyACM0", "/dev/ttyACM0"]);
    }
  });

  it("runs again on the tty the same device has after the reset, also when the registry hears of it later", async () => {
    // cdc_acm took another minor: the same device number under another name, after a scan without the tty.
    const renamed = device("usb-serial-jtag", { key: "renamed", tty: "/dev/ttyACM4", product: silent.product });
    const esptool = tool();
    let now: SerialDevice | null = silent;
    const driver = new EspDriver({
      esptool: esptool.command,
      touchTimings: timings,
      usbReset: async () => {
        setTimeout(() => (now = null), 5);
        setTimeout(() => (now = renamed), 20);
        return "reset";
      },
    });
    const target: DriverTarget = { port: silent.tty, device: silent, current: () => now };
    await expect(driver.reset(target, call())).rejects.toMatchObject({ failure: "connect" });
    expect(
      esptool
        .runs()
        .map((run) => run.args?.[1])
        .slice(1),
    ).toEqual(["/dev/ttyACM0", "/dev/ttyACM4"]);
  });

  it("follows a device that left while it was checked, though this check reset nothing", async () => {
    // The end of a lease cancels its port's reset, which the kernel still finishes under the cleanup's first step.
    const esptool = tool();
    let now = silent;
    const driver = new EspDriver({
      esptool: esptool.command,
      touchTimings: timings,
      usbReset: async () => {
        now = cdc;
        return "unchanged";
      },
    });
    const target: DriverTarget = { port: silent.tty, device: silent, current: () => now };
    await driver.eraseRegion(target, 0x9000, 0x1000, call());
    expect(
      esptool
        .runs()
        .map((run) => run.args?.[1])
        .slice(1),
    ).toEqual(["/dev/ttyACM0", "/dev/ttyACM1"]);
  });

  it("keeps esptool's error when the device answers", async () => {
    for (const followed of [true, false]) {
      const t = setup("unchanged", followed);
      await expect(t.driver.reset(t.target, call())).rejects.toMatchObject({
        failure: "connect",
        message: expect.not.stringContaining("reset from the host"),
      });
      expect(t.ports().slice(1)).toEqual(["/dev/ttyACM0"]);
    }
  });
});

describe("touchThrough", () => {
  function binding(options: { openFails?: boolean; gone?: boolean } = {}) {
    const calls: unknown[] = [];
    return {
      calls,
      open: async (opened: { path: string; baudRate: number; hupcl: boolean }) => {
        calls.push(["open", opened]);
        if (options.openFails) throw new Error("Error: No such file or directory, cannot open /dev/ttyACM0");
        return {
          set: async (flags: { dtr: boolean; rts: boolean }) => {
            calls.push(["set", flags]);
            if (options.gone) throw new Error("Error: Broken pipe, cannot set");
          },
          close: async () => {
            calls.push(["close"]);
            if (options.gone) throw new Error("Error: Broken pipe");
          },
        };
      },
    };
  }

  it("opens the port at 1200 baud without a hang-up, drops DTR and RTS, and closes it", async () => {
    const b = binding();
    await touchThrough(b)("/dev/ttyACM0");
    expect(b.calls).toEqual([
      ["open", { path: "/dev/ttyACM0", baudRate: TOUCH_BAUD, hupcl: false }],
      ["set", { dtr: false, rts: false }],
      ["close"],
    ]);
    expect(TOUCH_BAUD).toBe(1200);
  });

  it("takes a device that leaves as soon as the port is open as a touch that worked", async () => {
    const b = binding({ gone: true });
    await touchThrough(b)("/dev/ttyACM0");
    expect(b.calls.at(-1)).toEqual(["close"]);
  });

  it("rejects when the port cannot be opened", async () => {
    await expect(touchThrough(binding({ openFails: true }))("/dev/ttyACM0")).rejects.toThrow("cannot open");
  });
});
