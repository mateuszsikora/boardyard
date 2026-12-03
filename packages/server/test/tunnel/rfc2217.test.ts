import { expect, it, vi } from "vitest";
import type { SerialEndpoint } from "../../src/tunnel/endpoint.ts";
import { escapeData, Rfc2217 } from "../../src/tunnel/rfc2217.ts";

it("accepts pyserial 8N1 settings, reports baud and escapes literal IAC across chunks", async () => {
  const received: number[] = [];
  const replies: number[][] = [];
  const endpoint: SerialEndpoint = {
    baud: 115200,
    device: { interfaceType: "uart" },
    purge: async () => true,
    setBaud(rate) {
      Object.assign(this, { baud: rate });
      return true;
    },
    write(bytes) {
      received.push(...bytes);
      return true;
    },
    rememberLines: () => true,
    setLines: () => true,
    subscribe: () => () => {},
  };
  const rfc = new Rfc2217({ endpoint, send: (bytes) => replies.push([...bytes]), control: (v) => v });
  const sub = (cmd: number, ...payload: number[]) => [255, 250, 44, cmd, ...payload, 255, 240];
  const baud = [0, 14, 16, 0];
  const input = [
    45,
    255,
    255,
    ...sub(1, ...baud),
    ...sub(2, 8),
    ...sub(3, 1),
    ...sub(4, 1),
    ...sub(5, 8),
    ...sub(12, 3),
    0,
  ];
  for (const byte of input) rfc.receive(Uint8Array.of(byte));
  await Promise.resolve();
  expect(endpoint.baud).toBe(921600);
  expect(received).toEqual([45, 255, 0]);
  expect([...escapeData(Uint8Array.from(received))]).toEqual([45, 255, 255, 0]);
  expect(replies.slice(-6)).toEqual([
    sub(101, ...baud),
    sub(102, 8),
    sub(103, 1),
    sub(104, 1),
    sub(105, 8),
    sub(112, 3),
  ]);
});

it("asks the port for a purge without the tty while the lease is busy, and rejects an unknown direction", async () => {
  const purge = vi.fn(async (_direction: number, _tty?: boolean) => true);
  const endpoint: SerialEndpoint = {
    baud: 115200,
    device: { interfaceType: "uart" },
    purge,
    setBaud: () => true,
    write: () => true,
    rememberLines: () => true,
    setLines: () => true,
    subscribe: () => () => {},
  };
  const replies: number[][] = [];
  const rfc = new Rfc2217({
    endpoint,
    send: (bytes) => replies.push([...bytes]),
    control: (v) => v,
    acceptsInput: () => false,
  });
  const sub = (cmd: number, ...payload: number[]) => [255, 250, 44, cmd, ...payload, 255, 240];
  for (const value of [4, 1, 2, 3]) rfc.receive(Uint8Array.from(sub(12, value)));
  await Promise.resolve();
  expect(replies.slice(-4)).toEqual([sub(112, 0), sub(112, 1), sub(112, 2), sub(112, 3)]);
  expect(purge.mock.calls).toEqual([
    [1, false],
    [2, false],
    [3, false],
  ]);
});

it("answers a baud rate as asked while the lease is busy, without setting it, and rate 0 with the port's", () => {
  const setBaud = vi.fn(() => true);
  const endpoint: SerialEndpoint = {
    baud: 115200,
    device: { interfaceType: "usb-serial-jtag" },
    purge: async () => true,
    setBaud,
    write: () => true,
    rememberLines: () => true,
    setLines: () => true,
    subscribe: () => () => {},
  };
  const replies: number[][] = [];
  let busy = true;
  const rfc = new Rfc2217({
    endpoint,
    send: (bytes) => replies.push([...bytes]),
    control: (v) => v,
    acceptsInput: () => !busy,
  });
  const sub = (cmd: number, ...payload: number[]) => [255, 250, 44, cmd, ...payload, 255, 240];
  // pySerial opens an rfc2217:// port at 9600 and compares the answer with what it asked for.
  rfc.receive(Uint8Array.from(sub(1, 0, 0, 0x25, 0x80)));
  rfc.receive(Uint8Array.from(sub(1, 0, 0, 0, 0)));
  busy = false;
  rfc.receive(Uint8Array.from(sub(1, 0, 0, 0, 0)));
  expect(setBaud).not.toHaveBeenCalled();
  expect(replies.slice(-3)).toEqual([sub(101, 0, 0, 0x25, 0x80), sub(101, 0, 1, 0xc2, 0), sub(101, 0, 1, 0xc2, 0)]);
});
