// Runs the seven-board recording test on a farm (plan U35, R32): leases the boards in one lease, flashes the counter
// firmware to each with the port switched to 921600 baud, keeps the lease alive while the boards are recorded for
// the given time, then checks each board's log with test/perf/check-log-integrity.ts and releases the lease.
// The procedure and the results are in test/perf/seven-boards.md.
//
// Usage:
//   BOARDYARD_TOKEN=<token> node test/perf/run-seven-boards.ts [--server <url>] [--boards <id,id,...>]
//     [--minutes 30] [--firmware test/perf/counter/dist] [--out <report.json>] [--keep]
//
// Without --boards it takes every free board whose chip the counter firmware is built for, at most 8 (the most one
// lease may hold). --keep leaves the lease active at the end, for a look at the logs; release it with
// `DELETE /api/v1/leases/<id>`. It exits 0 when every board's log is clean, 1 when one is not, and 2 on an error.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CounterChecker, type IntegrityReport, LINE_BYTES, readRawLog } from "./check-log-integrity.ts";

const CHIPS = new Set(["esp32", "esp32s3", "esp32c3", "esp32c6"]);
// 921600 baud with 8N1: the rate the firmware sends at, on UART and (paced) on USB-Serial/JTAG.
const BYTES_PER_SECOND = 92_160;

interface Board {
  id: string;
  chip: string | null;
  status: string;
  interfaces: { type: string; present: boolean }[];
}

interface BoardResult {
  board: string;
  chip: string;
  interface: string;
  flashedAt: string;
  since: string;
  report: IntegrityReport;
  /** Seconds of counter output the log holds, from its line count. */
  recordedSeconds: number;
}

const { values } = parseArgs({
  options: {
    server: { type: "string" },
    boards: { type: "string" },
    minutes: { type: "string", default: "30" },
    firmware: { type: "string", default: join(import.meta.dirname, "counter", "dist") },
    out: { type: "string" },
    keep: { type: "boolean", default: false },
  },
});

const token = process.env.BOARDYARD_TOKEN;
const serverArg = values.server ?? process.env.BOARDYARD_SERVER ?? "http://boardyard.local";
const server = serverArg.includes("://") ? serverArg : `http://${serverArg}`;
const minutes = Number(values.minutes);

function log(message: string): void {
  console.error(`${new Date().toISOString()} ${message}`);
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(new URL(path, server), {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

async function flash(leaseId: string, board: Board): Promise<string> {
  const image = readFileSync(join(values.firmware, `boardyard-counter-${board.chip}.bin`));
  const form = new FormData();
  form.set("board", board.id);
  form.set("image", new Blob([image]), `boardyard-counter-${board.chip}.bin`);
  form.set("offset", "0x0");
  form.set("capture", "3");
  form.set("format", "raw");
  form.set("appBaud", "921600");
  form.set("baudSwitchPattern", "BOARDYARD-COUNTER");
  const res = await fetch(new URL(`/api/v1/leases/${leaseId}/flash`, server), {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`flash ${board.id}: ${res.status} ${text}`);
  return (JSON.parse(text) as { logCursor: string }).logCursor;
}

async function main(): Promise<number> {
  if (!token) {
    console.error("BOARDYARD_TOKEN is not set");
    return 2;
  }
  if (!(minutes > 0)) {
    console.error("--minutes must be a positive number");
    return 2;
  }
  const { boards: all } = await api<{ boards: Board[] }>("GET", "/api/v1/boards");
  const wanted = values.boards?.split(",").map((id) => id.trim());
  const boards = wanted
    ? wanted.map((id) => {
        const found = all.find((b) => b.id === id);
        if (!found) throw new Error(`no board ${id}`);
        return found;
      })
    : all.filter((b) => b.status === "free" && b.chip !== null && CHIPS.has(b.chip)).slice(0, 8);
  for (const b of boards) {
    if (b.chip === null || !CHIPS.has(b.chip)) throw new Error(`board ${b.id} has no counter firmware (${b.chip})`);
  }
  if (boards.length === 0) throw new Error("no free ESP32 board");
  log(`boards: ${boards.map((b) => `${b.id} (${b.chip})`).join(", ")}`);

  const granted = await api<{ kind: string; lease?: { id: string }; ticket?: { id: string } }>(
    "POST",
    "/api/v1/leases",
    { items: boards.map((b) => ({ boardId: b.id })), idleTimeout: 1800, label: "u35-seven-boards" },
  );
  if (granted.kind !== "lease" || !granted.lease) {
    // A board was not free, so the server queued a ticket: cancel it, or it becomes a lease no one releases.
    if (granted.ticket) await api("DELETE", `/api/v1/tickets/${granted.ticket.id}`).catch(() => undefined);
    throw new Error(`not granted at once, ticket cancelled: ${JSON.stringify(granted)}`);
  }
  const leaseId = granted.lease.id;
  log(`lease ${leaseId}`);

  const results: BoardResult[] = [];
  try {
    const flashed: { board: Board; since: string; at: string }[] = [];
    for (const board of boards) {
      const since = await flash(leaseId, board);
      flashed.push({ board, since, at: new Date().toISOString() });
      log(`flashed ${board.id}, log from ${since}`);
    }
    const end = Date.now() + minutes * 60_000;
    log(`recording all ${boards.length} boards for ${minutes} min, until ${new Date(end).toISOString()}`);
    while (Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, end - Date.now())));
      // Any call naming the lease is activity, and shows the lease is still active.
      const lease = await api<{ state: string }>("GET", `/api/v1/leases/${leaseId}`);
      if (lease.state !== "active") throw new Error(`lease ${leaseId} is ${lease.state}`);
      log(`lease active, ${Math.ceil((end - Date.now()) / 60_000)} min left`);
    }
    for (const { board, since, at } of flashed) {
      const checker = new CounterChecker();
      await readRawLog({ server, token, lease: leaseId, board: board.id, since }, (bytes) => checker.push(bytes));
      const report = checker.finish();
      const result: BoardResult = {
        board: board.id,
        chip: board.chip ?? "",
        interface: board.interfaces.find((i) => i.present)?.type ?? "",
        flashedAt: at,
        since,
        report,
        recordedSeconds: Math.round((report.lines * LINE_BYTES) / BYTES_PER_SECOND),
      };
      results.push(result);
      log(
        `${board.id}: ${report.ok ? "ok" : "FAILED"}, ${report.lines} lines (${result.recordedSeconds} s), ` +
          `${report.missingLines} missing, ${report.counts.corrupt} corrupt, ${report.counts.restarts} restarts`,
      );
    }
  } finally {
    if (values.keep) log(`lease ${leaseId} kept`);
    else await api("DELETE", `/api/v1/leases/${leaseId}`).catch((error: unknown) => log(`release failed: ${error}`));
  }
  const summary = { server, leaseId, minutes, boards: results, ok: results.every((r) => r.report.ok) };
  if (values.out) writeFileSync(values.out, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
  return summary.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  },
);
