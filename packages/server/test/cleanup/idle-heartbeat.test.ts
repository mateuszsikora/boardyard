import { describe, expect, it } from "vitest";
import { parseIdleHeartbeat } from "../../src/cleanup/idle-heartbeat.ts";

const LINE = "BOARDYARD-IDLE v1 chip=esp32c6 mac=40:4c:ca:01:02:03 uptime=12 flash=ok sector=3 psram=none identify=off";

describe("parseIdleHeartbeat", () => {
  it("reads the spec's example line into structured fields", () => {
    expect(
      parseIdleHeartbeat("BOARDYARD-IDLE v1 chip=esp32c6 mac=40:4c:ca:01:02:03 uptime=7 flash=ok psram=8MB"),
    ).toEqual({
      version: 1,
      chip: "esp32c6",
      mac: "40:4c:ca:01:02:03",
      uptimeSeconds: 7,
      flash: "ok",
      flashSector: null,
      psramMb: 8,
      identify: null,
    });
  });

  it("reads the line the firmware prints, with the tested sector and the identify state", () => {
    expect(parseIdleHeartbeat(LINE)).toEqual({
      version: 1,
      chip: "esp32c6",
      mac: "40:4c:ca:01:02:03",
      uptimeSeconds: 12,
      flash: "ok",
      flashSector: 3,
      psramMb: null,
      identify: "off",
    });
  });

  it("reports no PSRAM for psram=none", () => {
    expect(parseIdleHeartbeat(LINE)?.psramMb).toBeNull();
  });

  it("reads identify=on", () => {
    expect(parseIdleHeartbeat(LINE.replace("identify=off", "identify=on"))?.identify).toBe("on");
  });

  it("reads a failed self-test and a missing self-test partition", () => {
    const parsed = parseIdleHeartbeat(LINE.replace("flash=ok sector=3", "flash=fail sector=none"));
    expect(parsed?.flash).toBe("fail");
    expect(parsed?.flashSector).toBeNull();
  });

  it("ignores a trailing carriage return, text before the marker and fields v1 does not know", () => {
    expect(parseIdleHeartbeat(`ets Jun  8 2016 00:22:57${LINE} board=devkit\r`)).toEqual(parseIdleHeartbeat(LINE));
  });

  it("normalizes the MAC to lowercase", () => {
    expect(parseIdleHeartbeat(LINE.replace("40:4c:ca", "40:4C:CA"))?.mac).toBe("40:4c:ca:01:02:03");
  });

  it("ignores a line of an unknown version instead of misparsing it", () => {
    expect(parseIdleHeartbeat(LINE.replace(" v1 ", " v2 "))).toBeNull();
    expect(parseIdleHeartbeat(LINE.replace(" v1 ", " 1 "))).toBeNull();
  });

  it("ignores lines that are not heartbeats", () => {
    expect(parseIdleHeartbeat("")).toBeNull();
    expect(parseIdleHeartbeat("OK")).toBeNull();
    expect(parseIdleHeartbeat("I (183) main_task: Calling app_main()")).toBeNull();
    expect(parseIdleHeartbeat("BOARDYARD-IDLE")).toBeNull();
    expect(parseIdleHeartbeat("XBOARDYARD-IDLE-NOT v1 chip=esp32")).toBeNull();
  });

  it.each([
    ["a missing required field", LINE.replace(" uptime=12", "")],
    ["a field given twice", `${LINE} flash=fail`],
    ["a token without a value", LINE.replace("flash=ok", "flash")],
    ["a malformed MAC", LINE.replace("40:4c:ca:01:02:03", "40:4c:ca:01:02")],
    ["a negative uptime", LINE.replace("uptime=12", "uptime=-1")],
    ["a fractional uptime", LINE.replace("uptime=12", "uptime=1.5")],
    ["an unknown flash result", LINE.replace("flash=ok", "flash=maybe")],
    ["a PSRAM size without a unit", LINE.replace("psram=none", "psram=8")],
    ["a zero PSRAM size", LINE.replace("psram=none", "psram=0MB")],
    ["an invalid sector", LINE.replace("sector=3", "sector=three")],
    ["an unknown identify state", LINE.replace("identify=off", "identify=blink")],
    ["an invalid chip name", LINE.replace("chip=esp32c6", "chip=ESP32-C6")],
  ])("rejects a heartbeat with %s", (_, line) => {
    expect(parseIdleHeartbeat(line)).toBeNull();
  });
});
