// esptool and espefuse as supervised subprocesses (plan U7, plan KTD6): the command lines the esp driver runs,
// the run itself (killed when the call's signal aborts), and the parsers that turn their output into structured
// results. Everything that depends on the esptool version is here: the hyphenated command and option names of
// esptool 5, the version check, and the output formats. Nothing of esptool is imported (it is GPL; docs/spec.md,
// "Publication"). Documented in docs/features/boards-technical.md.

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeMac } from "../../boards/identity.ts";
import { type Clock, systemClock, type TimeoutHandle } from "../../clock.ts";
import { type DriverCall, DriverError, type DriverFailure, type ProbedHardware } from "../contract.ts";

/** The oldest esptool major version the driver runs: 5 names commands and options with hyphens (plan KTD6). */
export const ESPTOOL_MIN_MAJOR = 5;

/** How long a tool has to exit after SIGTERM before it gets SIGKILL. */
export const KILL_GRACE_MS = 2000;

/**
 * How long before a tool's SIGKILL would come too late for the call's deadline the driver stops the tool itself: a
 * run still going at `deadline - KILL_GRACE_MS - TOOL_DEADLINE_MARGIN_MS` gets SIGTERM, so the call ends with a
 * `timeout` DriverError that quotes what the tool printed, before `withDeadline` ends it without the output.
 */
export const TOOL_DEADLINE_MARGIN_MS = 1000;

/** How many of the last lines a tool printed a `timeout` DriverError quotes. */
export const TIMEOUT_TAIL_LINES = 5;

/** How much of the end of a tool's output, stdout and stderr in the order they came, `runTool` keeps for `tail`. */
export const TAIL_BYTES = 4096;

/** How much of a tool's stdout and of its stderr is kept; the rest is dropped. */
export const OUTPUT_LIMIT_BYTES = 1024 * 1024;

/**
 * `--before`: how esptool resets the chip into its ROM bootloader before it connects; `no-reset` for a chip that is
 * in it already (after a 1200 baud touch).
 */
export type BeforeReset = "default-reset" | "usb-reset" | "no-reset";

/** `--after`: what esptool does with the chip when the command is done. */
export type AfterReset = "hard-reset" | "watchdog-reset" | "no-reset";

/** One esptool run: global options, then the command and its arguments. */
export type EsptoolInvocation = {
  /** A tty (`/dev/ttyUSB0`) or an `rfc2217://` URL (simulated boards, plan KTD16). */
  port: string;
  /** `--baud`: the rate esptool switches to once connected; esptool's default (115200) without it. */
  baud?: number;
  before: BeforeReset;
  after: AfterReset;
  /** False adds `--no-stub`, so esptool talks to the ROM bootloader only. Default true. */
  stub?: boolean;
  /** An esptool 5 command, e.g. `flash-id`. */
  command: string;
  args?: readonly string[];
};

/** The command line of an esptool run, without the executable. */
export function esptoolArgs(invocation: EsptoolInvocation): string[] {
  return [
    "--port",
    invocation.port,
    ...(invocation.baud === undefined ? [] : ["--baud", String(invocation.baud)]),
    "--before",
    invocation.before,
    "--after",
    invocation.after,
    ...(invocation.stub === false ? ["--no-stub"] : []),
    invocation.command,
    ...(invocation.args ?? []),
  ];
}

/** The command line of `espefuse summary --format json`, written to `file`, without the executable. */
export function espefuseSummaryArgs(port: string, before: BeforeReset, after: AfterReset, file: string): string[] {
  return ["--port", port, "--before", before, "--after", after, "summary", "--format", "json", "--file", file];
}

export type ToolResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/**
 * A finished run: its result, whether `runTool` stopped it at its `timeoutMs`, and `tail`, the last `TAIL_BYTES`
 * of what it printed, stdout and stderr interleaved as their chunks arrived.
 */
export type ToolRun = ToolResult & { timedOut: boolean; tail: string };

/**
 * Runs `command` (the executable and any arguments before `args`) and resolves once it has exited, with its exit
 * code and output. When `signal` aborts, the process gets SIGTERM, and SIGKILL `killGraceMs` later if it is still
 * there; the promise then rejects with the signal's reason once the process is gone. When `timeoutMs` is given and
 * the process is still there after it, it is stopped the same way, and the promise resolves with what it printed and
 * `timedOut` true. Both waits are on `clock`. A process that cannot be started rejects with the spawn error (`code`
 * `ENOENT` when the executable is not on PATH).
 */
export function runTool(
  command: readonly string[],
  args: readonly string[],
  signal: AbortSignal,
  killGraceMs: number = KILL_GRACE_MS,
  timeoutMs?: number,
  clock: Clock = systemClock,
): Promise<ToolRun> {
  const [executable, ...prefix] = command;
  if (executable === undefined) return Promise.reject(new Error("runTool: empty command"));
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<ToolRun>((resolve, reject) => {
    const child = spawn(executable, [...prefix, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    const stdout = collect();
    const stderr = collect();
    const tail = collectTail();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      tail.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      tail.push(chunk);
    });
    let killTimer: TimeoutHandle | undefined;
    let timedOut = false;
    const stop = () => {
      if (killTimer !== undefined) return;
      child.kill("SIGTERM");
      killTimer = clock.setTimeout(() => child.kill("SIGKILL"), killGraceMs);
    };
    const timeout =
      timeoutMs === undefined
        ? undefined
        : clock.setTimeout(() => {
            timedOut = true;
            stop();
          }, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    let spawnError: Error | undefined;
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (code, exitSignal) => {
      signal.removeEventListener("abort", stop);
      if (timeout !== undefined) clock.clearTimeout(timeout);
      if (killTimer !== undefined) clock.clearTimeout(killTimer);
      if (signal.aborted) reject(signal.reason);
      else if (spawnError !== undefined) reject(spawnError);
      else
        resolve({
          code,
          signal: exitSignal,
          stdout: stdout.text(),
          stderr: stderr.text(),
          timedOut,
          tail: tail.text(),
        });
    });
  });
}

/** The last `TIMEOUT_TAIL_LINES` non-blank lines of `tail` (`ToolRun.tail`), joined with ` | `, or null for none. */
export function outputTail(tail: string): string | null {
  const lines = cleanOutput(tail)
    .split("\n")
    .map((text) => text.trim())
    .filter((text) => text !== "");
  return lines.length === 0 ? null : lines.slice(-TIMEOUT_TAIL_LINES).join(" | ");
}

/** The last TAIL_BYTES of the chunks pushed, in order, from the first whole line once the start was cut off. */
function collectTail() {
  let kept = Buffer.alloc(0);
  let cut = false;
  return {
    push: (chunk: Buffer) => {
      const joined = Buffer.concat([kept, chunk]);
      cut ||= joined.length > TAIL_BYTES;
      kept = joined.length > TAIL_BYTES ? joined.subarray(joined.length - TAIL_BYTES) : joined;
    },
    text: () => {
      if (!cut) return kept.toString("utf8");
      const newline = kept.indexOf(0x0a);
      return newline === -1 ? "" : kept.subarray(newline + 1).toString("utf8");
    },
  };
}

function collect() {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push: (chunk: Buffer) => {
      if (size >= OUTPUT_LIMIT_BYTES) return;
      chunks.push(chunk);
      size += chunk.length;
    },
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences start with ESC.
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** A tool's output without ANSI escape sequences and with `\n` line ends. */
export function cleanOutput(text: string): string {
  return text.replace(ANSI, "").replace(/\r\n?/g, "\n");
}

/** The version `esptool version` printed (`esptool v5.7.0`, then `5.7.0`), or null. */
export function parseVersion(output: string): { text: string; major: number } | null {
  const match = /(?:^|\s)v?(\d+)\.(\d+)(?:\.(\d+))?\S*\s*$/.exec(cleanOutput(output).trim());
  if (match === null) return null;
  const [, major = "0", minor = "0", patch] = match;
  return { text: patch === undefined ? `${major}.${minor}` : `${major}.${minor}.${patch}`, major: Number(major) };
}

/** What esptool printed about the chip it connected to. */
export type ChipInfo = {
  /** As esptool's `--chip` names it, e.g. `esp32c6`; null when the output names none. */
  chip: string | null;
  /** The chip's description, e.g. `ESP32-C6 (QFN40) (revision v0.1)`. */
  description: string | null;
  /** The base MAC, normalized (`7c:df:a1:e0:12:34`); null when none was printed. */
  mac: string | null;
  /** Detected flash size in bytes; null when esptool printed none or `Unknown`. */
  flashSize: number | null;
  /** `USB-Serial/JTAG` or `USB-OTG` when the ROM talks over native USB; null over a UART bridge. */
  usbMode: string | null;
};

/** `ESP32-C6` → `esp32c6`, the form of esptool's `--chip` option and of ProbeResult's `chip`. */
export function chipIdOf(chipName: string): string {
  return chipName.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** `4MB` → 4194304, `512KB` → 524288; null for anything else. */
export function flashSizeBytes(text: string): number | null {
  const match = /^(\d+)\s*(KB|MB)$/i.exec(text.trim());
  if (match === null) return null;
  const [, count = "0", unit = "MB"] = match;
  return Number(count) * (unit.toUpperCase() === "MB" ? 1024 * 1024 : 1024);
}

function line(output: string, pattern: RegExp): string | null {
  const match = pattern.exec(output);
  return match?.[1]?.trim() ?? null;
}

/**
 * Parses the chip banner esptool prints after it connects, and the flash ID of `flash-id`. esptool 5 prints
 * `Connected to ESP32-C6 on /dev/ttyACM0:`, `Chip type:          ESP32-C6 (QFN40) (revision v0.1)` and
 * `MAC:                40:4c:…`; esptool 4 printed `Detecting chip type... ESP32-C6`, `Chip is ESP32-C6 (…)` and
 * `MAC: 40:4c:…`, which are read too. A chip with an IEEE 802.15.4 radio (ESP32-C6, -H2) prints its 8-byte EUI-64
 * as `MAC` and its 6-byte MAC as `BASE MAC`; the base MAC is the one its USB-Serial/JTAG reports as USB serial
 * (plan KTD4), so it is the one returned.
 */
export function parseChipInfo(raw: string): ChipInfo {
  const output = cleanOutput(raw);
  const name =
    line(output, /^Connected to (\S+) on /m) ??
    line(output, /^Detecting chip type\.*\s*(\S+)/m) ??
    line(output, /^Chip type:\s+(\S+)/m) ??
    line(output, /^Chip is (\S+)/m);
  const description = line(output, /^Chip type:\s+(.+)$/m) ?? line(output, /^Chip is (.+)$/m);
  const mac = normalizeMac(line(output, /^BASE MAC:\s*(\S+)/m) ?? line(output, /^MAC:\s*(\S+)/m));
  const size = line(output, /^Detected flash size:\s*(\S+)/m);
  return {
    chip: name === null ? null : chipIdOf(name),
    description,
    mac,
    flashSize: size === null ? null : flashSizeBytes(size),
    usbMode: line(output, /^USB mode:\s+(.+)$/m),
  };
}

/**
 * Everything esptool's `flash-id` prints about the chip and its flash (docs/features/boards-technical.md, "The esp
 * driver"): the chip line split into model, package and revision (`ESP32-C6FH4 (QFN32) (revision v0.2)`; an ESP32
 * or ESP8266 has no package, an ESP8266 no revision), the features, the crystal, the USB mode, the base MAC and a
 * chip's EUI-64 (printed as `MAC` beside `BASE MAC`), the flash's JEDEC IDs, size, type and voltage, and esptool's
 * version from its first line. esptool 4's `Chip is …` and `Crystal is …` are read too.
 */
export function parseHardware(raw: string): ProbedHardware {
  const output = cleanOutput(raw);
  const info = parseChipInfo(raw);
  const description = info.description;
  let packageName: string | null = null;
  let revision: string | null = null;
  for (const [, group = ""] of (description ?? "").matchAll(/\(([^()]*)\)/g)) {
    const rev = /^revision\s+(\S+)$/.exec(group.trim());
    if (rev !== null) revision = rev[1] ?? null;
    else packageName ??= group.trim();
  }
  const features = line(output, /^Features:\s*(.+)$/m);
  const baseMac = line(output, /^BASE MAC:\s*(\S+)/m);
  const eui64 = baseMac === null ? null : line(output, /^MAC:\s*(\S+)/m);
  const voltage = /^Flash voltage set by (?:an? )?(.+?):\s*(\S+)\s*$/m.exec(output);
  return {
    description,
    model: description === null ? null : (/^(\S+)/.exec(description)?.[1] ?? null),
    package: packageName,
    revision,
    features:
      features === null
        ? []
        : features
            .split(",")
            .map((each) => each.trim())
            .filter((each) => each !== ""),
    crystal: line(output, /^Crystal (?:frequency:|is)\s*(\S+)/m),
    usbMode: info.usbMode,
    mac: info.mac,
    eui64: eui64 === null || !/^([0-9a-f]{2}:){7}[0-9a-f]{2}$/i.test(eui64) ? null : eui64.toLowerCase(),
    flash: {
      manufacturer: line(output, /^Manufacturer:\s*(\S+)/m),
      device: line(output, /^Device:\s*(\S+)/m),
      size: info.flashSize,
      type: line(output, /^Flash type set in eFuse:\s*(.+)$/m),
      voltage: voltage === null ? null : `${voltage[2]} (${voltage[1]})`,
    },
    esptool: line(output, /^esptool(?:\.py)? v(\S+)/m),
  };
}

/**
 * Why a tool run failed, from its output. esptool 5 writes its errors on stderr as `ERROR: A fatal error occurred:
 * …`, or for an error of pySerial (a port that went away mid-run) `ERROR: A serial exception error occurred: …`
 * followed by a note and a link; the last of those is the reason. Else it is the first `ERROR: …` line, else the
 * last line on stderr.
 */
export function failureOf(result: ToolResult): string {
  const output = cleanOutput(`${result.stdout}\n${result.stderr}`);
  const reported = [...output.matchAll(/A (?:fatal|serial exception) error occurred: (.+)$/gm)].at(-1)?.[1]?.trim();
  if (reported !== undefined) return reported;
  const error = /^ERROR: (.+)$/m.exec(output)?.[1]?.trim();
  if (error !== undefined) return error;
  const last = cleanOutput(result.stderr)
    .split("\n")
    .map((text) => text.trim())
    .filter((text) => text !== "")
    .at(-1);
  if (last !== undefined) return last;
  return result.signal === null ? `exit code ${result.code}` : `killed by ${result.signal}`;
}

/**
 * What a failed run says about the board, from esptool 5's messages: `connect` for `Failed to connect to …` (and
 * `No serial data received`, `Wrong boot mode detected`), the chip not answering in download mode; `verify` for
 * `MD5 of file does not match data in flash!`, the check of every write (plan KTD24); otherwise null.
 */
export function failureKindOf(result: ToolResult): DriverFailure | null {
  const output = cleanOutput(`${result.stdout}\n${result.stderr}`);
  if (/MD5 of file does not match data in flash|Verification failed/i.test(output)) return "verify";
  if (/Failed to connect to|No serial data received|Wrong boot mode detected/.test(output)) return "connect";
  return null;
}

/**
 * The eFuse dump of `espefuse summary --format json`: each eFuse's name with its `raw_value` (`0x…`, the bits as
 * stored), or, for an entry without one, its `value` as JSON. Raw values compare exactly, and keep the dump small:
 * the descriptions and positions espefuse adds are the same for every chip of a kind.
 */
export function parseEfuseSummary(text: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`espefuse printed no JSON summary: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("espefuse's JSON summary is not an object of eFuses");
  }
  const dump: Record<string, string> = {};
  for (const [name, field] of Object.entries(parsed)) {
    if (typeof field !== "object" || field === null) continue;
    const entry = field as { raw_value?: unknown; value?: unknown };
    dump[name] = typeof entry.raw_value === "string" ? entry.raw_value : JSON.stringify(entry.value ?? null);
  }
  if (Object.keys(dump).length === 0) throw new Error("espefuse's JSON summary lists no eFuses");
  return dump;
}

export type EsptoolOptions = {
  /** The esptool executable and any arguments before esptool's own; default `["esptool"]`, found on PATH. */
  esptool?: readonly string[];
  /** The espefuse executable likewise; default `["espefuse"]`. */
  espefuse?: readonly string[];
  /** Default KILL_GRACE_MS. */
  killGraceMs?: number;
  /** The clock `DriverCall.deadline` is on (its monotonic clock), which also times each run. Default systemClock. */
  clock?: Clock;
};

/**
 * Runs esptool and espefuse for the esp driver. The first run checks `esptool version` and refuses an esptool
 * older than ESPTOOL_MIN_MAJOR; a version that passed is remembered. Every run takes the driver call: a run still
 * going `KILL_GRACE_MS + TOOL_DEADLINE_MARGIN_MS` before the call's deadline is stopped and the call fails with a
 * `timeout` DriverError that quotes the tool's last lines, and a run the call's signal aborts is killed (plan KTD6).
 */
export class Esptool {
  readonly #esptool: readonly string[];
  readonly #espefuse: readonly string[];
  readonly #killGraceMs: number;
  readonly #clock: Clock;
  #version: string | undefined;

  constructor(options: EsptoolOptions = {}) {
    this.#esptool = options.esptool ?? ["esptool"];
    this.#espefuse = options.espefuse ?? ["espefuse"];
    this.#killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.#clock = options.clock ?? systemClock;
  }

  /** The esptool version, e.g. `5.7.0`. Rejects with a `failed` DriverError when esptool is missing or too old. */
  async version(operation: string, call: DriverCall): Promise<string> {
    if (this.#version !== undefined) return this.#version;
    const result = await this.#spawn(this.#esptool, ["version"], "esptool version", operation, call);
    const version = parseVersion(result.stdout);
    if (result.code !== 0) throw new DriverError("failed", operation, `esptool version failed: ${failureOf(result)}`);
    if (version === null) throw new DriverError("failed", operation, "esptool version printed no version");
    if (version.major < ESPTOOL_MIN_MAJOR) {
      throw new DriverError(
        "failed",
        operation,
        `esptool ${version.text} is too old; the esp driver needs esptool ${ESPTOOL_MIN_MAJOR} or later`,
      );
    }
    this.#version = version.text;
    return version.text;
  }

  /** Runs one esptool command and resolves with its output; a non-zero exit is a `failed` DriverError. */
  async run(invocation: EsptoolInvocation, operation: string, call: DriverCall): Promise<string> {
    await this.version(operation, call);
    const result = await this.#spawn(
      this.#esptool,
      esptoolArgs(invocation),
      `esptool ${invocation.command}`,
      operation,
      call,
    );
    if (result.code !== 0) {
      const failure = failureKindOf(result);
      throw new DriverError("failed", operation, `esptool ${invocation.command} failed: ${failureOf(result)}`, {
        ...(failure === null ? {} : { failure }),
      });
    }
    return `${result.stdout}\n${result.stderr}`;
  }

  /** Reads the chip's eFuses with `espefuse summary --format json` into a dump (parseEfuseSummary). */
  async readEfuse(
    port: string,
    before: BeforeReset,
    after: AfterReset,
    operation: string,
    call: DriverCall,
  ): Promise<Record<string, string>> {
    await this.version(operation, call);
    return withTempDir(async (dir) => {
      const file = join(dir, "efuse.json");
      const result = await this.#spawn(
        this.#espefuse,
        espefuseSummaryArgs(port, before, after, file),
        "espefuse summary",
        operation,
        call,
      );
      if (result.code !== 0) {
        const failure = failureKindOf(result);
        throw new DriverError("failed", operation, `espefuse summary failed: ${failureOf(result)}`, {
          ...(failure === null ? {} : { failure }),
        });
      }
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch {
        throw new DriverError("failed", operation, "espefuse summary wrote no file");
      }
      try {
        return parseEfuseSummary(text);
      } catch (error) {
        throw new DriverError("failed", operation, error instanceof Error ? error.message : String(error));
      }
    });
  }

  /**
   * Runs `command` for `operation`, stopping it in time for the call's deadline; `what` names the run in the
   * `timeout` DriverError, e.g. `esptool write-flash`.
   */
  async #spawn(command: readonly string[], args: string[], what: string, operation: string, call: DriverCall) {
    const left = call.deadline - this.#clock.monotonic() - this.#killGraceMs - TOOL_DEADLINE_MARGIN_MS;
    let result: ToolRun;
    try {
      // Too little time left for that: the call's deadline (withDeadline) ends the run, without its output.
      result = await runTool(command, args, call.signal, this.#killGraceMs, left > 0 ? left : undefined, this.#clock);
    } catch (error) {
      if (call.signal.aborted) throw error;
      const name = command.join(" ");
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DriverError(
          "failed",
          operation,
          `${name} is not installed: the esp driver needs esptool ${ESPTOOL_MIN_MAJOR} or later on PATH`,
          { cause: error },
        );
      }
      throw new DriverError("failed", operation, `${name} did not start: ${(error as Error).message}`, {
        cause: error,
      });
    }
    if (result.timedOut) {
      const tail = outputTail(result.tail);
      throw new DriverError(
        "timeout",
        operation,
        `${what} did not finish before the deadline of ${operation} and was stopped; ` +
          (tail === null ? "it printed nothing" : `its last output: ${tail}`),
      );
    }
    return result;
  }
}

/** Runs `use` with a new temporary directory, which is removed afterwards. */
export async function withTempDir<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "boardyard-esp-"));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
