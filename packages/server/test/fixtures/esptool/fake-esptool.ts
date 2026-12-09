// A stand-in for esptool and espefuse in the esp driver's tests, run as `node fake-esptool.ts <log> <answer> …`:
// it appends the arguments it got after its own two to <log> as a JSON line, with the size of each argument that is
// a file, then answers as <answer> (JSON, see
// FakeTool) says: a version for `version`, a recorded output with an exit code, the eFuse summary written to the
// file after `--file`, or a hang (with its PID logged) until it is killed; `before` answers a run with a given
// `--before` differently.

import { appendFileSync, copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type FakeTool = {
  /** What `version` prints as the version; default 5.7.0. */
  version?: string;
  /** What `version` prints instead, with `versionExit` (default 0). */
  versionOutput?: string;
  versionExit?: number;
  /** A fixture in this directory to print on stdout; `<name>.stderr.txt` next to `<name>.txt`, if any, goes to stderr. */
  print?: string;
  /** Text to print on stderr. */
  stderr?: string;
  /** Exit code; default 0. */
  exit?: number;
  /** A fixture to copy to the path after `--file`. */
  efuse?: string;
  /** Never exit, after printing `stderr`; log the PID. With `ignoreTerm`, SIGTERM is ignored too. */
  hang?: boolean;
  ignoreTerm?: boolean;
  /** With `hang`: text printed on stdout 50 ms after `stderr`. */
  stdoutLater?: string;
  /** `read-flash <offset> <size> <file>`: write <size> bytes of this value to <file> (minus `short` bytes). */
  fill?: number;
  short?: number;
  /** Another answer for a run whose `--before` is the key, e.g. `no-reset`, in place of this one. */
  before?: Record<string, FakeTool>;
};

const here = dirname(fileURLToPath(import.meta.url));
const [log = "", answerText = "{}", ...args] = process.argv.slice(2);
const given = JSON.parse(answerText) as FakeTool;
const before = args[args.indexOf("--before") + 1];
const answer = (args.includes("--before") && before !== undefined ? given.before?.[before] : undefined) ?? given;
const files = Object.fromEntries(
  args.filter((arg) => arg.startsWith("/") && existsSync(arg)).map((arg) => [arg, statSync(arg).size]),
);
appendFileSync(log, `${JSON.stringify({ args, files })}\n`);

if (args.at(-1) === "version") {
  const version = answer.version ?? "5.7.0";
  process.stdout.write(answer.versionOutput ?? `esptool v${version}\n${version}\n`);
  process.exit(answer.versionExit ?? 0);
}
if (answer.hang === true) {
  if (answer.ignoreTerm === true) process.on("SIGTERM", () => {});
  if (answer.stderr !== undefined) process.stderr.write(answer.stderr);
  const later = answer.stdoutLater;
  if (later !== undefined) setTimeout(() => process.stdout.write(later), 50);
  appendFileSync(log, `${JSON.stringify({ pid: process.pid })}\n`);
  setInterval(() => {}, 1000);
} else {
  if (answer.efuse !== undefined) {
    const file = args[args.indexOf("--file") + 1];
    if (file !== undefined) copyFileSync(join(here, answer.efuse), file);
  }
  if (answer.fill !== undefined && args.includes("read-flash")) {
    const size = Number(args.at(-2)) - (answer.short ?? 0);
    writeFileSync(args.at(-1) as string, Buffer.alloc(size, answer.fill));
  }
  if (answer.print !== undefined) {
    process.stdout.write(readFileSync(join(here, answer.print)));
    const stderr = join(here, answer.print.replace(/\.txt$/, ".stderr.txt"));
    if (stderr.endsWith(".stderr.txt") && existsSync(stderr)) process.stderr.write(readFileSync(stderr));
  }
  if (answer.stderr !== undefined) process.stderr.write(answer.stderr);
  process.exit(answer.exit ?? 0);
}
