import { expect, it, vi } from "vitest";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import { LogicalPort, type PortDevice } from "../../src/serial/logical-port.ts";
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

it("acknowledges the purges esptool sends while its reset sequence runs as a driver reset on a UART bridge", async () => {
  const transports = new FakeTransports();
  const uart: PortDevice = { tty: "/dev/ttyUSB0", usbPath: "1-1.2.1", interfaceNumber: 0, interfaceType: "uart" };
  const port = await LogicalPort.open({ boardId: "esp32-8e97f7", open: transports.open }, uart);
  const driver = Promise.withResolvers<void>();
  const kinds: string[] = [];
  const stop = new AbortController();
  const control = lineControl(
    port,
    { dtr: false, rts: false },
    {
      esp: true,
      active: () => true,
      signal: stop.signal,
      reset: (kind) => {
        kinds.push(kind);
        return port.yieldTo(() => driver.promise);
      },
      failed: () => {
        throw new Error("reset failed");
      },
    },
  );
  const replies: number[][] = [];
  const rfc = new Rfc2217({ endpoint: port, control, send: (bytes) => replies.push([...bytes]) });
  const sub = (cmd: number, ...payload: number[]) => [255, 250, 44, cmd, ...payload, 255, 240];
  const send = async (...commands: number[][]) => {
    for (const command of commands) rfc.receive(Uint8Array.from(command));
    await port.settled();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const purges = () => transports.calls.filter((call) => call.op === "purge").map((call) => call.direction);
  const controls = (...values: number[]) => values.map((value) => sub(5, value));

  // pySerial's open with esptool's `ign_set_control`: 115200 8N1, no flow control, DTR and RTS on, both purges.
  await send(sub(1, 0, 1, 194, 0), sub(2, 8), sub(3, 1), sub(4, 1), ...controls(1, 8, 11), sub(12, 1), sub(12, 2));
  expect(purges()).toEqual([1, 2]);
  // esptool's ClassicReset; its setRTS sends DTR again. Releasing RTS with DTR asserted starts the driver reset.
  await send(...controls(9, 11, 9, 8, 12, 8, 9));
  expect(kinds).toEqual(["bootloader"]);
  expect(port.state).toBe("yielded");
  replies.length = 0;
  // `_connect_attempt`: flush_input and flushOutput, then a SYNC frame, while the driver still holds the tty.
  await send(sub(12, 1), sub(12, 2), [0xc0, 0x00, 0x08, 0x24, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0]);
  expect(replies).toEqual([sub(112, 1), sub(112, 2)]);
  expect(purges()).toEqual([1, 2]);

  driver.resolve();
  await vi.waitFor(() => expect(port.state).toBe("open"));
  replies.length = 0;
  await send(sub(12, 1));
  expect(replies).toEqual([sub(112, 1)]);
  expect(purges()).toEqual([1, 2, 1]);
  stop.abort();
  await port.close();
});
