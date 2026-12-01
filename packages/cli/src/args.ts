// Command-line parsing shared by the `by` commands (plan U17): node:util's parseArgs with the global flags, durations
// such as `10s` or `5m`, the selector flags of `acquire` and `run`, and the capture flags of `flash`, `reset` and
// `run`, each checked with the schema of @boardyard/shared that the server checks them with. Documented in
// docs/features/cli-technical.md.

import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import {
  BoardyardError,
  CAPTURE_RULES,
  captureShape,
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

/** A duration flag in seconds; usage error naming `flag` when it is not one. */
export function durationFlag(flag: string, text: string): number {
  const seconds = parseDuration(text);
  if (seconds === null) throw usage(`${flag} takes a duration such as 30s, 5m or 1h, not ${JSON.stringify(text)}.`);
  return seconds;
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
  --chip CHIP               e.g. esp32, esp32s3, esp32c3, esp32c6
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

const SELECTOR_FLAG_NAMES = {
  boardId: "--board",
  chip: "--chip",
  family: "--family",
  tags: "--tag",
  interface: "--interface",
  allowEfuseWritable: "--allow-efuse-writable",
};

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
};

/** How long `acquire` and `run` wait in the queue without `--wait`, or with `--wait` alone (docs/spec.md). */
export const DEFAULT_WAIT_SECONDS = 600;

/** What `acquire` and `run` request, and how long they wait in the queue (0: not at all). */
export type LeaseWish = { selector: Selector; idleTimeout?: number; label?: string; waitSeconds: number };

export function leaseWish(values: SelectorValues): LeaseWish {
  const raw: Record<string, unknown> = {};
  if (values.board !== undefined) raw.boardId = values.board;
  if (values.family !== undefined) raw.family = values.family;
  if (values.chip !== undefined) raw.chip = values.chip;
  if (values.tag !== undefined) raw.tags = values.tag;
  if (values.interface !== undefined) raw.interface = values.interface;
  if (values["allow-efuse-writable"] === true) raw.allowEfuseWritable = true;
  if (raw.boardId !== undefined && Object.keys(raw).some((key) => key !== "boardId" && key !== "allowEfuseWritable")) {
    throw usage(
      "--board selects one board by its ID and cannot be combined with --chip, --family, --tag or --interface.",
    );
  }
  const selector = SelectorSchema.safeParse(raw);
  if (!selector.success) throw usage(`Not a selector: ${describeIssues(selector.error, SELECTOR_FLAG_NAMES)}.`);
  const wish: LeaseWish = { selector: selector.data, waitSeconds: DEFAULT_WAIT_SECONDS };
  if (values["idle-timeout"] !== undefined)
    wish.idleTimeout = wholeSecondsFlag("--idle-timeout", values["idle-timeout"]);
  if (values.label !== undefined) wish.label = values.label;
  if (values.wait !== undefined && values.wait !== "") wish.waitSeconds = durationFlag("--wait", values.wait);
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

export const CAPTURE_HELP = `Capture (the board's output, recorded from before the reset):
  --capture DURATION        Record for this long, 1s to 10m, e.g. 10s.
  --format lines|raw        Lines of text (default) or the board's raw bytes.
  --boot-baud N             Baud rate of the bootloader phase (default 115200).
  --app-baud N              Baud rate after the switch (default 115200).
  --baud-switch-after DUR   Switch to --app-baud this long after the reset, e.g. 0.5s.
  --baud-switch-pattern T   Switch to --app-baud when this text appears.
`;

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
