// What `by` writes where (plan U17): stdout carries only the result (a lease ID or object, a board table, board
// bytes), and with --json exactly one JSON object; progress, queue positions, reconnect notices, warnings and errors
// go to stderr. Documented in docs/features/cli-technical.md.

import {
  type Board,
  type BoardyardError,
  LABEL_UNSAFE_CLASS,
  type LogEntry,
  type LogRead,
  type NoMatchingBoardDetails,
  NoMatchingBoardDetailsSchema,
  type SelectorMismatch,
  type Ticket,
  type WaitingReason,
} from "@boardyard/shared";
import { itemText } from "./args.ts";

/** The streams and environment of one `by` run; tests pass their own. */
export type Io = {
  stdout: (chunk: string | Uint8Array) => void;
  stderr: (text: string) => void;
  /** Resolves once everything written has left, or failed to, and a failure has aborted the signal; at once unless given. */
  flushed?: () => Promise<void>;
};

export class Output {
  readonly json: boolean;
  readonly #io: Io;
  /** True once the result went to stdout; with --json, an error after it is not printed as a second object. */
  #printed = false;

  constructor(io: Io, json: boolean) {
    this.#io = io;
    this.json = json;
  }

  /** The command's result: `value` as one JSON object with --json, else `human()` (nothing when it returns ""). */
  result(value: unknown, human: () => string | Uint8Array): void {
    if (this.json) {
      this.#io.stdout(`${JSON.stringify(value, null, 2)}\n`);
      this.#printed = true;
      return;
    }
    const text = human();
    if (text.length > 0) this.#io.stdout(text);
  }

  /**
   * One compact JSON line on stdout, with --json only: for a command that prints its result before it holds
   * (`attach`) or prints a stream of values (`monitor`).
   */
  line(value: unknown): void {
    if (!this.json) return;
    this.#io.stdout(`${JSON.stringify(value)}\n`);
    this.#printed = true;
  }

  /** Text that belongs to the result in human mode only, e.g. one round's capture while later rounds still run. */
  stream(chunk: string | Uint8Array): void {
    if (!this.json && chunk.length > 0) this.#io.stdout(chunk);
  }

  /**
   * Output of `by exec`'s command when its stdio is piped: its stdout goes to stdout, or to stderr with --json so
   * that stdout keeps one JSON object; its stderr goes to stderr.
   */
  child(from: "stdout" | "stderr", text: string): void {
    if (text.length === 0) return;
    if (from === "stdout" && !this.json) this.#io.stdout(text);
    else this.#io.stderr(text);
  }

  /** Waits until what was written has left or failed, so that `Context.signal` says whether its reader went away. */
  async flushed(): Promise<void> {
    await this.#io.flushed?.();
  }

  /** A line on stderr: progress, queue position, a warning. */
  note(text: string): void {
    this.#io.stderr(`${text}\n`);
  }

  /**
   * Reports an error: on stderr as `by: <message>`, its hint and, for `no_matching_board`, the boards that match but
   * cannot be leased now, what the boards that can be leased offer, and the closest boards; with --json also as the error body on stdout, unless a result went there already.
   */
  error(error: BoardyardError): void {
    this.#io.stderr(describeError(error));
    if (this.json && !this.#printed) {
      this.#io.stdout(`${JSON.stringify(error.toBody(), null, 2)}\n`);
      this.#printed = true;
    }
  }
}

/**
 * The stderr text of an error: its message, what `no_matching_board` says about the boards (or, as JSON, the
 * `details` of another error whose hint names them), and its hint.
 */
export function describeError(error: BoardyardError): string {
  const reason = error.reason === undefined ? "" : ` (${error.reason})`;
  const lines = [`by: ${error.message}${reason}`];
  const noMatch =
    error.code === "no_matching_board" ? NoMatchingBoardDetailsSchema.safeParse(error.details) : undefined;
  if (noMatch?.success) lines.push(...describeNoMatch(noMatch.data));
  // A hint that points at `details` is of no use without them.
  else if (error.details !== undefined && /\bdetails\b/.test(error.hint)) {
    lines.push(`details: ${JSON.stringify(error.details)}`);
  }
  if (error.hint !== "") lines.push(`hint: ${error.hint}`);
  return `${lines.join("\n")}\n`;
}

/**
 * The boards that match but cannot be leased now, with their state and why; the chips, families, tags
 * and interfaces of the boards that can be leased; and why each of the
 * closest boards does not match (plan R22, AE3).
 */
export function describeNoMatch(details: NoMatchingBoardDetails): string[] {
  const list = (values: readonly string[]) => (values.length === 0 ? "none" : values.join(", "));
  const { available, nearMisses, unavailable = [], unavailableMore = 0 } = details;
  const lines: string[] = [];
  if (unavailable.length > 0) {
    lines.push("boards that match but cannot be leased now:");
    for (const board of unavailable) {
      const seen = board.lastSeenAt === null ? "" : `, last seen ${board.lastSeenAt}`;
      const reason = board.unavailableReason === null ? "" : `: ${board.unavailableReason.message}`;
      lines.push(`  ${board.boardId} (${board.status}${seen})${reason}`);
    }
    if (unavailableMore > 0) lines.push(`  and ${unavailableMore} more; by boards lists every board`);
  }
  lines.push(
    `chips that can be leased: ${list(available.chips)}`,
    `families: ${list(available.families)}; tags: ${list(available.tags)}; interfaces: ${list(available.interfaces)}`,
  );
  if (nearMisses.length > 0) {
    lines.push("closest boards:");
    for (const miss of nearMisses) lines.push(`  ${miss.boardId}: ${miss.mismatches.map(describeMismatch).join("; ")}`);
  }
  return lines;
}

/** What a board that a ticket waits for is doing, by the code of its `unavailableReason`, in the order counts give. */
const BUSY: Partial<Record<WaitingReason["code"], string>> = {
  leased: "leased",
  held: "held by the owner",
  reserved: "reserved for a request of several boards",
  cleaning: "being cleaned after a lease",
  probing: "being checked by the farm",
  power_cycling: "being power cycled under a lease",
  long_lease_limit: "held back by the farm's limit on long leases",
};

/** The most boards describeWaiting names one by one. */
const WAITING_NAMED = 3;

/**
 * What a waiting ticket waits for: the boards that can serve it, each by name up to WAITING_NAMED, else how many are in
 * each state, and the items no board is left for; "" when the server does not say (an older one).
 */
export function describeWaiting(ticket: Pick<Ticket, "items" | "waitingFor" | "unservedItems">): string {
  const { items, waitingFor = [], unservedItems = [] } = ticket;
  const states = waitingFor.map(({ boardId, status, unavailableReason }) => ({
    boardId,
    state: unavailableReason === null ? "free" : (BUSY[unavailableReason.code] ?? status),
  }));
  const parts: string[] = [];
  if (states.length > WAITING_NAMED) {
    // In a fixed order, so the same counts read the same whichever board is in which state.
    const known = [...new Set([...Object.values(BUSY), "free", ...states.map((each) => each.state)])];
    const counts = known.flatMap((state) => {
      const count = states.filter((each) => each.state === state).length;
      return count === 0 ? [] : [`${count} ${state}`];
    });
    parts.push(`${states.length} boards match: ${counts.join(", ")}.`);
  } else if (states.length > 0) {
    parts.push(`${states.map((each) => `${each.boardId} is ${each.state}`).join("; ")}.`);
  }
  if (unservedItems.length > 0) {
    const missing = unservedItems.map((item) => itemText(items[item] ?? {})).join("; ");
    parts.push(`No board is left for ${missing}; the request ends soon unless one comes back.`);
  }
  return parts.join(" ");
}

function describeMismatch(mismatch: SelectorMismatch): string {
  switch (mismatch.field) {
    case "boardId":
      return `is ${mismatch.actual}, not ${mismatch.wanted}`;
    case "family":
      return mismatch.wanted === "physical"
        ? `is a simulated board (pass --family ${mismatch.actual})`
        : `family is ${mismatch.actual}, not ${mismatch.wanted}`;
    case "chip":
      return mismatch.actual === null ? "has no chip" : `chip is ${mismatch.actual}, not ${mismatch.wanted}`;
    case "tags":
      return `lacks the tags ${mismatch.missing.join(", ")}`;
    case "interface":
      return `has no ${mismatch.wanted} interface (has ${mismatch.actual.join(", ") || "none"})`;
    case "efuse_writable":
      return "has writable eFuses (pass --allow-efuse-writable)";
  }
}

/**
 * A log read as text for stdout: the board's lines (`rx`), one per line, for a `lines` read, or the board's bytes
 * for a `raw` one. Markers and the bytes sent to the board are left out; --json keeps them.
 */
export function logText(log: LogRead): string | Uint8Array {
  if (log.format === "raw") return Buffer.from(log.data, "base64");
  return log.entries
    .filter((entry): entry is Extract<LogEntry, { kind: "line" }> => entry.kind === "line" && entry.dir === "rx")
    .map((entry) => `${entry.text}\n`)
    .join("");
}

/** The chip with its silicon revision when the probe read one: `esp32c3 v0.4`; the family for a board without chip. */
export function chipOf(board: Pick<Board, "chip" | "family" | "hardware">): string {
  const chip = board.chip ?? board.family;
  const revision = board.hardware?.revision ?? null;
  return revision === null ? chip : `${chip} ${revision}`;
}

const UNSAFE = new RegExp(`[${LABEL_UNSAFE_CLASS}]`, "g");

/**
 * A label for a table, with what labels may no longer contain (a newline, an escape, …) shown as `?`: a label
 * stored before the server refused them cannot add a row or reach the terminal.
 */
export function printable(text: string): string {
  return text.replace(UNSAFE, "?");
}

/** Pads the columns of `rows` (the first is the header) to a table, two spaces apart. */
export function table(rows: readonly (readonly string[])[]): string {
  const widths: number[] = [];
  for (const row of rows) {
    for (const [i, cell] of row.entries()) widths[i] = Math.max(widths[i] ?? 0, cell.length);
  }
  return rows
    .map((row) =>
      row
        .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
        .join("  ")
        .trimEnd(),
    )
    .map((line) => `${line}\n`)
    .join("");
}
