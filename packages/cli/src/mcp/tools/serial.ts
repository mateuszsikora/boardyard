// The serial tools of `by mcp` (plan U33, KTD19): read_serial reads a board's session log from an explicit cursor
// or time, at most `maxBytes` of it, optionally waiting for a pattern; write_serial sends bytes to the board through
// one short tunnel connection. Documented in docs/features/mcp-user.md.

import {
  BoardParamSchema,
  BoardyardError,
  LeaseIdSchema,
  type LogEntry,
  LogFormatSchema,
  LogQuerySchema,
  LogReadSchema,
} from "@boardyard/shared";
import { z } from "zod";
import type { Client } from "../../client.ts";
import { leaseBoard } from "../../commands/attach.ts";
import { escapeIac } from "../../tunnel/rfc2217.ts";
import { leaseEnded } from "../../tunnel/ws-pipe.ts";
import { CHANGES, defineTool, READ_ONLY, type Tool } from "./tool.ts";

/** The most bytes one read_serial returns, as `GET /leases/:id/log` takes. */
export const MAX_READ_BYTES = 1_048_576;
/** What read_serial returns at most when the agent gives no maxBytes: a few screens, not a flood. */
export const DEFAULT_READ_BYTES = 8192;
/** How long read_serial waits for `untilPattern` without a `timeout`, and at most, in seconds. */
export const DEFAULT_PATTERN_TIMEOUT = 10;
export const MAX_PATTERN_TIMEOUT = 300;
/** The pause between two reads while read_serial waits for its pattern. */
const POLL_MS = 250;
/** The most bytes write_serial sends at once. */
export const MAX_WRITE_BYTES = 65_536;
/** How long write_serial waits for the tunnel to open and close. */
const WRITE_TIMEOUT_MS = 10_000;

export const ReadSerialResultSchema = z.object({
  log: LogReadSchema.describe("What was read; continue after it with `since` set to `log.cursor`."),
  matched: z
    .boolean()
    .nullable()
    .describe("Whether untilPattern appeared before the timeout or the byte limit; null without untilPattern."),
});
type ReadSerialResult = z.input<typeof ReadSerialResultSchema>;

export const WriteSerialResultSchema = z.object({
  boardId: z.string(),
  bytes: z.int().nonnegative().describe("Bytes sent to the board."),
  logCursor: z
    .string()
    .describe("The board's log position before the write: read_serial from it to see the board's answer."),
});

const READ_SERIAL = `Read the leased board's serial output from its session log, which the server records the whole time the lease lasts, also while nobody reads.

\`since\` is a cursor (\`logCursor\` from flash, reset, power, get_lease or write_serial, or \`log.cursor\` of the previous read), or a UTC time such as 2026-11-27T10:00:00Z; without it the read starts at the beginning of the log. At most \`maxBytes\` are returned (${DEFAULT_READ_BYTES} by default): \`log.truncated\` true means there is more, so read again from \`log.cursor\`. With \`untilPattern\` (which needs \`since\`, so that output from before it cannot match), the call keeps reading until a line (format lines) or the text (format raw) matches that regular expression, or \`timeout\` seconds pass (${DEFAULT_PATTERN_TIMEOUT} by default), and says so in \`matched\`. Format lines returns a line only once it ends, so wait for a prompt without a line ending, such as \`esp32> \`, with format raw.`;

/** The bytes a lines read counts for an entry: the line and its line ending. */
const entryBytes = (entry: LogEntry) => (entry.kind === "line" ? Buffer.byteLength(entry.text) + 1 : 0);

function compile(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch (error) {
    throw new BoardyardError("invalid_request", {
      message: `untilPattern is not a regular expression: ${(error as Error).message}.`,
      details: { field: "untilPattern" },
    });
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

export const serialTools: Tool[] = [
  defineTool({
    name: "read_serial",
    description: READ_SERIAL,
    input: z.strictObject({
      leaseId: LeaseIdSchema,
      board: BoardParamSchema,
      since: LogQuerySchema.shape.since,
      format: LogFormatSchema.default("lines").describe(
        "lines (the default): lines of text with timestamps and markers; raw: the board's bytes, base64.",
      ),
      maxBytes: z
        .int()
        .positive()
        .max(MAX_READ_BYTES)
        .default(DEFAULT_READ_BYTES)
        .describe(`Most bytes of output to return, 1 to ${MAX_READ_BYTES}; ${DEFAULT_READ_BYTES} by default.`),
      untilPattern: z
        .string()
        .min(1)
        .optional()
        .describe("A regular expression: keep reading until the board prints a match, e.g. 'Hello world|panic'."),
      timeout: z
        .number()
        .positive()
        .max(MAX_PATTERN_TIMEOUT)
        .optional()
        .describe(
          `Seconds to wait for untilPattern, up to ${MAX_PATTERN_TIMEOUT}; ${DEFAULT_PATTERN_TIMEOUT} by default. Needs untilPattern.`,
        ),
    }),
    output: ReadSerialResultSchema,
    annotations: READ_ONLY,
    run: async (args, { session, signal }): Promise<ReadSerialResult> => {
      if (args.untilPattern !== undefined && args.since === undefined) {
        throw new BoardyardError("invalid_request", {
          message:
            "untilPattern needs since: without it the read starts at the beginning of the log, where older output could match.",
          hint: "Pass the logCursor of the operation you wait after (flash, reset, write_serial, get_lease) as since.",
          details: { field: "since" },
        });
      }
      if (args.timeout !== undefined && args.untilPattern === undefined) {
        throw new BoardyardError("invalid_request", {
          message: "timeout needs untilPattern: without a pattern, read_serial returns what the log holds now.",
          details: { field: "timeout" },
        });
      }
      const pattern = args.untilPattern === undefined ? null : compile(args.untilPattern);
      const deadline = Date.now() + (args.timeout ?? DEFAULT_PATTERN_TIMEOUT) * 1000;
      const { client } = session.ctx;
      const entries: LogEntry[] = [];
      const chunks: Buffer[] = [];
      let since = args.since;
      let left = args.maxBytes;
      let matched = pattern === null ? null : false;
      for (;;) {
        const read = await client.call("readLog", LogReadSchema, {
          params: { id: args.leaseId },
          query: { board: args.board, format: args.format, since, limit: String(left) },
        });
        since = read.cursor;
        if (read.format === "lines") {
          entries.push(...read.entries);
          left -= read.entries.reduce((sum, entry) => sum + entryBytes(entry), 0);
          if (pattern !== null) {
            matched = read.entries.some(
              (entry) => entry.kind === "line" && entry.dir === "rx" && pattern.test(entry.text),
            );
          }
        } else {
          const bytes = Buffer.from(read.data, "base64");
          chunks.push(bytes);
          left -= bytes.length;
          if (pattern !== null) matched = pattern.test(Buffer.concat(chunks).toString("utf8"));
        }
        const done = pattern === null || matched === true || read.truncated || left <= 0 || Date.now() >= deadline;
        if (done) {
          const log =
            read.format === "lines"
              ? { ...read, entries }
              : { ...read, data: Buffer.concat(chunks).toString("base64") };
          return { log, matched };
        }
        await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
      }
    },
  }),
  defineTool({
    name: "write_serial",
    description: `Send bytes to the leased board's serial port, e.g. a command for its console, through a short tunnel connection that changes neither the baud rate nor the DTR and RTS lines. \`data\` is text (UTF-8, include the line ending the firmware expects, e.g. \\r\\n) or base64 with encoding base64; at most ${MAX_WRITE_BYTES} bytes. Read the answer with read_serial from the returned \`logCursor\`. Fails with tunnel_in_use while a tool is connected to this board's tunnel. While a flash, reset or power action of the lease runs, the server drops what is written, so write after it has answered.`,
    input: z.strictObject({
      leaseId: LeaseIdSchema,
      board: BoardParamSchema,
      data: z.string().min(1).describe("The bytes to send: text, or base64 with encoding base64."),
      encoding: z.enum(["utf8", "base64"]).default("utf8").describe("How `data` is written; utf8 by default."),
    }),
    output: WriteSerialResultSchema,
    annotations: CHANGES,
    run: async (args, { session, signal }) => {
      const bytes = args.encoding === "base64" ? Buffer.from(args.data, "base64") : Buffer.from(args.data, "utf8");
      if (bytes.length === 0 || bytes.length > MAX_WRITE_BYTES) {
        throw new BoardyardError("invalid_request", {
          message: `data holds ${bytes.length} bytes; write_serial sends 1 to ${MAX_WRITE_BYTES}.`,
          details: { field: "data" },
        });
      }
      const ctx = session.ctx;
      const { lease, boardId } = await leaseBoard(ctx, args.leaseId, args.board, "board");
      const logCursor = lease.items.find((item) => item.board.id === boardId)?.logCursor ?? "";
      await sendThroughTunnel(session.ctx.client, args.leaseId, args.board, bytes, signal);
      return { boardId, bytes: bytes.length, logCursor };
    },
  }),
];

/**
 * Opens the board's tunnel WebSocket, sends `bytes` as RFC2217 data (IAC doubled), and closes it again, waiting for
 * the server's close so the bytes reached it. A refusal becomes its error (`tunnel_in_use`, `lease_ended`, …).
 */
async function sendThroughTunnel(
  client: Client,
  leaseId: string,
  board: string | undefined,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<void> {
  const socket = client.webSocket("openTunnel", {
    params: { id: leaseId },
    ...(board === undefined ? {} : { query: { board } }),
  });
  await new Promise<void>((resolve, reject) => {
    let opened = false;
    const fail = (error: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.terminate();
      reject(error);
    };
    const timer = setTimeout(
      () =>
        fail(
          new BoardyardError("server_unreachable", {
            message: `The tunnel to lease ${leaseId} did not ${opened ? "close" : "open"} within ${WRITE_TIMEOUT_MS / 1000} s.`,
          }),
        ),
      WRITE_TIMEOUT_MS,
    );
    const onAbort = () => fail(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.on("error", (error) => {
      if (!opened)
        fail(new BoardyardError("server_unreachable", { message: `The tunnel could not open: ${error.message}.` }));
    });
    socket.on("unexpected-response", (request, response) => {
      const header = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
      const code = header(response.headers["x-boardyard-error"]);
      const reason = header(response.headers["x-boardyard-reason"]);
      const status = response.statusCode ?? 0;
      response.resume();
      request.destroy();
      if (code === "lease_ended") return fail(leaseEnded(leaseId, undefined, reason));
      fail(
        code === undefined
          ? new BoardyardError("internal_error", {
              message: `The server refused the tunnel with HTTP ${status} and no boardyard error.`,
              status,
            })
          : new BoardyardError(code, { status, ...(reason === undefined ? {} : { reason }) }),
      );
    });
    socket.on("open", () => {
      opened = true;
      socket.send(escapeIac(bytes), (error) => {
        if (error) fail(error);
        else socket.close(1000);
      });
    });
    socket.on("close", (code, reason) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (!opened) return;
      const why = reason.toString();
      if (code === 1008 && why === "lease_ended") return reject(leaseEnded(leaseId));
      if (code === 1008 && why === "tunnel_in_use") return reject(new BoardyardError("tunnel_in_use"));
      resolve();
    });
  });
}
