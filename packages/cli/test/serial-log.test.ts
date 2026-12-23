// Waiting for a pattern in a session log longer than the bytes returned (issue #205), against a scripted server and
// against the server's own log reader.

import { systemClock } from "@boardyard/server/src/clock.ts";
import { readLog } from "@boardyard/server/src/serial/log-reader.ts";
import { openSessionLog } from "@boardyard/server/src/serial/log-writer.ts";
import { MemorySegmentIndex } from "@boardyard/server/src/serial/segment-index.ts";
import { tempDir } from "@boardyard/server/test/db/helpers.ts";
import type { LogFormat, LogRead } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import type { Client } from "../src/client.ts";
import { readSerial } from "../src/serial-log.ts";

const NEVER = new AbortController().signal;

/** A client whose `readLog` answers `pages` in turn, then empty reads at the end of the log. */
function scripted(format: "lines" | "raw", pages: string[][]) {
  const sinces: (string | undefined)[] = [];
  const call = async (_id: string, _schema: unknown, request: { query: { since?: string } }): Promise<LogRead> => {
    sinces.push(request.query.since);
    const page = pages[sinces.length - 1] ?? [];
    const rest = {
      boardId: "c6-a1b2c3",
      cursor: `c_1_${32 + sinces.length}`,
      truncated: sinces.length < pages.length,
    };
    if (format === "raw") return { format, data: Buffer.from(page.join("")).toString("base64"), ...rest };
    const at = "2026-12-22T10:00:00.000Z";
    return { format, entries: page.map((text) => ({ kind: "line", us: 0, at, dir: "rx", text })), ...rest };
  };
  return { client: { call } as unknown as Client, sinces };
}

/** A wait that ends with its match, however slow the machine; the ones that must time out take SHORT. */
const options = { leaseId: "l_1", since: "c_1_32", timeout: 30 };
const SHORT = 0.3;
const textOf = (log: LogRead) =>
  log.format === "raw"
    ? Buffer.from(log.data, "base64").toString()
    : log.entries.map((entry) => (entry.kind === "line" ? entry.text : "")).join("|");

describe("readSerial with a pattern", () => {
  it("reads page after page without a pause while the log holds more, and keeps the newest bytes", async () => {
    const pages = [...Array.from({ length: 40 }, (_, i) => [`a${i}`, `b${i}`]), ["READY", "after"]];
    const { client, sinces } = scripted("lines", pages);
    const read = await readSerial(client, { ...options, format: "lines", maxBytes: 16, pattern: /READY/ }, NEVER);
    expect(sinces).toHaveLength(41);
    expect(sinces.slice(0, 3)).toEqual(["c_1_32", "c_1_33", "c_1_34"]);
    expect(read.matched).toBe(true);
    expect(textOf(read.log)).toBe("b39|READY|after");
    expect(read.log).toMatchObject({ omitted: true, cursor: "c_1_73" });
  });

  it("ends at the timeout without a match, with the newest output and the cursor of the last read", async () => {
    const { client, sinces } = scripted("lines", [["one"], ["two"]]);
    const read = await readSerial(
      client,
      { ...options, timeout: SHORT, format: "lines", maxBytes: 100, pattern: /READY/ },
      NEVER,
    );
    expect(read.matched).toBe(false);
    expect(textOf(read.log)).toBe("one|two");
    expect(read.log).toMatchObject({ omitted: false, cursor: `c_1_${32 + sinces.length}` });
  });

  it("finds raw text split between reads, also when fewer bytes are returned than the match is long", async () => {
    const { client } = scripted("raw", [["....RE"], ["ADY>"]]);
    const read = await readSerial(client, { ...options, format: "raw", maxBytes: 6, pattern: /READY>/ }, NEVER);
    expect(read.matched).toBe(true);
    expect(textOf(read.log)).toBe("READY>");
    expect(read.log.omitted).toBe(true);
  });

  it("matches ^ in raw only at the start of the read, not where older output was cut off", async () => {
    const filler = ["x".repeat(5000)];
    const cut = scripted("raw", [filler, filler, filler]);
    const read = await readSerial(cut.client, { ...options, format: "raw", maxBytes: 100, pattern: /^x/ }, NEVER);
    expect(read.matched).toBe(true);
    const later = scripted("raw", [["y"], filler, filler, filler]);
    const none = await readSerial(
      later.client,
      { ...options, timeout: SHORT, format: "raw", maxBytes: 100, pattern: /^x/ },
      NEVER,
    );
    expect(none.matched).toBe(false);
    const greedy = scripted("raw", [["y"], filler, filler, ["READY"]]);
    const found = await readSerial(
      greedy.client,
      { ...options, format: "raw", maxBytes: 100, pattern: /.*READY/ },
      NEVER,
    );
    expect(found.matched).toBe(true);
  });

  it("stops between reads when it is interrupted, also while the log holds more", async () => {
    const controller = new AbortController();
    const { client, sinces } = scripted(
      "lines",
      Array.from({ length: 1000 }, () => ["x"]),
    );
    const stopped = readSerial(
      client,
      { ...options, format: "lines", maxBytes: 16, pattern: /READY/ },
      controller.signal,
    );
    controller.abort(new Error("stopped"));
    await expect(stopped).rejects.toThrow("stopped");
    expect(sinces.length).toBeLessThan(1000);
  });
});

describe("readSerial of the last lines", () => {
  it("leaves out the oldest entries whose JSON does not fit, and keeps the last line whatever it takes", async () => {
    const tail = async (maxChars: number) => {
      const { client } = scripted("lines", [["one", "two", "three"]]);
      const read = { leaseId: "l_1", tail: 3, format: "lines", maxBytes: 100, pattern: null, timeout: 0 } as const;
      return (await readSerial(client, { ...read, maxChars }, NEVER)).log;
    };
    expect(textOf(await tail(1000))).toBe("one|two|three");
    expect((await tail(1000)).omitted).toBeUndefined();
    const two = await tail(200);
    expect(textOf(two)).toBe("two|three");
    expect(two).toMatchObject({ omitted: true, cursor: "c_1_33" });
    expect(textOf(await tail(10))).toBe("three");
  });
});

describe("readSerial ending its last read at the match", () => {
  /** A client that reads a real session log holding `writes`, and the lines it returns. */
  async function recorded(writes: ["rx" | "tx", string][]) {
    const log = {
      dataDir: tempDir("boardyard-search-"),
      index: new MemorySegmentIndex(),
      leaseId: "l_1",
      boardId: "b",
    };
    const writer = await openSessionLog({ ...log, clock: systemClock, runId: "run" });
    for (const [dir, text] of writes) writer.write(dir, new TextEncoder().encode(text));
    await writer.close();
    const limits: number[] = [];
    const call = (_id: string, _schema: unknown, { query }: { query: Record<string, string | undefined> }) => {
      limits.push(Number(query.limit));
      return readLog({ ...log, format: query.format as LogFormat, since: query.since, limit: Number(query.limit) });
    };
    const client = { call } as unknown as Client;
    const read = async (since: string | undefined, maxBytes: number, pattern: RegExp | null, maxChars?: number) =>
      readSerial(
        client,
        { leaseId: "l_1", since, format: "lines", maxBytes, pattern, timeout: 30, ...(maxChars && { maxChars }) },
        NEVER,
      );
    return { read, limits };
  }
  const entriesOf = (log: LogRead) =>
    log.format === "lines" ? log.entries.map((e) => (e.kind === "line" ? `${e.dir}:${e.text}` : e.marker)) : [];

  it("continues after the line ending of the match, whether it is \\n or \\r\\n", async () => {
    for (const end of ["\n", "\r\n"]) {
      for (const before of ["", `first${end}second${end}`]) {
        const { read, limits } = await recorded([["rx", `${before}READY${end}${`after${end}`.repeat(20)}`]]);
        const found = await read("c_0", 20, /READY/);
        expect(entriesOf(found.log).at(-1)).toBe("rx:READY");
        expect(limits.length).toBeLessThan(10);
        expect(entriesOf((await read(found.log.cursor, 13, null)).log)[0]).toBe("rx:after");
      }
    }
  });

  it("leaves an empty line that follows the match to the next read", async () => {
    const { read } = await recorded([["rx", `READY\n\n${"after\n".repeat(20)}`]]);
    const found = await read("c_0", 6, /READY/);
    expect(entriesOf(found.log)).toEqual(["rx:READY"]);
    expect(entriesOf((await read(found.log.cursor, 7, null)).log)).toEqual(["rx:", "rx:after"]);
  });

  it("continues after the match when only the JSON of the lines after it does not fit", async () => {
    const { read } = await recorded([["rx", `${"\n".repeat(50)}READY\n${"\n".repeat(50)}after\n`]]);
    const found = await read("c_0", 8192, /READY/, 1000);
    expect(entriesOf(found.log).at(-1)).toBe("rx:READY");
    expect(found.log.omitted).toBe(true);
    if (found.log.format === "lines") expect(JSON.stringify(found.log.entries).length).toBeLessThanOrEqual(1002);
    const rest = entriesOf((await read(found.log.cursor, 8192, null)).log);
    expect(rest).toEqual([...Array.from({ length: 50 }, () => "rx:"), "rx:after"]);
    // The matching line is returned even when it is over the limit on its own.
    expect(entriesOf((await read("c_0", 8192, /READY/, 10)).log)).toEqual(["rx:READY"]);
  });

  it("returns the match before a line to the board that began inside it, however little fits", async () => {
    const { read } = await recorded([
      ["rx", "I (100) app: REA"],
      ["tx", "status --verbose --json\r\n"],
      ["rx", `DY\n${"after\n".repeat(20)}`],
    ]);
    const found = await read("c_0", 40, /READY/);
    expect(found.matched).toBe(true);
    expect(entriesOf(found.log)).toEqual(["rx:I (100) app: READY"]);
    expect(found.log.omitted).toBe(true);
    expect(entriesOf((await read("c_0", 60, /READY/)).log)).toEqual([
      "rx:I (100) app: READY",
      "tx:status --verbose --json",
    ]);
  });

  it("returns the part of a longer line that has the match", async () => {
    const { read } = await recorded([["rx", `boot\npanic: ${"r".repeat(100)} end\nafter\n`]]);
    const start = await read("c_0", 40, /panic/);
    expect(entriesOf(start.log)).toEqual([`rx:panic: ${"r".repeat(32)}`]);
    expect(start.log.omitted).toBe(true);
    expect(entriesOf((await read("c_0", 40, /end/)).log)).toEqual([`rx:${"r".repeat(35)} end`]);
    const accents = await recorded([["rx", `${"\u00e9".repeat(50)}X${"\u00e9".repeat(50)}\n`]]);
    expect(entriesOf((await accents.read("c_0", 11, /X/)).log)).toEqual([`rx:X${"\u00e9".repeat(4)}`]);
  });
});
