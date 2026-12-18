// `by log` (issue #149): read a leased board's session log from a cursor or time, at most --max-bytes of it,
// optionally waiting until the board prints a match of --until, as read_serial of `by mcp` does. Documented in
// docs/features/cli-user.md.

import { EXIT_CODES, LogFormatSchema, LogQuerySchema } from "@boardyard/shared";
import { durationFlag, integerFlag, parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { logText } from "../output.ts";
import {
  compilePattern,
  DEFAULT_PATTERN_TIMEOUT,
  DEFAULT_READ_BYTES,
  MAX_PATTERN_TIMEOUT,
  MAX_READ_BYTES,
  readSerial,
} from "../serial-log.ts";

const HELP = `Usage: by log LEASE [--board BOARD_ID] [--since CURSOR] [--until PATTERN] [--timeout DURATION]
              [--max-bytes N] [--format lines|raw] [--json]

Print the leased board's serial output from its session log, which the server records the whole time the
lease lasts, also while a tool holds the tunnel. Without --since the log is read from its beginning. With
--until, by log keeps reading until the board prints a match and exits 0, or exits 1 when --timeout passes
or --max-bytes is reached first. The cursor to continue from is printed on stderr; --json prints
{"log": {..., "cursor", "truncated"}, "matched"}, the same as read_serial of by mcp.

  --board BOARD_ID      The board of a lease that holds several.
  --since CURSOR        Start after this cursor (the logCursor of flash, reset or power --json, or the cursor
                        of the previous by log), or at a UTC time such as 2026-11-27T10:00:00Z.
  --until PATTERN       A regular expression: read until a line (or, with --format raw, the text) the board
                        prints matches it, e.g. 'READY|panic'. Needs --since, so older output cannot match.
  --timeout DURATION    How long to wait for --until, up to ${MAX_PATTERN_TIMEOUT}s (default ${DEFAULT_PATTERN_TIMEOUT}s).
  --max-bytes N         Most bytes of output to read, 1 to ${MAX_READ_BYTES} (default ${DEFAULT_READ_BYTES}).
  --format lines|raw    Lines the board printed (default; --json adds timestamps, markers and the bytes sent
                        to the board), or its raw bytes. Wait for a prompt without a line ending with raw.
`;

export const logCommand: Command = {
  name: "log",
  summary: "Print a lease's serial log from a cursor, optionally until a pattern appears.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, {
      board: { type: "string" },
      since: { type: "string" },
      until: { type: "string" },
      timeout: { type: "string" },
      "max-bytes": { type: "string" },
      format: { type: "string" },
    });
    const [leaseId, ...rest] = parsed.positionals;
    if (leaseId === undefined) throw usage("by log needs a lease ID.");
    if (rest.length > 0) throw usage(`by log takes one lease ID, not also ${rest[0]}.`);
    const { values } = parsed;
    if (values.since !== undefined && !LogQuerySchema.shape.since.safeParse(values.since).success) {
      throw usage(`--since takes a log cursor (c_…) or a UTC time such as 2026-11-27T10:00:00Z, not ${values.since}.`);
    }
    const format = LogFormatSchema.safeParse(values.format ?? "lines");
    if (!format.success) throw usage(`--format takes lines or raw, not ${values.format}.`);
    if (values.until !== undefined && values.since === undefined) {
      throw usage(
        "--until needs --since: without it the read starts at the beginning of the log, where older output could match.",
      );
    }
    if (values.timeout !== undefined && values.until === undefined) {
      throw usage("--timeout needs --until: without a pattern, by log prints what the log holds now.");
    }
    const timeout = values.timeout === undefined ? DEFAULT_PATTERN_TIMEOUT : durationFlag("--timeout", values.timeout);
    if (timeout <= 0 || timeout > MAX_PATTERN_TIMEOUT) {
      throw usage(`--timeout takes more than 0s and at most ${MAX_PATTERN_TIMEOUT}s, not ${values.timeout}.`);
    }
    const maxBytes =
      values["max-bytes"] === undefined ? DEFAULT_READ_BYTES : integerFlag("--max-bytes", values["max-bytes"]);
    if (maxBytes < 1 || maxBytes > MAX_READ_BYTES) {
      throw usage(`--max-bytes takes 1 to ${MAX_READ_BYTES}, not ${maxBytes}.`);
    }
    const until = values.until;
    const pattern = until === undefined ? null : compilePattern(until, "--until", usage);
    return {
      globals: values,
      run: async (ctx) => {
        const read = await readSerial(
          ctx.client,
          { leaseId, board: values.board, since: values.since, format: format.data, maxBytes, pattern, timeout },
          ctx.signal,
        );
        const { log, matched, stoppedBy } = read;
        ctx.out.result({ log, matched }, () => logText(log));
        const { cursor } = log;
        if (stoppedBy !== null) {
          ctx.out.note(
            stoppedBy === "bytes"
              ? `by: --until ${JSON.stringify(until)} did not match within --max-bytes ${maxBytes}; continue with --since ${cursor}`
              : `by: --until ${JSON.stringify(until)} did not match within ${timeout}s; continue with --since ${cursor}`,
          );
          return EXIT_CODES.error;
        }
        ctx.out.note(
          log.truncated ? `More output follows; continue with --since ${cursor}` : `Continue with --since ${cursor}`,
        );
        return EXIT_CODES.ok;
      },
    };
  },
};
