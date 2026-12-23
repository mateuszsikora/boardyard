import { once } from "node:events";
import { connect } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loopback } from "../../../src/devices/sim/rfc2217-loopback.ts";
import { PACER_LIMIT_BYTES, UartPacer } from "../../../src/devices/sim/uart-pacer.ts";
import type { SerialEndpoint } from "../../../src/tunnel/endpoint.ts";

const text = (chunks: Uint8Array[]) => Buffer.concat(chunks).toString("latin1");

describe("UartPacer", () => {
  let baud = 115_200;
  let sent: Uint8Array[] = [];
  let pacer: UartPacer;
  const total = () => sent.reduce((sum, chunk) => sum + chunk.length, 0);
  beforeEach(() => {
    vi.useFakeTimers();
    baud = 115_200;
    sent = [];
    pacer = new UartPacer(
      () => baud,
      (bytes) => sent.push(bytes),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends a short answer at once", () => {
    pacer.push(Buffer.from("answer"));
    expect(text(sent)).toBe("answer");
  });

  it("carries a flood at the baud rate, in order and complete", async () => {
    const flood = Buffer.from(Array.from({ length: 34_560 }, (_, index) => index % 251));
    for (let offset = 0; offset < flood.length; offset += 7000) pacer.push(flood.subarray(offset, offset + 7000));
    await vi.advanceTimersByTimeAsync(1000);
    expect(total()).toBeGreaterThan(11_000);
    expect(total()).toBeLessThan(12_000);
    baud = 921_600;
    await vi.advanceTimersByTimeAsync(300);
    expect(Buffer.concat(sent).equals(flood)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("catches up when the event loop kept its timer waiting", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    pacer.push(Buffer.alloc(50_000, "x"));
    for (let now = 1030; now <= 2020; now += 30) {
      clock.mockReturnValue(now);
      vi.runOnlyPendingTimers();
    }
    clock.mockRestore();
    expect(total()).toBeGreaterThan(11_500);
    expect(total()).toBeLessThan(12_000);
  });

  it("drops what waits on clear, and carries on after it", async () => {
    pacer.push(Buffer.alloc(50_000, "x"));
    pacer.clear();
    const before = total();
    expect(before).toBeLessThan(500);
    pacer.push(Buffer.from("SYNC"));
    await vi.advanceTimersByTimeAsync(100);
    expect(text(sent).slice(before)).toBe("SYNC");
  });

  it("keeps the newest output past its limit", async () => {
    pacer.push(Buffer.alloc(PACER_LIMIT_BYTES, "x"));
    pacer.push(Buffer.alloc(PACER_LIMIT_BYTES - 3, "y"));
    pacer.push(Buffer.from("end"));
    const before = total();
    baud = 100_000_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(total() - before).toBe(PACER_LIMIT_BYTES);
    expect(text(sent).slice(before)).toMatch(/^y+end$/);
  });
});

/** The loopback on an endpoint that accepts everything, and a TCP client connected to it. */
async function connected() {
  let emit: (bytes: Uint8Array) => void = () => {};
  const endpoint: SerialEndpoint = {
    baud: 115_200,
    device: { interfaceType: "uart" },
    write: () => true,
    purge: async () => true,
    setBaud: () => true,
    setLines: () => true,
    rememberLines: () => true,
    subscribe(listener) {
      emit = listener;
      return () => {};
    },
  };
  const server = await loopback(endpoint);
  const socket = connect(Number(server.path.split(":").at(-1)), "127.0.0.1");
  let received = Buffer.alloc(0);
  socket.on("data", (bytes) => {
    received = Buffer.concat([received, bytes as Buffer]);
  });
  // The server subscribes and sends its first Telnet options in one step.
  await once(socket, "data");
  return {
    emit: (bytes: Uint8Array) => emit(bytes),
    received: () => received,
    /** Sends PURGE-DATA and resolves with the position after its answer. */
    async purge(direction: number) {
      socket.write(Buffer.from([255, 250, 44, 12, direction, 255, 240]));
      const answer = Buffer.from([255, 250, 44, 112, direction, 255, 240]);
      await vi.waitFor(() => expect(received.includes(answer)).toBe(true));
      return received.indexOf(answer) + answer.length;
    },
    async close() {
      socket.destroy();
      await server.close();
    },
  };
}

it("answers a receive purge at once during a flood, and sends none of what waited after it", async () => {
  const client = await connected();
  try {
    client.emit(Buffer.alloc(500_000, "x"));
    const answered = await client.purge(1);
    client.emit(Buffer.from("SYNC"));
    await vi.waitFor(() => expect(client.received().includes("SYNC")).toBe(true));
    expect(client.received().subarray(answered).toString("latin1")).toBe("SYNC");
    expect(client.received().length).toBeLessThan(50_000);
  } finally {
    await client.close();
  }
});

it("keeps the output that waits when the client purges its transmit buffer", async () => {
  const client = await connected();
  try {
    client.emit(Buffer.concat([Buffer.alloc(4000, "x"), Buffer.from("end")]));
    const answered = await client.purge(2);
    expect(client.received().includes("end")).toBe(false);
    await vi.waitFor(() => expect(client.received().includes("end")).toBe(true));
    expect(client.received().length).toBeGreaterThan(answered);
    expect(client.received().toString("latin1").match(/x/g)).toHaveLength(4000);
  } finally {
    await client.close();
  }
});
