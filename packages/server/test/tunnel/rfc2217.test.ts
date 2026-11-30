import { expect, it } from "vitest";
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
