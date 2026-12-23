// Session logs written and read back (plan U8, R7, R14, KTD7): timestamps, cursors, times, limits, segment
// rotation, restart markers, the disk guard's gap markers, the SQLite segment index, and the cap of a long lease's
// log (plan U27).

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type FileHandle, open as openFile } from "node:fs/promises";
import { join } from "node:path";
import type { LogEntry, LogRead } from "@boardyard/shared";
import { BoardyardError } from "@boardyard/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { openDatabase } from "../../src/db/client.ts";
import { lease } from "../../src/db/schema.ts";
import { DiskGuard } from "../../src/serial/disk-guard.ts";
import { decodeSegmentHeader, encodeData, SEGMENT_HEADER_BYTES } from "../../src/serial/log-format.ts";
import { MAX_HOLD_BYTES, MAX_LINE_BYTES, type ReadLogOptions, readLog } from "../../src/serial/log-reader.ts";
import {
  logDirectory,
  openSessionLog,
  RESTART_DETAIL,
  type SessionLogOptions,
  type SessionLogWriter,
  segmentFileName,
} from "../../src/serial/log-writer.ts";
import { MemorySegmentIndex, type SegmentIndex, SqliteSegmentIndex } from "../../src/serial/segment-index.ts";
import { tempDir } from "../db/helpers.ts";

const LEASE = "l_1";
const BOARD = "c6-a1b2c3";

const opened: SessionLogWriter[] = [];

// Node 26 throws an uncaught error for a FileHandle that is garbage-collected open. Closing twice is harmless.
afterEach(async () => {
  for (const log of opened.splice(0)) await log.close().catch(() => {});
});

function setup(options: Partial<SessionLogOptions> = {}) {
  const dataDir = options.dataDir ?? tempDir("boardyard-log-");
  const index = options.index ?? new MemorySegmentIndex();
  const clock = (options.clock as FakeClock | undefined) ?? new FakeClock("2026-11-27T10:00:00Z");
  const base = { dataDir, index, clock, leaseId: LEASE, boardId: BOARD, runId: "run-a", ...options };
  const read = (query: Partial<ReadLogOptions> = {}) =>
    readLog({ dataDir, index, leaseId: LEASE, boardId: BOARD, format: "lines", ...query });
  return {
    dataDir,
    index,
    clock,
    base,
    open: async (more: Partial<SessionLogOptions> = {}) => {
      const log = await openSessionLog({ ...base, ...more });
      opened.push(log);
      return log;
    },
    read,
  };
}

const text = (s: string) => new TextEncoder().encode(s);
const lines = (read: LogRead) => (read.format === "lines" ? read.entries : []);
const raw = (read: LogRead) => (read.format === "raw" ? Buffer.from(read.data, "base64").toString() : "");
const texts = (entries: LogEntry[]) => entries.map((e) => (e.kind === "line" ? `${e.dir}:${e.text}` : `[${e.marker}]`));

describe("session log", () => {
  it("reports repeated rotation losses in one gap when the lease ends with no more data", async () => {
    const { index, open, read } = setup({ segmentBytes: 52 });
    const log = await open();
    log.write("rx", text("one\n"));
    const beforeGap = log.cursor();
    const add = vi.spyOn(index, "add").mockImplementation(() => {
      throw new Error("SQLITE_BUSY");
    });
    log.write("rx", text("two\n"));
    log.write("tx", text("12345"));
    await expect(log.flush()).rejects.toThrow("SQLITE_BUSY");
    add.mockRestore();
    await log.close();
    expect(lines(await read({ since: beforeGap }))).toMatchObject([
      { kind: "marker", marker: "gap", detail: "segment index unavailable; 41 encoded bytes were lost" },
    ]);
    expect(index.list(LEASE, BOARD).map((s) => [s.seq, s.endedAt])).toEqual([
      [1, expect.any(Date)],
      [2, expect.any(Date)],
    ]);
  });

  it("retries a failed index finalization before draining the already queued segment", async () => {
    const error = new Error("SQLite busy");
    const reported = Promise.withResolvers<unknown>();
    const { index, open, read, dataDir } = setup({ segmentBytes: 52, onError: (e) => reported.resolve(e) });
    const finish = vi.spyOn(index, "finish").mockImplementationOnce(() => {
      throw error;
    });
    const log = await open();
    log.write("rx", text("one\n"));
    log.write("rx", text("two\n"));
    expect(await reported.promise).toBe(error);
    expect(index.list(LEASE, BOARD)[0]?.endedAt).toBeNull();
    await log.flush();
    expect(finish).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(dataDir, "logs", LEASE, BOARD, "000001.log"))).toHaveLength(52);
    expect(texts(lines(await read()))).toEqual(["rx:one", "rx:two"]);
    log.write("rx", text("three\n"));
    await log.flush();
    finish.mockImplementationOnce(() => {
      throw error;
    });
    await log.close();
    expect(texts(lines(await read()))).toEqual(["rx:one", "rx:two", "rx:three"]);
  });

  it("writes and closes the files of the queued segments when the index keeps failing during the close", async () => {
    const { index, open, read } = setup({ segmentBytes: 52 });
    const openFiles = () => readdirSync("/dev/fd").length;
    const before = openFiles();
    const log = await open();
    const finish = vi.spyOn(index, "finish").mockImplementation(() => {
      throw new Error("SQLITE_BUSY");
    });
    log.write("rx", text("one\n"));
    log.write("rx", text("two\n"));
    await expect(log.close()).rejects.toThrow("SQLITE_BUSY");
    expect(index.list(LEASE, BOARD).map((s) => s.endedAt)).toEqual([null, null]);
    expect(openFiles()).toBe(before);
    expect(texts(lines(await read()))).toEqual(["rx:one", "rx:two"]);
    finish.mockRestore();
    await log.close();
    expect(index.list(LEASE, BOARD).map((s) => s.endedAt)).toEqual([expect.any(Date), expect.any(Date)]);
    expect(texts(lines(await read()))).toEqual(["rx:one", "rx:two"]);
  });

  it("does not write queued records twice when a flush starts while a failed close writes them", async () => {
    const { index, open, read } = setup({ segmentBytes: 52 });
    const log = await open();
    const flushed = Promise.withResolvers<void>();
    let failures = 0;
    const finish = vi.spyOn(index, "finish").mockImplementation(() => {
      failures += 1;
      // The flush of the rotation, the one of close() and its retry.
      if (failures === 3) {
        finish.mockRestore();
        // By then close() is writing the second segment.
        setImmediate(() => log.flush().then(flushed.resolve, flushed.reject));
      }
      throw new Error("SQLITE_BUSY");
    });
    log.write("rx", text("one\n"));
    log.write("rx", text("two\n"));
    await expect(log.close()).rejects.toThrow("SQLITE_BUSY");
    await flushed.promise;
    expect(index.list(LEASE, BOARD).map((s) => s.sizeBytes)).toEqual([52, 52]);
    expect(texts(lines(await read()))).toEqual(["rx:one", "rx:two"]);
  });

  it("recovers every unfinished index row at its last complete record on restart", async () => {
    const { index, open, read, dataDir } = setup({ segmentBytes: 52 });
    // Simulate a crash after the files were closed but before the index updates became durable.
    const finish = vi.spyOn(index, "finish").mockImplementation(() => {});
    const log = await open();
    log.write("rx", text("one\n"));
    log.write("rx", text("two\n"));
    await log.close();
    finish.mockRestore();
    const old = index.list(LEASE, BOARD);
    expect(old.map((s) => s.endedAt)).toEqual([null, null]);
    for (const s of old) appendFileSync(join(dataDir, s.path), Buffer.of(1, 0));
    const resumed = await open({ runId: "run-b" });
    await resumed.close();
    const segments = index.list(LEASE, BOARD);
    expect(segments.slice(0, 2).map((s) => [s.sizeBytes, s.endedAt])).toEqual([
      [52, expect.any(Date)],
      [52, expect.any(Date)],
    ]);
    expect(texts(lines(await read()))).toEqual(["rx:one", "rx:two", "[restart]"]);
  });

  it("continues short writes and rolls back a partially written batch on I/O error", async () => {
    const errors: unknown[] = [];
    const { open, read, dataDir } = setup({ onError: (err) => errors.push(err) });
    const log = await open();
    log.write("rx", text("first\n"));
    await log.flush();
    const file = await openFile(join(dataDir, "logs", LEASE, BOARD, "000001.log"), "r");
    const prototype: {
      write: (this: FileHandle, bytes: Uint8Array, offset: number, length: number) => Promise<{ bytesWritten: number }>;
    } = Object.getPrototypeOf(file);
    await file.close();
    const original = prototype.write;
    const shortWrite = function (this: FileHandle, data: Uint8Array, offset: number) {
      return original.call(this, data, offset, 3);
    };
    const writes = vi.spyOn(prototype, "write");
    try {
      writes.mockImplementationOnce(shortWrite);
      log.write("rx", text("second\n"));
      await log.flush();
      const before = log.cursor();
      writes.mockImplementationOnce(shortWrite).mockRejectedValueOnce(new Error("disk full"));
      log.write("rx", text("lost\n"));
      await log.flush();
      expect(texts(lines(await read({ since: before })))).toEqual(["[gap]"]);
      expect(texts(lines(await read({ since: log.cursor() })))).toEqual([]);
      expect(errors).toHaveLength(1);
      log.write("rx", text("third\n"));
      await log.close();
      expect(texts(lines(await read()))).toEqual(["rx:first", "rx:second", "[gap]", "rx:third"]);
    } finally {
      writes.mockRestore();
      await log.close();
    }
  });

  it("moves past a chunk of unknown records and a trailing unknown record", async () => {
    const { open, read, dataDir, index } = setup();
    const log = await open();
    await log.close();
    const path = join(dataDir, "logs", LEASE, BOARD, "000001.log");
    const unknown = encodeData("tx", 0, new Uint8Array(1024 * 1024 - 16));
    unknown[0] = 42;
    const known = encodeData("rx", 0, text("kept\n"));
    appendFileSync(path, Buffer.concat([unknown, known, unknown]));
    const end = SEGMENT_HEADER_BYTES + 2 * unknown.length + known.length;
    index.finish(LEASE, BOARD, 1, new Date(), end);
    const cursor = `c_1_${end}`;
    expect(await read({ format: "raw" })).toMatchObject({ cursor, data: Buffer.from("kept\n").toString("base64") });
    expect(await read()).toMatchObject({ cursor, entries: [expect.objectContaining({ text: "kept" })] });
    const damaged = readFileSync(path);
    damaged[4] = 99;
    writeFileSync(path, damaged);
    await expect(read()).rejects.toThrow("unsupported session log version");
  });

  it("continues in a new segment after a failed file open", async () => {
    const errors: unknown[] = [];
    const { open, read, dataDir } = setup({ onError: (error) => errors.push(error) });
    const blocked = join(dataDir, "logs", LEASE, BOARD, "000001.log");
    mkdirSync(blocked, { recursive: true });
    const log = await open();
    log.write("rx", text("lost"));
    await log.flush();
    expect(errors).toHaveLength(1);
    rmSync(blocked, { recursive: true });
    log.write("rx", text("back\n"));
    await log.close();
    expect(texts(lines(await read()))).toEqual(["[gap]", "rx:back"]);
  });

  it("records bytes with monotonic µs timestamps in order, and exports each line with the time of its first byte", async () => {
    const { clock, open, read } = setup();
    const log = await open();
    log.write("rx", text("ESP-ROM:esp32c6\r\n"));
    clock.advance(1.5);
    log.write("rx", text("boot: "));
    clock.advance(2);
    log.write("rx", text("SPI_FAST_FLASH_BOOT\r\nI (25) app: "));
    clock.advance(1000);
    log.write("tx", text("help\n"));
    log.write("rx", text("hello\n"));
    await log.close();

    const entries = lines(await read({ ended: true }));
    expect(entries).toEqual([
      { kind: "line", us: 0, at: "2026-11-27T10:00:00.000Z", dir: "rx", text: "ESP-ROM:esp32c6" },
      { kind: "line", us: 1500, at: "2026-11-27T10:00:00.001Z", dir: "rx", text: "boot: SPI_FAST_FLASH_BOOT" },
      { kind: "line", us: 3500, at: "2026-11-27T10:00:00.003Z", dir: "rx", text: "I (25) app: hello" },
      { kind: "line", us: 1_003_500, at: "2026-11-27T10:00:01.003Z", dir: "tx", text: "help" },
    ]);
    expect(raw(await read({ format: "raw" }))).toBe(
      "ESP-ROM:esp32c6\r\nboot: SPI_FAST_FLASH_BOOT\r\nI (25) app: hello\n",
    );
  });

  it("never moves the timestamp back, and keeps the order of writes in the same microsecond", async () => {
    const { open, read } = setup();
    const log = await open();
    for (let i = 0; i < 5; i++) log.write("rx", text(`${i}\n`));
    await log.flush();
    const entries = lines(await read());
    expect(entries.map((e) => e.us)).toEqual([0, 0, 0, 0, 0]);
    expect(texts(entries)).toEqual(["rx:0", "rx:1", "rx:2", "rx:3", "rx:4"]);
  });

  it("reads only what was written after a cursor", async () => {
    const { clock, open, read } = setup();
    const log = await open();
    log.write("rx", text("before\n"));
    const cursor = log.cursor();
    clock.advance(10);
    log.write("rx", text("after\n"));
    await log.flush();
    expect(raw(await read({ format: "raw", since: cursor }))).toBe("after\n");
    const after = await read({ since: cursor });
    expect(texts(lines(after))).toEqual(["rx:after"]);
    expect(
      (await read({ since: after.cursor })).format === "lines" && lines(await read({ since: after.cursor })),
    ).toEqual([]);
  });

  it("continues from the cursor of a read without losing or repeating anything", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("one\ntw"));
    await log.flush();
    const first = await read();
    expect(texts(lines(first))).toEqual(["rx:one"]);
    log.write("rx", text("o\nthree\n"));
    await log.flush();
    const second = await read({ since: first.cursor });
    expect(texts(lines(second))).toEqual(["rx:two", "rx:three"]);

    const rawFirst = await read({ format: "raw" });
    log.write("rx", text("four\n"));
    await log.flush();
    expect(raw(await read({ format: "raw", since: rawFirst.cursor }))).toBe("four\n");
  });

  it("holds back a line without its ending while the log is written, and returns it once the log has ended", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("done\nprompt> "));
    await log.flush();
    const live = await read();
    expect(texts(lines(live))).toEqual(["rx:done"]);
    expect(texts(lines(await read({ since: live.cursor })))).toEqual([]);
    expect(texts(lines(await read({ since: live.cursor, ended: true })))).toEqual(["rx:prompt> "]);
  });

  it("keeps a board line whole while the agent types, and an open line of one direction never holds back the other", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("waiting"));
    log.write("tx", text("y\n"));
    log.write("rx", text(" for input\n"));
    log.write("tx", text("partial"));
    log.write("rx", text("next\n"));
    await log.flush();
    const first = await read();
    expect(texts(lines(first))).toEqual(["rx:waiting for input", "tx:y", "rx:next"]);
    expect(first.cursor).toMatch(/^c_1_\d+-t1_\d+$/);

    log.write("rx", text("more\n"));
    log.write("tx", text(" done\n"));
    await log.flush();
    const second = await read({ since: first.cursor });
    expect(texts(lines(second))).toEqual(["tx:partial done", "rx:more"]);
    expect(raw(await read({ format: "raw", since: first.cursor }))).toBe("more\n");
    expect(texts(lines(await read({ since: second.cursor })))).toEqual([]);
  });

  it("resumes a held-back rx line in raw reads too, since none of its bytes was returned", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("prompt> "));
    log.write("tx", text("ls\n"));
    await log.flush();
    const first = await read();
    expect(texts(lines(first))).toEqual(["tx:ls"]);
    expect(raw(await read({ format: "raw", since: first.cursor }))).toBe("prompt> ");
  });

  it("returns a line left open more than MAX_HOLD_BYTES of log ago as it is, and starts its rest as a new line", async () => {
    const { open, read } = setup({ segmentBytes: 256 * 1024 });
    const log = await open();
    log.write("tx", text("never ended"));
    const chunk = text(`${"x".repeat(1023)}\n`);
    for (let i = 0; i < 1100; i++) log.write("rx", chunk);
    await log.flush();
    const first = await read({ limit: 2 * MAX_HOLD_BYTES });
    expect(
      lines(first)
        .filter((e) => e.kind === "line" && e.dir === "tx")
        .map((e) => (e.kind === "line" ? e.text : "")),
    ).toEqual(["never ended"]);
    expect(first.cursor).not.toContain("-t");
    log.write("tx", text(" after all\n"));
    await log.flush();
    expect(texts(lines(await read({ since: first.cursor })))).toEqual(["tx: after all"]);
  });

  it("ends open lines at a marker, and lists markers with their detail", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("abc"));
    log.mark("baud", "921600");
    log.write("rx", text("def\n"));
    log.mark("gap");
    await log.flush();
    expect(lines(await read()).map((e) => (e.kind === "marker" ? [e.marker, e.detail] : e.text))).toEqual([
      "abc",
      ["baud", "921600"],
      "def",
      ["gap", undefined],
    ]);
  });

  it("cuts a line longer than MAX_LINE_BYTES and continues it as the next line", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", new Uint8Array(MAX_LINE_BYTES + 10).fill(0x61));
    log.write("rx", text("\n"));
    await log.flush();
    expect(lines(await read()).map((e) => (e.kind === "line" ? e.text.length : -1))).toEqual([MAX_LINE_BYTES, 10]);
  });

  it("turns bytes that are not UTF-8 into U+FFFD, and keeps a character split across writes", async () => {
    const { open, read } = setup();
    const log = await open();
    const euro = text("€");
    log.write("rx", euro.subarray(0, 1));
    log.write("rx", Uint8Array.of(...euro.subarray(1), 0xff, 0x0a));
    await log.flush();
    expect(texts(lines(await read()))).toEqual(["rx:€�"]);
  });

  it("rotates segments by size and exports a line split across two segments as one line", async () => {
    const { dataDir, index, open, read } = setup({ segmentBytes: 100 });
    const log = await open();
    log.write("rx", text("first part of a line that "));
    log.write("rx", text("ends in the next segment\n"));
    log.write("rx", text("x".repeat(200)));
    log.write("rx", text("\n"));
    await log.close();
    const segments = index.list(LEASE, BOARD);
    expect(segments.map((s) => s.seq)).toEqual([1, 2, 3, 4]);
    expect(segments.every((s) => s.endedAt !== null)).toBe(true);
    for (const segment of segments) {
      const bytes = readFileSync(join(dataDir, segment.path));
      expect(segment.path).toBe(`logs/${LEASE}/${BOARD}/${String(segment.seq).padStart(6, "0")}.log`);
      expect(segment.sizeBytes).toBe(bytes.length);
      expect(decodeSegmentHeader(bytes).seq).toBe(segment.seq);
    }
    expect(texts(lines(await read({ ended: true })))).toEqual([
      "rx:first part of a line that ends in the next segment",
      `rx:${"x".repeat(200)}`,
    ]);
  });

  it("stops at the limit, says so, and the next read continues where it stopped", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("0123456789"));
    log.write("tx", text("ignored in raw"));
    log.write("rx", text("abcdef\n"));
    await log.flush();
    const first = await read({ format: "raw", limit: 4 });
    expect([raw(first), first.truncated]).toEqual(["0123", true]);
    const second = await read({ format: "raw", limit: 8, since: first.cursor });
    expect([raw(second), second.truncated]).toEqual(["456789ab", true]);
    const third = await read({ format: "raw", since: second.cursor });
    expect([raw(third), third.truncated]).toEqual(["cdef\n", false]);
  });

  it("pages inside a record and splits an oversized line within the byte budget", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("a\nb\nc\nlong\n"));
    await log.close();
    let since: string | undefined;
    for (const [value, truncated] of [
      ["a", true],
      ["b", true],
      ["c", true],
      ["lo", true],
      ["ng", true],
      ["", false],
    ] as const) {
      const page = await read({ limit: 2, since, ended: true });
      expect([texts(lines(page)), page.truncated]).toEqual([[`rx:${value}`], truncated]);
      since = page.cursor;
    }
  });

  it("pages interleaved fragments with changing byte budgets across markers and segments", async () => {
    const { open, read } = setup({ segmentBytes: 65 });
    const log = await open();
    for (let i = 0; i < 10; i++) {
      log.write("rx", text("abc"));
      log.write("tx", text("XY"));
      if (i === 4) log.mark("reset");
    }
    await log.close();
    let since: string | undefined;
    const bytes = { rx: "", tx: "" };
    let markers = 0;
    for (let page = 0; page < 100; page++) {
      const limit = [8, 1, 5, 2][page % 4] ?? 1;
      const result = await read({ since, limit, ended: true });
      let count = 0;
      for (const entry of lines(result)) {
        if (entry.kind === "marker") markers++;
        else {
          bytes[entry.dir] += entry.text;
          count += entry.text.length;
        }
      }
      expect(count).toBeLessThanOrEqual(limit);
      if (!result.truncated) break;
      expect(result.cursor).not.toBe(since);
      since = result.cursor;
    }
    expect(bytes).toEqual({ rx: "abc".repeat(10), tx: "XY".repeat(10) });
    expect(markers).toBe(1);
  });

  it("reads all records at a shared segment timestamp", async () => {
    const { open, read, clock } = setup({ segmentBytes: 50 });
    const log = await open();
    log.write("rx", text("first\n"));
    log.write("rx", text("next\n"));
    await log.close();
    expect(texts(lines(await read({ since: clock.now().toISOString() })))).toEqual(["rx:first", "rx:next"]);
  });

  it("resumes across a failed segment already rotated before flush", async () => {
    const { open, read, dataDir } = setup({ segmentBytes: 50 });
    mkdirSync(join(dataDir, "logs", LEASE, BOARD, "000001.log"), { recursive: true });
    const log = await open();
    log.write("rx", text("first\n"));
    const since = log.cursor();
    log.write("rx", text("next\n"));
    await log.close();
    expect(texts(lines(await read()))).toEqual(["[gap]", "rx:next"]);
    expect(texts(lines(await read({ since })))).toEqual(["[gap]", "rx:next"]);
    expect(raw(await read({ since, format: "raw" }))).toBe("next\n");
  });

  it("reads from a time: the first record at or after it, the start before the log, nothing after it", async () => {
    const { clock, open, read } = setup();
    const log = await open();
    log.write("rx", text("at 10:00:00\n"));
    clock.advance(5000);
    log.write("rx", text("at 10:00:05\n"));
    clock.advance(5000);
    log.write("rx", text("at 10:00:10\n"));
    await log.flush();
    expect(texts(lines(await read({ since: "2026-11-27T10:00:04Z" })))).toEqual(["rx:at 10:00:05", "rx:at 10:00:10"]);
    expect(texts(lines(await read({ since: "2026-11-27T10:00:05Z" })))).toEqual(["rx:at 10:00:05", "rx:at 10:00:10"]);
    expect(lines(await read({ since: "2026-11-27T09:00:00Z" }))).toHaveLength(3);
    const late = await read({ since: "2026-11-27T11:00:00Z" });
    expect(lines(late)).toEqual([]);
    log.write("rx", text("later\n"));
    await log.flush();
    expect(texts(lines(await read({ since: late.cursor })))).toEqual(["rx:later"]);
  });

  it("answers an empty read with the start cursor before anything was recorded", async () => {
    const { read } = setup();
    expect(await read()).toEqual({ format: "lines", boardId: BOARD, entries: [], cursor: "c_0", truncated: false });
    expect(await read({ format: "raw", since: "c_0" })).toEqual({
      format: "raw",
      boardId: BOARD,
      data: "",
      cursor: "c_0",
      truncated: false,
    });
  });

  it("refuses a cursor of a deleted segment, of no record, or not from this server as cursor_expired", async () => {
    const { dataDir, open, read } = setup();
    const log = await open();
    log.write("rx", text("a long enough line of text\n"));
    await log.flush();
    for (const since of ["c_9_32", "c_1_8", "c_1_40", "c_1_100000", "c_zz"]) {
      const error = await read({ since }).catch((e: unknown) => e);
      expect(error, since).toBeInstanceOf(BoardyardError);
      expect((error as BoardyardError).code).toBe("cursor_expired");
      expect((error as BoardyardError).message).toBe(
        `Log cursor ${since} is not in this board's log: its segment was deleted, or it is not from this server.`,
      );
    }
    for (const format of ["raw", "lines"] as const) {
      for (const since of ["c_1_32_999", `${log.cursor()}_1`]) {
        await expect(read({ format, since })).rejects.toMatchObject({ code: "cursor_expired" });
      }
    }
    rmSync(join(dataDir, "logs"), { recursive: true });
    await expect(read({ since: "c_1_59" })).rejects.toMatchObject({ code: "cursor_expired" });
  });

  it("marks a restart at the start of the first segment of a new server run, and continues the log's clock", async () => {
    const { clock, index, open, read } = setup();
    const before = await open({ runId: "run-a" });
    before.write("rx", text("before restart\n"));
    clock.advance(2000);
    before.write("rx", text("last line\n"));
    await before.flush(); // the server dies without closing the log
    expect(index.list(LEASE, BOARD)[0]?.endedAt).toBeNull();

    clock.advance(30_000);
    const after = await open({ runId: "run-b" });
    after.write("rx", text("after restart\n"));
    await after.flush();

    const segments = index.list(LEASE, BOARD);
    expect(segments.map((s) => [s.seq, s.runId])).toEqual([
      [1, "run-a"],
      [2, "run-b"],
    ]);
    expect(segments[0]?.endedAt?.toISOString()).toBe("2026-11-27T10:00:02.000Z");
    const entries = lines(await read());
    expect(texts(entries)).toEqual(["rx:before restart", "rx:last line", "[restart]", "rx:after restart"]);
    expect(entries[2]).toMatchObject({ kind: "marker", marker: "restart", detail: RESTART_DETAIL, us: 32_000_000 });
    expect(entries[2]?.at).toBe("2026-11-27T10:00:32.000Z");

    const again = await open({ runId: "run-b" });
    await again.close();
    expect(texts(lines(await read())).filter((t) => t === "[restart]")).toHaveLength(1);
  });

  it("starts a segment file with the header the index describes", async () => {
    const { dataDir, clock, index, open } = setup();
    clock.advance(1234);
    const log = await open();
    await log.close();
    const [segment] = index.list(LEASE, BOARD);
    const bytes = readFileSync(join(dataDir, segment?.path ?? ""));
    expect(bytes.length).toBe(SEGMENT_HEADER_BYTES);
    expect(decodeSegmentHeader(bytes)).toEqual({
      seq: 1,
      startedAtMs: Date.parse("2026-11-27T10:00:01.234Z"),
      startUs: 0,
    });
    expect(log.cursor()).toBe("c_1_32");
  });

  it("writes after the flush interval on its own", async () => {
    const { clock, open, read } = setup({ flushIntervalMs: 100 });
    const log = await open();
    log.write("rx", text("tick\n"));
    expect(lines(await read())).toEqual([]);
    clock.advance(100);
    await log.flush();
    expect(texts(lines(await read()))).toEqual(["rx:tick"]);
  });
});

describe("DiskGuard", () => {
  it("ignores an old measurement and schedules only the restarted loop", async () => {
    const clock = new FakeClock();
    const first = Promise.withResolvers<number>();
    const second = Promise.withResolvers<number>();
    const measure = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const guard = new DiskGuard({ path: ".", clock, freeBytes: measure });
    guard.start();
    guard.stop();
    guard.start();
    second.resolve(1024 ** 3);
    await second.promise;
    first.resolve(0);
    await first.promise;
    await Promise.resolve();
    expect(guard.low).toBe(false);
    expect(clock.pending).toBe(1);
    guard.stop();
    expect(clock.pending).toBe(0);
  });

  it("stops recording below the floor with a gap marker, and resumes with a second one when space returns", async () => {
    const { clock, open, read } = setup();
    let free = 1024 * 1024 * 1024;
    const guard = new DiskGuard({
      path: "/data",
      clock,
      floorBytes: 256 * 1024 * 1024,
      resumeMarginBytes: 64 * 1024 * 1024,
      intervalMs: 10_000,
      freeBytes: async () => free,
    });
    const log = await open();
    guard.add(log);
    guard.start();
    await Promise.resolve();
    log.write("rx", text("recorded\n"));

    free = 100 * 1024 * 1024;
    clock.advance(10_000);
    await guard.check();
    expect(guard.low).toBe(true);
    log.write("rx", text("lost\n"));
    log.write("rx", text("lost too\n"));

    free = 300 * 1024 * 1024;
    await guard.check();
    expect(guard.low).toBe(true);
    log.write("rx", text("still lost\n"));

    free = 400 * 1024 * 1024;
    await guard.check();
    expect(guard.low).toBe(false);
    log.write("rx", text("recorded again\n"));
    await log.flush();
    guard.stop();

    const entries = lines(await read());
    expect(entries.map((e) => (e.kind === "marker" ? `[${e.marker}] ${e.detail}` : e.text))).toEqual([
      "recorded",
      "[gap] free disk space below the floor: 100 MiB free, floor 256 MiB; recording stopped",
      "[gap] free disk space is back: 400 MiB free; recording resumed; 25 bytes were not recorded",
      "recorded again",
    ]);
  });

  it("stops a log added while space is low at once, and leaves logs alone when free space cannot be read", async () => {
    const { clock, open, read } = setup();
    let fail = false;
    const guard = new DiskGuard({
      path: "/data",
      clock,
      freeBytes: async () => {
        if (fail) throw new Error("EIO");
        return 0;
      },
    });
    await guard.check();
    const log = await open();
    guard.add(log);
    expect(log.paused).toBe(true);
    fail = true;
    await guard.check();
    expect(guard.low).toBe(true);
    expect(guard.freeBytes).toBe(0);
    await log.flush();
    expect(lines(await read()).map((e) => e.kind)).toEqual(["marker"]);
  });

  it("measures the data directory's free space by default", async () => {
    const guard = new DiskGuard({ path: tempDir(), clock: new FakeClock() });
    await guard.check();
    expect(guard.freeBytes).toBeGreaterThan(0);
  });
});

describe("the tail of a session log", () => {
  const count = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line ${i + from}`);

  it("returns the last lines of the board across segments, and a cursor that continues after them", async () => {
    const { index, open, read } = setup({ segmentBytes: 100 });
    const log = await open();
    for (const line of count(40)) log.write("rx", text(`${line}\r\n`));
    await log.flush();
    expect(index.list(LEASE, BOARD).length).toBeGreaterThan(5);
    for (const tail of [1, 2, 3, 7, 39, 40, 41, 1000]) {
      const last = await read({ tail });
      expect(texts(lines(last))).toEqual(
        count(40)
          .slice(-tail)
          .map((line) => `rx:${line}`),
      );
      expect(last).toMatchObject({ truncated: false, omitted: false });
      expect(raw(await read({ tail, format: "raw" }))).toBe(
        count(40)
          .slice(-tail)
          .map((line) => `${line}\r\n`)
          .join(""),
      );
    }
    const { cursor } = await read({ tail: 3 });
    log.write("rx", text("after\n"));
    await log.close();
    expect(texts(lines(await read({ since: cursor })))).toEqual(["rx:after"]);
  });

  it("counts only the board's lines, and keeps what was sent and the markers between and after them", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("one\ntwo\n"));
    log.write("tx", text("help\n"));
    log.mark("reset");
    log.write("rx", text("three\n"));
    log.write("tx", text("bye\n"));
    await log.close();
    expect(texts(lines(await read({ tail: 1 })))).toEqual(["rx:three", "tx:bye"]);
    expect(texts(lines(await read({ tail: 2 })))).toEqual(["rx:two", "tx:help", "[reset]", "rx:three", "tx:bye"]);
    expect(raw(await read({ tail: 2, format: "raw" }))).toBe("two\nthree\n");
  });

  it("returns the newest lines that fit in the limit, and says that older ones were left out", async () => {
    const { open, read } = setup({ segmentBytes: 200 });
    const log = await open();
    for (const line of count(30, 10)) log.write("rx", text(`${line}\n`));
    await log.close();
    const cut = await read({ tail: 20, limit: 20 });
    expect(texts(lines(cut))).toEqual(["rx:line 38", "rx:line 39"]);
    expect(cut).toMatchObject({ truncated: false, omitted: true });
    const bytes = await read({ tail: 20, limit: 10, format: "raw" });
    expect(raw(bytes)).toBe("8\nline 39\n");
    expect(bytes).toMatchObject({ truncated: false, omitted: true });
    // Everything asked for fits exactly.
    expect(await read({ tail: 2, limit: 16 })).toMatchObject({ omitted: false });
  });

  it("holds back a line without its ending in lines, and returns it in raw as the last line", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("one\ntwo\nesp32> "));
    await log.flush();
    const held = await read({ tail: 1 });
    expect(texts(lines(held))).toEqual(["rx:two"]);
    expect(raw(await read({ tail: 1, format: "raw" }))).toBe("esp32> ");
    log.write("rx", text("ok\n"));
    await log.flush();
    expect(texts(lines(await read({ since: held.cursor })))).toEqual(["rx:esp32> ok"]);
    await log.close();
  });

  it("returns the end of output that has no line endings, and nothing of an empty log", async () => {
    const { open, read } = setup();
    expect(await read({ tail: 5 })).toMatchObject({ entries: [], truncated: false });
    const log = await open();
    expect(lines(await read({ tail: 5 }))).toEqual([]);
    for (let i = 0; i < 100; i++) log.write("rx", text("0123456789"));
    await log.close();
    // One line in pieces of 64 bytes: the rest after the last whole piece is held back until the log has ended.
    const live = await read({ tail: 1000, limit: 64 });
    expect(lines(live).map((e) => e.kind === "line" && e.text.length)).toEqual([64]);
    expect(live).toMatchObject({ omitted: true });
    const ended = await read({ tail: 1000, limit: 64, ended: true });
    expect(texts(lines(ended))).toEqual(["rx:6789"]);
    expect(ended).toMatchObject({ omitted: true });
    expect(raw(await read({ tail: 1, limit: 12, format: "raw" }))).toBe("890123456789");
  });
});

describe("the tail of a session log with cut and open lines", () => {
  it("counts a line that was cut into pieces once, and says when the limit left out its start", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("before\n"));
    const long = "0123456789".repeat(15_000);
    for (let i = 0; i < long.length; i += 1000) log.write("rx", text(long.slice(i, i + 1000)));
    log.write("rx", text("\nafter\n"));
    await log.close();
    const joined = (result: LogRead) =>
      lines(result)
        .map((e) => (e.kind === "line" ? e.text : ""))
        .join("");
    const whole = await read({ tail: 2 });
    expect(lines(whole)).toHaveLength(4);
    expect(joined(whole)).toBe(`${long}after`);
    expect(whole).toMatchObject({ omitted: false });
    expect(joined(await read({ tail: 3 }))).toBe(`before${long}after`);
    const cut = await read({ tail: 2, limit: 8192 });
    expect(long.endsWith(joined(cut).slice(0, -"after".length))).toBe(true);
    expect(cut).toMatchObject({ omitted: true });
  });

  it("does not take the line after one of exactly the piece size for its rest", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("rx", text("0123456\nabcdefg\nABC\n"));
    await log.close();
    expect(texts(lines(await read({ tail: 2, limit: 8 })))).toEqual(["rx:ABC"]);
    expect(texts(lines(await read({ tail: 1, limit: 8 })))).toEqual(["rx:ABC"]);
    expect(await read({ tail: 1, limit: 8 })).toMatchObject({ omitted: false });
  });

  it("keeps a line to the board whole that started before the lines it returns", async () => {
    const { open, read } = setup();
    const log = await open();
    log.write("tx", text("old\nhe"));
    log.write("rx", text("a\n"));
    log.write("rx", text("b\n"));
    await log.flush();
    const { cursor, ...before } = await read({ tail: 1 });
    expect(texts(lines({ cursor, ...before } as LogRead))).toEqual(["rx:b"]);
    log.write("tx", text("lp\n"));
    log.write("rx", text("c\n"));
    await log.close();
    expect(texts(lines(await read({ since: cursor })))).toEqual(["tx:help", "rx:c"]);
    // In log order the line to the board comes first, before the lines asked for.
    expect(texts(lines(await read({ tail: 1 })))).toEqual(["rx:c"]);
    expect(texts(lines(await read({ tail: 3 })))).toEqual(["rx:a", "rx:b", "rx:c"]);
  });
});

describe("SqliteSegmentIndex", () => {
  it("keeps the segments of a lease's board in log_segment, by seq", async () => {
    const dataDir = tempDir();
    const opened = await openDatabase({ dataDir });
    try {
      opened.db
        .insert(lease)
        .values({ id: LEASE, ownerKind: "token", ownerName: "laptop-claude", mode: "normal", createdAt: new Date() })
        .run();
      const index: SegmentIndex = new SqliteSegmentIndex(opened.db);
      const { open, read } = setup({ dataDir, index, segmentBytes: 64 });
      const log = await open();
      log.write("rx", text("one line\n"));
      log.write("rx", text("another line\n"));
      await log.close();
      const segments = index.list(LEASE, BOARD);
      expect(segments.map((s) => [s.seq, s.runId, s.startUs])).toEqual([
        [1, "run-a", 0],
        [2, "run-a", 0],
      ]);
      expect(segments.every((s) => s.endedAt instanceof Date && s.sizeBytes > SEGMENT_HEADER_BYTES)).toBe(true);
      expect(texts(lines(await read()))).toEqual(["rx:one line", "rx:another line"]);
      expect(index.list(LEASE, "c6-ffffff")).toEqual([]);
    } finally {
      opened.close();
    }
  });
});

describe("the cap of a long lease's log", () => {
  it("deletes the oldest segments except the first once the log passes the cap, with a gap marker", async () => {
    // Segments of four 40-byte lines; the cap holds about four segments.
    const { index, open, read, dataDir } = setup({ segmentBytes: 256, maxBytes: () => 1000 });
    const log = await open();
    for (let i = 0; i < 40; i++) {
      log.write("rx", text(`line-${String(i).padStart(2, "0")}-${"x".repeat(30)}\n`));
      await log.flush();
    }
    await log.close();
    const segments = index.list(LEASE, BOARD);
    expect(segments[0]?.seq).toBe(1);
    expect(segments.length).toBeGreaterThan(2);
    expect(segments.length).toBeLessThan(8);
    expect(segments.reduce((sum, segment) => sum + segment.sizeBytes, 0)).toBeLessThanOrEqual(1000);
    const kept = new Set(segments.map((segment) => segment.seq));
    for (let seq = 1; seq <= (segments.at(-1)?.seq ?? 0); seq++) {
      expect(existsSync(join(dataDir, logDirectory(LEASE, BOARD), segmentFileName(seq)))).toBe(kept.has(seq));
    }
    const entries = texts(lines(await read({ limit: 1000 })));
    expect(entries[0]?.startsWith("rx:line-00")).toBe(true);
    expect(entries).toContain("[gap]");
    expect(entries.at(-1)?.startsWith("rx:line-39")).toBe(true);
    expect(lines(await read({ limit: 1000 })).find((entry) => entry.kind === "marker")).toMatchObject({
      detail: expect.stringMatching(/^log cap of 1000 bytes reached; segments? 2.* deleted, the first segment kept$/),
    });
  });

  it("names the segments an earlier server run deleted in the gap marker of the next run", async () => {
    const { open, read } = setup({ segmentBytes: 256, maxBytes: () => 1000 });
    const line = (i: number) => text(`line-${String(i).padStart(2, "0")}-${"x".repeat(30)}\n`);
    const first = await open();
    for (let i = 0; i < 40; i++) {
      first.write("rx", line(i));
      await first.flush();
    }
    await first.close();
    const second = await open({ runId: "run-b" });
    for (let i = 40; i < 80; i++) {
      second.write("rx", line(i));
      await second.flush();
    }
    await second.close();
    const markers = lines(await read({ limit: 1000 })).flatMap((entry) =>
      entry.kind === "marker" && entry.marker === "gap" ? [entry.detail ?? ""] : [],
    );
    // The last marker counts from segment 2, and without a size: the earlier run's segments are gone with theirs.
    expect(markers.at(-1)).toMatch(
      /^log cap of 1000 bytes reached; segments 2 to \d+ deleted, the first segment kept$/,
    );
  });

  it("keeps every segment without a cap", async () => {
    const { index, open } = setup({ segmentBytes: 64 });
    const log = await open();
    for (let i = 0; i < 20; i++) {
      log.write("rx", text(`line-${String(i).padStart(2, "0")}\n`));
      await log.flush();
    }
    await log.close();
    const seqs = index.list(LEASE, BOARD).map((segment) => segment.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  });
});
