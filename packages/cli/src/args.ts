// Command-line parsing shared by the `by` commands (plan U17): node:util's parseArgs with the global flags, durations
// such as `10s` or `5m`, the selector flags of `acquire` and `run`, and the capture flags of `flash`, `reset` and
// `run`, the `--item` selectors of a multi-board `acquire`, each checked with the schema of @boardyard/shared that
// the server checks them with, and the `--until` of a long lease. Documented in docs/features/cli-technical.md.

import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import {
  BoardyardError,
  CAPTURE_RULES,
  captureShape,
  espChipName,
  IDLE_TIMEOUT,
  LeaseRequestSchema,
  MAX_LEASE_ITEMS,
  refineCaptureOptions,
  type Selector,
  SelectorSchema,
} from "@boardyard/shared";
import { z } from "zod";

/** The capture fields of a JSON request, with the rules the server applies to them. */
const CaptureRequestSchema = z.strictObject(captureShape("json")).superRefine(refineCaptureOptions, CAPTURE_RULES);

/** Flags every command takes. */
export const GLOBAL_OPTIONS = {
  json: { type: "boolean" },
  token: { type: "string" },
  server: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const satisfies ParseArgsOptionsConfig;

export const GLOBAL_HELP = `Global options:
  --json            Print the result as one JSON object on stdout (errors as {"error": {...}}).
  --server ADDRESS  Server host, host:port or URL (else BOARDYARD_SERVER, config.toml, boardyard.local).
  --token TOKEN     API token (else BOARDYARD_TOKEN, then config.toml).
  -h, --help        Show this help.
`;

/** A usage error: exit 2. */
export function usage(message: string): BoardyardError {
  return new BoardyardError("invalid_request", { message, hint: "Run the command with --help to see its options." });
}

export type Parsed<O extends ParseArgsOptionsConfig> = ReturnType<
  typeof parseArgs<{ options: O & typeof GLOBAL_OPTIONS; allowPositionals: true; strict: true }>
>;

/**
 * Parses a command's arguments with its `options` and the global ones. `--wait` takes the next argument only when
 * it is a duration, so `--wait` alone (the default wait) can stand before another flag or the image.
 */
export function parseCommand<O extends ParseArgsOptionsConfig>(args: readonly string[], options: O): Parsed<O> {
  const prepared = [...args];
  if ("wait" in options) {
    for (let i = 0; i < prepared.length; i++) {
      if (prepared[i] === "--") break;
      if (prepared[i] !== "--wait") continue;
      const next = prepared[i + 1];
      if (next === undefined || parseDuration(next) === null) prepared[i] = "--wait=";
    }
  }
  try {
    return parseArgs({
      args: prepared,
      options: { ...options, ...GLOBAL_OPTIONS },
      allowPositionals: true,
      strict: true,
    }) as Parsed<O>;
  } catch (error) {
    throw usage((error as Error).message);
  }
}

const UNITS = { ms: 0.001, s: 1, m: 60, h: 3600 } as const;

/** Seconds of a duration: `10` and `10s` are ten seconds, `500ms`, `1.5m` and `2h` work too; null for anything else. */
export function parseDuration(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
  if (match === null) return null;
  return Number(match[1]) * UNITS[(match[2] ?? "s") as keyof typeof UNITS];
}

/** The end of a long lease as given: an absolute time, UTC with Z, or a duration from now in seconds. */
export type UntilWish = { at: string } | { in: number };

/** The longest duration `--until` takes, about 317 years: beyond it a time is past what a Date can hold. */
const MAX_UNTIL_SECONDS = 1e10;

/** A time with its zone, seconds optional, the offset with or without its colon: date and time, seconds, zone. */
const ZONED_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Reads the end of a long lease: an ISO 8601 time with its zone (`2026-12-21T08:00:00Z`, `2026-12-21T09:00+01:00`,
 * `2026-12-21T09:00:00+0100`), or a duration from now as parseDuration reads it, or in days (`4h`, `2d`), up to
 * MAX_UNTIL_SECONDS; null for anything else, a time without a zone included, which would depend on the time zone of
 * this machine, and a number without a unit, which is more likely a clock time such as 0800 than seconds.
 */
export function parseUntil(text: string): UntilWish | null {
  const trimmed = text.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const days = /^(\d+(?:\.\d+)?)d$/.exec(trimmed);
  const seconds = days === null ? parseDuration(trimmed) : Number(days[1]) * 86_400;
  if (seconds !== null) return seconds <= MAX_UNTIL_SECONDS ? { in: seconds } : null;
  const zoned = ZONED_TIME.exec(trimmed);
  if (zoned === null) return null;
  const [, minutes, secs = ":00", zone = "Z"] = zoned;
  const offset = zone === "Z" || zone.includes(":") ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const time = `${minutes}${secs}${offset}`;
  // The schema the server checks with refuses what the pattern lets through but no calendar has, e.g. 02-30.
  if (!z.iso.datetime({ offset: true }).safeParse(time).success) return null;
  return { at: new Date(time).toISOString() };
}

/**
 * The `until` a lease request sends: the time as given, or the duration counted from `now` (ms) and rounded down to
 * the second, so that `--until 7d` is never past the farm's 7 days counted from its own later now.
 */
export function untilTime(until: UntilWish, now: number): string {
  if ("at" in until) return until.at;
  return new Date(Math.floor(now / 1000 + until.in) * 1000).toISOString();
}

/** What parseUntil reads, for the error of a value it does not. */
export const UNTIL_FORMS =
  "an ISO 8601 time with its zone, such as 2026-12-21T08:00:00Z, or a duration from now, such as 4h or 2d";

/** A duration flag in seconds; usage error naming `flag` when it is not one. */
export function durationFlag(flag: string, text: string): number {
  const seconds = parseDuration(text);
  if (seconds === null) throw usage(`${flag} takes a duration such as 30s, 5m or 1h, not ${JSON.stringify(text)}.`);
  return seconds;
}

/** A whole number of seconds as a duration flag takes it: `10s`, `30m`, `2h`. */
function durationText(seconds: number): string {
  if (seconds > 0 && seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds > 0 && seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

/**
 * The `--idle-timeout` of a lease in seconds; usage error naming its bounds as durations when it is outside them, and
 * for a longer one what to do instead, which depends on whether the lease is a `long` one already.
 */
function idleTimeoutFlag(text: string, long: boolean): number {
  const seconds = wholeSecondsFlag("--idle-timeout", text);
  const { min, max } = IDLE_TIMEOUT;
  if (seconds >= min && seconds <= max) return seconds;
  const instead = long
    ? "; leave it out: with --until, the lease does not end when it is idle"
    : "; a lease that may stay idle longer is a long lease: by acquire --until, e.g. --until 4h";
  const longer = seconds > max ? instead : "";
  throw usage(`--idle-timeout takes ${durationText(min)} to ${durationText(max)}, not ${text.trim()}${longer}.`);
}

/** A duration flag that the API takes in whole seconds. */
export function wholeSecondsFlag(flag: string, text: string): number {
  const seconds = durationFlag(flag, text);
  if (!Number.isInteger(seconds)) throw usage(`${flag} takes whole seconds, not ${text}.`);
  return seconds;
}

/** An integer flag. */
export function integerFlag(flag: string, text: string): number {
  if (!/^\d+$/.test(text)) throw usage(`${flag} takes a whole number, not ${JSON.stringify(text)}.`);
  return Number(text);
}

/** The issues of a zod error as `field: message; …`, with the flag names `names` gives for schema fields. */
export function describeIssues(error: z.ZodError, names: Record<string, string> = {}): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.map(String).join(".");
      const message = issue.message.replace(/\.$/, "");
      return field === "" ? message : `${names[field] ?? field}: ${message}`;
    })
    .join("; ");
}

export const SELECTOR_OPTIONS = {
  chip: { type: "string" },
  family: { type: "string" },
  tag: { type: "string", multiple: true },
  interface: { type: "string" },
  board: { type: "string" },
  "allow-efuse-writable": { type: "boolean" },
  "idle-timeout": { type: "string" },
  label: { type: "string" },
  wait: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;

export const SELECTOR_HELP = `Selector:
  --chip CHIP               e.g. esp32, esp32s3, esp32c3, esp32c6 (ESP32-C6 works too)
  --family FAMILY           e.g. esp; --family sim for simulated boards
  --tag TAG                 A tag the board must carry; repeat for several.
  --interface TYPE          uart, usb-serial-jtag or usb-cdc
  --board BOARD_ID          One board by ID (not with the flags above).
  --allow-efuse-writable    Also match boards whose eFuses may be written.
Lease:
  --idle-timeout DURATION   End the lease after this long without activity (10s to 30m; default 5m).
  --label TEXT              Free text to find the lease again.
  --wait DURATION           How long to wait in the queue when every matching board is busy
                            (default 10m); --wait 0 does not queue and exits 4 at once.
`;

/**
 * The options of `acquire`: the selector and lease options, `--item` for a lease of several boards, and `--until`
 * for a long lease.
 */
export const ACQUIRE_OPTIONS = {
  ...SELECTOR_OPTIONS,
  item: { type: "string", multiple: true },
  until: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;

export const UNTIL_HELP = `Long lease:
  --until TIME              Take a long lease that ends at TIME, an ISO 8601 time with its zone
                            (2026-12-21T08:00:00Z) or a duration from now (4h, 2d). It does not end
                            after --idle-timeout or the farm's maxDuration, only at TIME or when you
                            release it, so release it when you are done. TIME may be at most 7 days
                            ahead (the farm's default) and not after your token expires.
`;

export const ITEM_HELP = `Several boards in one lease (instead of the selector flags):
  --item SELECTOR           One board of the lease; repeat for each board. SELECTOR is key=value
                            pairs separated by commas: chip, family, tag (repeat for several),
                            interface, board, and allow-efuse-writable (no value). For example
                            --item chip=esp32c6 --item chip=esp32c6,tag=psram. The boards are
                            granted all at once or not at all; at most ${MAX_LEASE_ITEMS}.
`;

const SELECTOR_FLAG_NAMES = {
  boardId: "--board",
  chip: "--chip",
  family: "--family",
  tags: "--tag",
  interface: "--interface",
  allowEfuseWritable: "--allow-efuse-writable",
};

/** The selector fields by their `--item` key. */
const ITEM_KEYS = {
  board: "boardId",
  chip: "chip",
  family: "family",
  tag: "tags",
  interface: "interface",
  "allow-efuse-writable": "allowEfuseWritable",
} as const;

const ITEM_FIELD_NAMES = Object.fromEntries(Object.entries(ITEM_KEYS).map(([key, field]) => [field, key]));

type SelectorValues = {
  chip?: string | undefined;
  family?: string | undefined;
  tag?: string[] | undefined;
  interface?: string | undefined;
  board?: string | undefined;
  "allow-efuse-writable"?: boolean | undefined;
  "idle-timeout"?: string | undefined;
  label?: string | undefined;
  wait?: string | undefined;
  item?: string[] | undefined;
  until?: string | undefined;
};

/** How long `acquire`, `run` and `exec` wait in the queue without `--wait`, or with `--wait` alone (docs/spec.md). */
export const DEFAULT_WAIT_SECONDS = 600;

/**
 * What `acquire`, `run` and `exec` request (one selector per board; several only from `acquire --item`; a long
 * lease only from `acquire --until`), and how long they wait in the queue (0: not at all).
 */
export type LeaseWish = {
  items: Selector[];
  idleTimeout?: number;
  label?: string;
  until?: UntilWish;
  waitSeconds: number;
};

/** Whether `raw` names a board by ID together with an attribute, which no selector allows. */
const mixesBoardId = (raw: Record<string, unknown>) =>
  raw.boardId !== undefined && Object.keys(raw).some((key) => key !== "boardId" && key !== "allowEfuseWritable");

/** The selector of the flags `--chip`, `--family`, `--tag`, `--interface`, `--board`, `--allow-efuse-writable`. */
function flagSelector(values: SelectorValues): Selector {
  const raw: Record<string, unknown> = {};
  if (values.board !== undefined) raw.boardId = values.board;
  if (values.family !== undefined) raw.family = values.family;
  if (values.chip !== undefined) raw.chip = espChipName(values.chip) ?? values.chip;
  if (values.tag !== undefined) raw.tags = values.tag;
  if (values.interface !== undefined) raw.interface = values.interface;
  if (values["allow-efuse-writable"] === true) raw.allowEfuseWritable = true;
  if (mixesBoardId(raw)) {
    throw usage(
      "--board selects one board by its ID and cannot be combined with --chip, --family, --tag or --interface.",
    );
  }
  const selector = SelectorSchema.safeParse(raw);
  if (!selector.success) throw usage(`Not a selector: ${describeIssues(selector.error, SELECTOR_FLAG_NAMES)}.`);
  return selector.data;
}

/** The selector of one `--item`: comma-separated `key=value` pairs, `allow-efuse-writable` without a value. */
export function itemSelector(text: string): Selector {
  const raw: Record<string, unknown> = {};
  const where = `(in --item ${JSON.stringify(text)})`;
  for (const part of text.split(",")) {
    const at = part.indexOf("=");
    const key = (at === -1 ? part : part.slice(0, at)).trim();
    const value = at === -1 ? undefined : part.slice(at + 1).trim();
    if (!(key in ITEM_KEYS)) {
      throw usage(
        `--item takes chip, family, tag, interface, board and allow-efuse-writable, not ${JSON.stringify(key)} ${where}.`,
      );
    }
    const field = ITEM_KEYS[key as keyof typeof ITEM_KEYS];
    if (field === "allowEfuseWritable") {
      if (value !== undefined) throw usage(`allow-efuse-writable takes no value ${where}.`);
      raw.allowEfuseWritable = true;
      continue;
    }
    if (value === undefined || value === "") throw usage(`${key} needs a value, e.g. ${key}=… ${where}.`);
    if (field === "tags") {
      raw.tags = [...((raw.tags as string[] | undefined) ?? []), value];
      continue;
    }
    if (raw[field] !== undefined) throw usage(`${key} is given twice ${where}; only tag can repeat.`);
    raw[field] = field === "chip" ? (espChipName(value) ?? value) : value;
  }
  if (mixesBoardId(raw)) {
    throw usage(
      `board selects one board by its ID and cannot be combined with chip, family, tag or interface ${where}.`,
    );
  }
  const selector = SelectorSchema.safeParse(raw);
  if (!selector.success) {
    throw usage(`Not a selector ${where}: ${describeIssues(selector.error, ITEM_FIELD_NAMES)}.`);
  }
  return selector.data;
}

/**
 * A selector as `--item` writes it, the inverse of itemSelector: `chip=esp32c6,tag=psram`, `board=c6-a1b2c3`;
 * `any` for the empty selector. A field this client does not know keeps its own name.
 */
export function itemText(selector: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  for (const [field, value] of Object.entries(selector)) {
    const key = ITEM_FIELD_NAMES[field] ?? field;
    if (field === "allowEfuseWritable") {
      if (value === true) parts.push(key);
    } else if (Array.isArray(value)) {
      for (const each of value) parts.push(`${key}=${String(each)}`);
    } else if (value !== undefined) {
      parts.push(`${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);
    }
  }
  return parts.length === 0 ? "any" : parts.join(",");
}

/** The selectors of the `--item` flags, checked together as the server checks a request's `items`. */
function itemSelectors(values: SelectorValues, texts: readonly string[]): Selector[] {
  const flags = ["chip", "family", "tag", "interface", "board", "allow-efuse-writable"] as const;
  const mixed = flags.find((flag) => values[flag] !== undefined);
  if (mixed !== undefined) {
    throw usage(`--item cannot be combined with --${mixed}; put the selector of each board in its --item.`);
  }
  if (texts.length > MAX_LEASE_ITEMS) {
    throw usage(`A lease holds at most ${MAX_LEASE_ITEMS} boards, not ${texts.length} --item.`);
  }
  const items = texts.map(itemSelector);
  const request = LeaseRequestSchema.safeParse({ items });
  if (!request.success) throw usage(`Not a lease request: ${describeIssues(request.error, { items: "--item" })}.`);
  return items;
}

export function leaseWish(values: SelectorValues): LeaseWish {
  const items =
    values.item !== undefined && values.item.length > 0 ? itemSelectors(values, values.item) : [flagSelector(values)];
  const wish: LeaseWish = { items, waitSeconds: DEFAULT_WAIT_SECONDS };
  if (values["idle-timeout"] !== undefined)
    wish.idleTimeout = idleTimeoutFlag(values["idle-timeout"], values.until !== undefined);
  if (values.label !== undefined) wish.label = values.label;
  if (values.wait !== undefined && values.wait !== "") wish.waitSeconds = durationFlag("--wait", values.wait);
  if (values.until !== undefined) {
    const until = parseUntil(values.until);
    if (until === null) throw usage(`--until takes ${UNTIL_FORMS}, not ${JSON.stringify(values.until)}.`);
    wish.until = until;
  }
  return wish;
}

export const CAPTURE_OPTIONS = {
  capture: { type: "string" },
  format: { type: "string" },
  "boot-baud": { type: "string" },
  "app-baud": { type: "string" },
  "baud-switch-after": { type: "string" },
  "baud-switch-pattern": { type: "string" },
} as const satisfies ParseArgsOptionsConfig;

/**
 * The help of the capture flags; `start` is what the capture is recorded from before (the reset, the power action),
 * and `timedSwitch` false leaves out `--baud-switch-after`, which `by power` does not take.
 */
export function captureHelp(start: string, timedSwitch = true): string {
  const after = timedSwitch
    ? `  --baud-switch-after DUR   Switch to --app-baud this long after ${start}, e.g. 0.5s.\n`
    : "";
  return `Capture (the board's output, recorded from before ${start}):
  --capture DURATION        Record for this long, 1s to 10m, e.g. 10s.
  --format lines|raw        Lines of text (default) or the board's raw bytes.
  --boot-baud N             Baud rate of the bootloader phase (default 115200).
  --app-baud N              Baud rate after the switch (default 115200).
${after}  --baud-switch-pattern T   Switch to --app-baud when this text appears.
`;
}

export const CAPTURE_HELP = captureHelp("the reset");

const CAPTURE_FLAG_NAMES = {
  capture: "--capture",
  format: "--format",
  bootBaud: "--boot-baud",
  appBaud: "--app-baud",
  baudSwitchAfter: "--baud-switch-after",
  baudSwitchPattern: "--baud-switch-pattern",
};

type CaptureValues = {
  capture?: string | undefined;
  format?: string | undefined;
  "boot-baud"?: string | undefined;
  "app-baud"?: string | undefined;
  "baud-switch-after"?: string | undefined;
  "baud-switch-pattern"?: string | undefined;
};

/** The capture fields of a reset or flash request, as numbers, checked with the shared capture rules. */
export type CaptureRequest = z.output<typeof CaptureRequestSchema>;

/**
 * How long a flash, reset or power action with `capture` keeps the server from answering beyond its usual: the
 * capture's duration, added to the request's answer deadline (`extraAnswerMs` of src/client.ts, issue #160).
 */
export function captureMs(capture: CaptureRequest): number {
  return (capture.capture ?? 0) * 1000;
}

export function captureRequest(values: CaptureValues): CaptureRequest {
  const raw: Record<string, unknown> = {};
  if (values.capture !== undefined) raw.capture = wholeSecondsFlag("--capture", values.capture);
  if (values.format !== undefined) raw.format = values.format;
  if (values["boot-baud"] !== undefined) raw.bootBaud = integerFlag("--boot-baud", values["boot-baud"]);
  if (values["app-baud"] !== undefined) raw.appBaud = integerFlag("--app-baud", values["app-baud"]);
  if (values["baud-switch-after"] !== undefined) {
    raw.baudSwitchAfter = durationFlag("--baud-switch-after", values["baud-switch-after"]);
  }
  if (values["baud-switch-pattern"] !== undefined) raw.baudSwitchPattern = values["baud-switch-pattern"];
  const parsed = CaptureRequestSchema.safeParse(raw);
  if (!parsed.success) throw usage(`Not a capture: ${describeIssues(parsed.error, CAPTURE_FLAG_NAMES)}.`);
  return parsed.data;
}

/** The capture fields as the multipart text fields of a flash upload. */
export function captureFields(capture: CaptureRequest): Record<string, string> {
  return Object.fromEntries(
    Object.entries(capture)
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => [name, String(value)]),
  );
}
