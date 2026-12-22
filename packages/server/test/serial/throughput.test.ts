// The performance spike of plan U8 (R32): seven ports at the full rate of 921600 baud, through the production tty
// transport, the logical port and the log writer on the real clock and file system, must lose no bytes and keep the
// event loop's lag under 50 ms at p99. Each port is a pseudo-terminal that a writer process feeds in 32-byte writes,
// the USB packet size of a CH340, so the reads are as small as on a real USB-UART bridge. Every run reports the
// maximum lag and the count above 50 ms; a run with BOARDYARD_SPIKE_SECONDS set (as the Raspberry Pi checks of #47 ran it) also
// holds the maximum under the single-pause limit. The writer's rate and the lag depend on what else loads the machine,
// so the short run of `pnpm test` measures again, up to twice, when only they fail; a lost or changed byte fails at once.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it, vi } from "vitest";
import { systemClock } from "../../src/clock.ts";
import { decodeRecords, SEGMENT_HEADER_BYTES } from "../../src/serial/log-format.ts";
import { openSessionLog } from "../../src/serial/log-writer.ts";
import { LogicalPort } from "../../src/serial/logical-port.ts";
import { MemorySegmentIndex } from "../../src/serial/segment-index.ts";
import { openSerialportTransport } from "../../src/serial/serialport-transport.ts";
import { tempDir } from "../db/helpers.ts";

const PORTS = 7;
/** 921600 baud, 8N1: ten bits on the wire per byte. */
const BYTES_PER_SECOND = 921600 / 10;
/** One full-speed bulk packet of a CH340, which hands over at most this much per read. */
const CHUNK_BYTES = 32;
const SECONDS = Number(process.env.BOARDYARD_SPIKE_SECONDS ?? 3);
const LAG_LIMIT_MS = 50;
/** The longest single event-loop pause allowed in a hardware run (docs/decisions/server.md). */
const SINGLE_PAUSE_LIMIT_MS = 250;
/** Starts the message of a failed check that the machine's load can fail without a fault in the server. */
const LOAD_DEPENDENT = "depends on the machine's load";
/** The short run measures again after such a failure; the spike run reports its one measurement. */
const RETRIES = process.env.BOARDYARD_SPIKE_SECONDS === undefined ? 2 : 0;

/** Byte `n` of a port's output: printable text with a line ending every 80 bytes, repeating every 1520 bytes. */
const byteAt = (port: number, n: number) => (n % 80 === 79 ? 0x0a : 0x20 + ((n * 7 + port) % 95));

// Opens one pty per port, prints the slave names, waits for a line on stdin, then writes each port's bytes at the
// given rate for the given seconds, prints the bytes sent per port, and keeps the ptys open until stdin closes. It
// exits at once when stdin closes before the start. One thread wakes every CHUNK_BYTES' worth of time (~0.35 ms) and
// writes the next chunk to every port that is due. The writes do not block: a port whose reader falls behind keeps
// its bytes due and gets them later, so nothing is lost, the rate drops, and the rate check below fails.
const WRITER = `
import os, pty, sys, time, tty
ports, rate, chunk, seconds = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4])
def byte_at(port, n): return 0x0a if n % 80 == 79 else 0x20 + (n * 7 + port) % 95
period = 1520
patterns = [bytes(byte_at(p, n) for n in range(2 * period)) for p in range(ports)]
pairs = [pty.openpty() for _ in range(ports)]
for master, slave in pairs:
    tty.setraw(slave)
    os.set_blocking(master, False)
print(" ".join(os.ttyname(slave) for master, slave in pairs), flush=True)
# stdin closed before the start: the test failed while setting up, and nobody reads the ptys.
if not sys.stdin.readline(): sys.exit(1)
sent = [0] * ports
start = time.monotonic()
while True:
    elapsed = time.monotonic() - start
    if elapsed >= seconds: break
    due = int(elapsed * rate) // chunk * chunk
    for p, (master, slave) in enumerate(pairs):
        while sent[p] < due:
            offset = sent[p] % period
            try:
                sent[p] += os.write(master, patterns[p][offset:offset + chunk])
            except BlockingIOError:
                break
    # Until the next chunk is due, and a short pause when a port is behind, so a full pty is not polled hot.
    time.sleep(max(0.0002, (min(sent) // chunk * chunk + chunk) / rate - (time.monotonic() - start)))
print(" ".join(map(str, sent)), flush=True)
sys.stdin.read()
`;

describe("throughput", () => {
  it.skipIf(process.platform === "win32")(
    `records ${PORTS} ports at 921600 baud for ${SECONDS} s without loss and with p99 event-loop lag under 50 ms`,
    {
      timeout: (SECONDS + 60) * 1000,
      // A RegExp: Vitest 5.1 drops a function condition before the test runs, and then retries on every error.
      retry: { count: RETRIES, condition: new RegExp(`^${LOAD_DEPENDENT}`) },
    },
    async () => {
      const writer = spawn("python3", [
        "-I",
        "-S",
        "-c",
        WRITER,
        String(PORTS),
        String(BYTES_PER_SECOND),
        String(CHUNK_BYTES),
        String(SECONDS),
      ]);
      const exited = once(writer, "close").catch((error: unknown) => error);
      const lines = createInterface({ input: writer.stdout })[Symbol.asyncIterator]();
      /** The writer's next line; a writer that could not start or died is an error that says so. */
      const nextLine = async () => {
        const { value } = await lines.next();
        if (typeof value !== "string") throw new Error(`the pty writer (python3) ended: ${String(await exited)}`);
        return value;
      };
      const ports: LogicalPort[] = [];
      const logs: Awaited<ReturnType<typeof openSessionLog>>[] = [];
      try {
        const ttys = (await nextLine()).split(" ");
        const dataDir = tempDir("boardyard-spike-");
        const index = new MemorySegmentIndex();
        const fannedOut = Array.from({ length: PORTS }, () => 0);
        logs.push(
          ...(await Promise.all(
            ttys.map((_, i) =>
              openSessionLog({
                dataDir,
                index,
                clock: systemClock,
                leaseId: "l_spike",
                boardId: `c6-00000${i}`,
                runId: "spike",
              }),
            ),
          )),
        );
        for (const [i, tty] of ttys.entries()) {
          // A pty has no baud rate; the writer sets the pace of 921600 baud.
          const port = await LogicalPort.open(
            { boardId: `c6-00000${i}`, open: openSerialportTransport },
            { tty, usbPath: `1-2.${i}`, interfaceNumber: 0, interfaceType: "uart" },
          );
          port.record(logs[i] ?? null);
          port.subscribe((chunk) => {
            fannedOut[i] = (fannedOut[i] ?? 0) + chunk.length;
          });
          ports.push(port);
        }
        // Measure elapsed time between 10 ms ticks, including host scheduling delays.
        const intervals: number[] = [];
        let lastTick = performance.now();
        const sampler = setInterval(() => {
          const now = performance.now();
          intervals.push(now - lastTick);
          lastTick = now;
        }, 10);
        const cpuBefore = process.cpuUsage();
        const started = performance.now();
        writer.stdin.write("start\n");
        const sent = (await nextLine()).split(" ").map(Number);
        const cpu = process.cpuUsage(cpuBefore);
        const elapsedSeconds = (performance.now() - started) / 1000;
        clearInterval(sampler);
        await vi.waitFor(() => expect(fannedOut).toEqual(sent), { timeout: 5000 });
        await Promise.all(ports.splice(0).map((port) => port.close()));
        await Promise.all(logs.splice(0).map((log) => log.close()));

        intervals.sort((a, b) => a - b);
        const maxLagMs = intervals.at(-1);
        const p99LagMs = intervals[Math.ceil(intervals.length * 0.99) - 1];
        if (maxLagMs === undefined || p99LagMs === undefined) throw new Error("no event-loop samples");
        const exceedances = intervals.filter((ms) => ms > LAG_LIMIT_MS).length;
        const total = sent.reduce((sum, bytes) => sum + bytes, 0);
        console.log(
          `throughput spike: ${PORTS} ports, ${SECONDS} s, ${(total / SECONDS / 1024).toFixed(0)} KiB/s in total, ` +
            `process CPU ${(((cpu.user + cpu.system) / 1e6 / elapsedSeconds) * 100).toFixed(0)}% of a core, ` +
            `event-loop lag max ${maxLagMs.toFixed(1)} ms, p99 ${p99LagMs.toFixed(1)} ms, ` +
            `${exceedances}/${intervals.length} samples above ${LAG_LIMIT_MS} ms`,
        );

        for (let i = 0; i < PORTS; i++) {
          const bytes = sent[i] ?? 0;
          let recorded = 0;
          let mismatches = 0;
          for (const segment of index.list("l_spike", `c6-00000${i}`)) {
            const file = readFileSync(join(dataDir, segment.path));
            for (const { record } of decodeRecords(file.subarray(SEGMENT_HEADER_BYTES))) {
              if (record.type !== "data") continue;
              for (let k = 0; k < record.data.length; k++) {
                if (record.data[k] !== byteAt(i, recorded + k)) mismatches++;
              }
              recorded += record.data.length;
            }
          }
          expect({ port: i, recorded, mismatches }).toEqual({ port: i, recorded: bytes, mismatches: 0 });
        }
        // Only after every byte was checked: a writer starved of CPU sends less, and a busy host delays the timer.
        for (const [i, bytes] of sent.entries()) {
          expect(bytes, `${LOAD_DEPENDENT}: bytes the writer sent to port ${i}`).toBeGreaterThan(
            BYTES_PER_SECOND * SECONDS * 0.95,
          );
        }
        expect(p99LagMs, `${LOAD_DEPENDENT}: p99 event-loop lag in ms`).toBeLessThan(LAG_LIMIT_MS);
        if (process.env.BOARDYARD_SPIKE_SECONDS !== undefined) expect(maxLagMs).toBeLessThan(SINGLE_PAUSE_LIMIT_MS);
      } finally {
        // Only after a failure is anything left open here.
        await Promise.all(ports.map((port) => port.close()));
        await Promise.all(logs.map((log) => log.close()));
        writer.stdin.end();
        // A writer that is still feeding the ptys would block once nobody reads them.
        writer.kill();
        await exited;
      }
    },
  );
});
