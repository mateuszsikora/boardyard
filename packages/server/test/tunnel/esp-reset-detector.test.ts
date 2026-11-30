import { expect, it, vi } from "vitest";
import { EspResetDetector, lineControl } from "../../src/tunnel/esp-reset-detector.ts";
import { Rfc2217 } from "../../src/tunnel/rfc2217.ts";

it("accepts pyserial open and translates the classic bootloader and hard reset sequences once", () => {
  const detector = new EspResetDetector();
  const line = (dtr: boolean, rts: boolean) => detector.change({ dtr, rts });
  expect([line(true, false), line(true, true)]).toEqual(["pass", "pass"]);
  expect([line(false, true), line(true, true), line(true, false), line(false, false)]).toEqual([
    "hold",
    "hold",
    "bootloader",
    "pass",
  ]);
  expect([line(false, true), line(false, false)]).toEqual(["hold", "run"]);
});

it.each(["uart", "usb-serial-jtag", "usb-cdc"] as const)("maps esptool controls on %s", async (interfaceType) => {
  const reset = vi.fn(async () => {});
  const setLines = vi.fn(() => true);
  const baud = vi.fn(() => true);
  const endpoint = {
    baud: 1200,
    device: { interfaceType },
    write: () => true,
    purge: async () => true,
    setBaud: baud,
    setLines,
    rememberLines: () => true,
    subscribe: () => () => {},
  };
  const stop = new AbortController();
  const control = lineControl(
    endpoint,
    { dtr: false, rts: false },
    {
      esp: true,
      active: () => true,
      signal: stop.signal,
      reset,
      failed: () => {
        throw new Error("reset failed");
      },
    },
  );
  for (const requested of [0, 1, 2, 3, 17, 19]) expect(control(requested)).toBe(1);
  for (const requested of [13, 14, 15, 16, 18]) expect(control(requested)).toBe(14);
  const rfc = new Rfc2217({ endpoint, control, send: () => {} });
  rfc.receive(Uint8Array.of(255, 250, 44, 1, 0, 0, 4, 176, 255, 240));
  expect(baud).toHaveBeenCalledWith(1200);
  for (const value of [8, 11, 9, 8, 12, 9]) rfc.receive(Uint8Array.of(255, 250, 44, 5, value, 255, 240));
  if (interfaceType === "usb-cdc") {
    expect(reset).not.toHaveBeenCalled();
    expect(setLines.mock.calls).toHaveLength(6);
    expect(setLines).toHaveBeenCalledWith({ dtr: true, rts: false }, true);
  } else {
    expect(reset.mock.calls).toEqual([["bootloader"]]);
    expect(setLines).toHaveBeenCalledWith({ dtr: false, rts: true }, false);
  }
  stop.abort();
});
