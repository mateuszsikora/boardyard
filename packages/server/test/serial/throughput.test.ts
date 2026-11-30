// The performance spike of plan U8 (R32): seven synthetic transports at the full rate of 921600 baud, through the
// logical port and the log writer on the real clock and file system, must lose no bytes and keep the event loop's
// lag under 50 ms at p99. Both the 3 s CI run and the 5 min run report the maximum and the count above 50 ms.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { systemClock } from "../../src/clock.ts";
import { decodeRecords, SEGMENT_HEADER_BYTES } from "../../src/serial/log-format.ts";
import { openSessionLog } from "../../src/serial/log-writer.ts";
import { LogicalPort } from "../../src/serial/logical-port.ts";
import { MemorySegmentIndex } from "../../src/serial/segment-index.ts";
import type { TransportOpener } from "../../src/serial/transport.ts";
import { tempDir } from "../db/helpers.ts";

const PORTS = 7;
/** 921600 baud, 8N1: ten bits on the wire per byte. */
const BYTES_PER_SECOND = 921600 / 10;
const SECONDS = Number(process.env.BOARDYARD_SPIKE_SECONDS ?? 3);
/** How often the synthetic board delivers what is due, like reads returning what the tty buffered. */
const TICK_MS = 5;
const LAG_LIMIT_MS = 50;

/** Byte `n` of a board's synthetic output: printable text with a line ending every 80 bytes. */
const byteAt = (port: number, n: number) => (n % 80 === 79 ? 0x0a : 0x20 + ((n * 7 + port) % 95));

/** A transport that sends its board's synthetic output at the full rate until it is closed. */
function synthetic(port: number, sent: { bytes: number }): TransportOpener {
  return async (options, handlers) => {
    const started = performance.now();
    const timer = setInterval(() => {
      const due = Math.floor(((performance.now() - started) / 1000) * BYTES_PER_SECOND);
      const count = due - sent.bytes;
      if (count <= 0) return;
      const chunk = new Uint8Array(count);
      for (let i = 0; i < count; i++) chunk[i] = byteAt(port, sent.bytes + i);
      sent.bytes = due;
      handlers.data(chunk);
    }, TICK_MS);
    return {
      path: options.path,
      write: async () => {},
      purge: async () => {},
      setBaud: async () => {},
      setLines: async () => {},
      close: async () => {
        clearInterval(timer);
        handlers.closed(null);
      },
    };
  };
}

describe("throughput", () => {
  it(`records ${PORTS} ports at 921600 baud for ${SECONDS} s without loss and with p99 event-loop lag under 50 ms`, {
    timeout: (SECONDS + 60) * 1000,
  }, async () => {
    const dataDir = tempDir("boardyard-spike-");
    const index = new MemorySegmentIndex();
    const sent = Array.from({ length: PORTS }, () => ({ bytes: 0 }));
    const fannedOut = Array.from({ length: PORTS }, () => 0);
    const logs = await Promise.all(
      sent.map((_, i) =>
        openSessionLog({
          dataDir,
          index,
          clock: systemClock,
          leaseId: "l_spike",
          boardId: `c6-00000${i}`,
          runId: "spike",
        }),
      ),
    );
    // Measure elapsed time between 10 ms ticks, including host scheduling delays.
    const intervals: number[] = [];
    let lastTick = performance.now();
    const sampler = setInterval(() => {
      const now = performance.now();
      intervals.push(now - lastTick);
      lastTick = now;
    }, 10);
    const ports = await Promise.all(
      sent.map(async (counter, i) => {
        const port = await LogicalPort.open(
          { boardId: `c6-00000${i}`, open: synthetic(i, counter), baud: 921600 },
          { tty: `/dev/ttyUSB${i}`, usbPath: `1-2.${i}`, interfaceNumber: 0, interfaceType: "uart" },
        );
        port.record(logs[i] ?? null);
        port.subscribe((chunk) => {
          fannedOut[i] = (fannedOut[i] ?? 0) + chunk.length;
        });
        return port;
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, SECONDS * 1000));
    await Promise.all(ports.map((port) => port.close()));
    clearInterval(sampler);
    await Promise.all(logs.map((log) => log.close()));

    intervals.sort((a, b) => a - b);
    const maxLagMs = intervals.at(-1);
    const p99LagMs = intervals[Math.ceil(intervals.length * 0.99) - 1];
    if (maxLagMs === undefined || p99LagMs === undefined) throw new Error("no event-loop samples");
    const exceedances = intervals.filter((ms) => ms > LAG_LIMIT_MS).length;
    const total = sent.reduce((sum, s) => sum + s.bytes, 0);
    console.log(
      `throughput spike: ${PORTS} ports, ${SECONDS} s, ${(total / SECONDS / 1024).toFixed(0)} KiB/s in total, ` +
        `event-loop lag max ${maxLagMs.toFixed(1)} ms, p99 ${p99LagMs.toFixed(1)} ms, ` +
        `${exceedances}/${intervals.length} samples above ${LAG_LIMIT_MS} ms`,
    );

    for (let i = 0; i < PORTS; i++) {
      const counter = sent[i] as { bytes: number };
      expect(counter.bytes).toBeGreaterThan(BYTES_PER_SECOND * SECONDS * 0.95);
      expect(fannedOut[i]).toBe(counter.bytes);
      let recorded = 0;
      let mismatches = 0;
      for (const segment of index.list("l_spike", `c6-00000${i}`)) {
        const bytes = readFileSync(join(dataDir, segment.path));
        for (const { record } of decodeRecords(bytes.subarray(SEGMENT_HEADER_BYTES))) {
          if (record.type !== "data") continue;
          for (let k = 0; k < record.data.length; k++) {
            if (record.data[k] !== byteAt(i, recorded + k)) mismatches++;
          }
          recorded += record.data.length;
        }
      }
      expect({ port: i, recorded, mismatches }).toEqual({ port: i, recorded: counter.bytes, mismatches: 0 });
    }
    expect(p99LagMs).toBeLessThan(LAG_LIMIT_MS);
  });
});
