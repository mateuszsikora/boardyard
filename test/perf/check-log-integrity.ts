// Checks a board's recorded serial log for gaps and corruption in the counter firmware's output (plan U35, R32;
// test/perf/seven-boards.md, test/perf/counter/main/main.c).
//
// The counter firmware sends 24-byte lines, `CNT <seq: 10 digits> <check: 8 hex digits>\n`, with seq counting up
// from 0 and check = (seq * 2654435761) mod 2^32. Everything before the first valid line (the ROM and bootloader
// output, the banner, bytes at the wrong baud rate around the switch) is skipped. From the first valid line on, every
// line must be valid and its seq the previous one plus 1: a missing range is a gap, a line that is not the format or
// whose check does not match is corrupt, and a seq that goes back (the board restarted) is a restart.
//
// Usage:
//   node test/perf/check-log-integrity.ts --lease <id> --board <id> [--since <cursor>] [--server <url>]
//   node test/perf/check-log-integrity.ts --file <raw bytes>
//
// With --lease, it reads the board's log through `GET /api/v1/leases/<id>/log?format=raw` from `--since` (the
// `logCursor` of the flash; the start of the log without it), with the token in BOARDYARD_TOKEN and the server in
// --server or BOARDYARD_SERVER (http://boardyard.local by default). It prints a JSON report and exits 0 when the log
// is clean, 1 when it is not, and 2 on a usage or request error.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

export const LINE_BYTES = 24;
const PREFIX = "CNT ";
const NEWLINE = 0x0a;

/** The check value of a counter line: seq * 2654435761 mod 2^32, as 8 lowercase hex digits. */
export function counterCheck(seq: number): string {
  return (Math.imul(seq, 2654435761) >>> 0).toString(16).padStart(8, "0");
}

/** The counter line for `seq`, exactly as the firmware prints it. */
export function counterLine(seq: number): string {
  return `${PREFIX}${String(seq).padStart(10, "0")} ${counterCheck(seq)}\n`;
}

const LINE = /^CNT (\d{10}) ([0-9a-f]{8})$/;

/** The seq of a valid counter line (without its newline), or null. */
function parseLine(text: string): number | null {
  const match = LINE.exec(text);
  if (!match) return null;
  const seq = Number(match[1]);
  return match[2] === counterCheck(seq) ? seq : null;
}

export interface Gap {
  /** Byte offset in the checked stream of the line after the gap. */
  offset: number;
  /** The last seq before the gap and the first after it. */
  after: number;
  next: number;
  missing: number;
}

export interface Corruption {
  offset: number;
  /** The bytes, as text with control characters escaped, at most 80 of them. */
  text: string;
}

export interface IntegrityReport {
  /** Bytes checked, and those skipped before the first valid line. */
  bytes: number;
  skippedBytes: number;
  lines: number;
  firstSeq: number | null;
  lastSeq: number | null;
  gaps: Gap[];
  missingLines: number;
  corrupt: Corruption[];
  restarts: Gap[];
  /** How many gaps, corrupt lines and restarts there were; the lists above hold only the first 20 of each. */
  counts: { gaps: number; corrupt: number; restarts: number };
  /** Bytes after the last newline: the line the board was writing when the read ended; not counted as corrupt. */
  trailingBytes: number;
  ok: boolean;
}

const MAX_LISTED = 20;

function excerpt(text: string): string {
  return JSON.stringify(text.slice(0, 80)).slice(1, -1);
}

/**
 * Checks counter output incrementally: `push` each chunk of the board's bytes in order, then `finish`.
 * Only the counts and the first 20 gaps, restarts and corrupt lines are kept, so a 30-minute log needs no memory
 * beyond one line.
 */
export class CounterChecker {
  #offset = 0;
  #skipped = 0;
  #lineStart = 0;
  #pending = "";
  #started = false;
  #lines = 0;
  #firstSeq: number | null = null;
  #lastSeq: number | null = null;
  #gaps: Gap[] = [];
  #gapCount = 0;
  #missing = 0;
  #corrupt: Corruption[] = [];
  #corruptCount = 0;
  #restarts: Gap[] = [];
  #restartCount = 0;

  push(chunk: Uint8Array): void {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    for (;;) {
      const newline = bytes.indexOf(NEWLINE, start);
      const end = newline === -1 ? bytes.length : newline;
      // A line longer than any counter line is corrupt whatever follows, so only its start is kept.
      if (this.#pending.length < 4 * LINE_BYTES) {
        this.#pending += bytes.toString("latin1", start, Math.min(end, start + 4 * LINE_BYTES));
      }
      this.#offset += end - start;
      if (newline === -1) return;
      this.#line(this.#pending);
      this.#pending = "";
      this.#offset++;
      this.#lineStart = this.#offset;
      start = newline + 1;
    }
  }

  #line(text: string): void {
    const seq = parseLine(text);
    if (!this.#started) {
      if (seq === null) {
        this.#skipped = this.#offset + 1;
        return;
      }
      this.#started = true;
      this.#firstSeq = seq;
      this.#lastSeq = seq;
      this.#lines = 1;
      return;
    }
    if (seq === null) {
      this.#corruptCount++;
      if (this.#corrupt.length < MAX_LISTED) this.#corrupt.push({ offset: this.#lineStart, text: excerpt(text) });
      return;
    }
    const last = this.#lastSeq ?? seq - 1;
    if (seq !== last + 1) {
      const entry = { offset: this.#lineStart, after: last, next: seq, missing: Math.max(0, seq - last - 1) };
      if (seq > last) {
        this.#gapCount++;
        this.#missing += entry.missing;
        if (this.#gaps.length < MAX_LISTED) this.#gaps.push(entry);
      } else {
        this.#restartCount++;
        if (this.#restarts.length < MAX_LISTED) this.#restarts.push(entry);
      }
    }
    this.#lastSeq = seq;
    this.#lines++;
  }

  finish(): IntegrityReport {
    const ok = this.#started && this.#gapCount === 0 && this.#corruptCount === 0 && this.#restartCount === 0;
    return {
      bytes: this.#offset,
      skippedBytes: this.#skipped,
      lines: this.#lines,
      firstSeq: this.#firstSeq,
      lastSeq: this.#lastSeq,
      gaps: this.#gaps,
      missingLines: this.#missing,
      corrupt: this.#corrupt,
      restarts: this.#restarts,
      trailingBytes: this.#pending.length,
      counts: { gaps: this.#gapCount, corrupt: this.#corruptCount, restarts: this.#restartCount },
      ok,
    };
  }
}

export function checkCounterBytes(bytes: Uint8Array): IntegrityReport {
  const checker = new CounterChecker();
  checker.push(bytes);
  return checker.finish();
}

interface RawRead {
  format: "raw";
  data: string;
  cursor: string;
  truncated: boolean;
}

/**
 * Reads a board's log as raw bytes from `since` to its current end, one request of up to 1 MiB at a time, and
 * feeds each chunk to `onChunk`. Returns the cursor after the last byte.
 */
export async function readRawLog(
  options: { server: string; token: string; lease: string; board: string; since?: string },
  onChunk: (bytes: Uint8Array) => void,
): Promise<string> {
  let cursor = options.since;
  for (;;) {
    const url = new URL(`/api/v1/leases/${encodeURIComponent(options.lease)}/log`, options.server);
    url.searchParams.set("format", "raw");
    url.searchParams.set("board", options.board);
    url.searchParams.set("limit", String(1024 * 1024));
    if (cursor) url.searchParams.set("since", cursor);
    const res = await fetch(url, { headers: { authorization: `Bearer ${options.token}` } });
    if (!res.ok) throw new Error(`GET ${url.pathname}${url.search}: ${res.status} ${await res.text()}`);
    const read = (await res.json()) as RawRead;
    const bytes = Buffer.from(read.data, "base64");
    onChunk(bytes);
    if (!read.truncated || read.cursor === cursor) return read.cursor;
    cursor = read.cursor;
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      file: { type: "string" },
      lease: { type: "string" },
      board: { type: "string" },
      since: { type: "string" },
      server: { type: "string" },
    },
  });
  const checker = new CounterChecker();
  if (values.file) {
    checker.push(readFileSync(values.file));
  } else if (values.lease && values.board) {
    const token = process.env.BOARDYARD_TOKEN;
    if (!token) {
      console.error("BOARDYARD_TOKEN is not set");
      return 2;
    }
    const server = values.server ?? process.env.BOARDYARD_SERVER ?? "http://boardyard.local";
    await readRawLog(
      {
        server: server.includes("://") ? server : `http://${server}`,
        token,
        lease: values.lease,
        board: values.board,
        ...(values.since ? { since: values.since } : {}),
      },
      (bytes) => checker.push(bytes),
    );
  } else {
    console.error("usage: check-log-integrity.ts --lease <id> --board <id> [--since <cursor>] | --file <path>");
    return 2;
  }
  const report = checker.finish();
  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
}
