#!/usr/bin/env node
// The `by` command (plan U17, R23): finds the command, parses its arguments, resolves the server and token, checks
// GET /api/version, runs the command, and turns its outcome into an exit code (EXIT_CODES of @boardyard/shared,
// 130 and 143 after SIGINT and SIGTERM, 141 when the reader of stdout or stderr went away). `guide` and `skill` need
// no server and run right after parsing; `login` and `logout` choose the server and token themselves. No prompts,
// but `by login`'s in a terminal (docs/decisions/cli.md). Documented in docs/features/cli-user.md and
// docs/features/cli-technical.md.

import { realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BoardyardError, EXIT_CODES } from "@boardyard/shared";
import packageJson from "../package.json" with { type: "json" };
import { agentSession } from "./agent-session.ts";
import { GLOBAL_HELP } from "./args.ts";
import { Client, type FetchLike } from "./client.ts";
import { acquireCommand } from "./commands/acquire.ts";
import { attachCommand } from "./commands/attach.ts";
import { boardsCommand } from "./commands/boards.ts";
import { execCommand } from "./commands/exec.ts";
import { flashCommand } from "./commands/flash.ts";
import { guideCommand } from "./commands/guide.ts";
import { leasesCommand } from "./commands/leases.ts";
import { logCommand } from "./commands/log.ts";
import { loginCommand } from "./commands/login.ts";
import { logoutCommand } from "./commands/logout.ts";
import { mcpCommand } from "./commands/mcp.ts";
import { monitorCommand } from "./commands/monitor.ts";
import { powerCommand } from "./commands/power.ts";
import { releaseCommand } from "./commands/release.ts";
import { resetCommand } from "./commands/reset.ts";
import { runCommand } from "./commands/run.ts";
import { skillCommand } from "./commands/skill.ts";
import { CONFIG_PATH, farmOfFile, readConfigFile, resolveSettings, sameFarm } from "./config.ts";
import {
  type AccountContext,
  CLEANUP_TIMEOUT_MS,
  type Command,
  type Context,
  Interrupted,
  type Prepared,
  type Terminal,
} from "./context.ts";
import { downgrades, newChallenge, ownFileToken, provenFarm } from "./farm.ts";
import { describeError, type Io, Output } from "./output.ts";
import { closest } from "./suggest.ts";
import { NO_TERMINAL, processTerminal } from "./terminal.ts";

/** This client's version: the `version` of packages/cli/package.json, one version for the repository. */
export const CLIENT_VERSION: string = packageJson.version;

/** The longest pause between ticket heartbeats while `acquire --wait` waits. */
export const HEARTBEAT_CAP_MS = 10_000;

export const COMMANDS: readonly Command[] = [
  boardsCommand,
  leasesCommand,
  acquireCommand,
  attachCommand,
  monitorCommand,
  logCommand,
  flashCommand,
  resetCommand,
  powerCommand,
  releaseCommand,
  runCommand,
  execCommand,
  mcpCommand,
  loginCommand,
  logoutCommand,
  guideCommand,
  skillCommand,
];

export type MainIo = Io & {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  home: string;
  platform: NodeJS.Platform;
  /** Aborted with an Interrupted on SIGINT, SIGTERM or a closed stdout or stderr, a BoardyardError on another failed write. */
  signal: AbortSignal;
  /** Replaces the transport (`httpFetch` of src/http.ts), for tests. */
  fetch?: FetchLike;
  /** Replaces ANSWER_TIMEOUT_MS, the wait for an answer, for tests. */
  answerTimeoutMs?: number;
  /** Replaces HEARTBEAT_CAP_MS, for tests. */
  heartbeatCapMs?: number;
  /** Replaces CLEANUP_TIMEOUT_MS, for tests. */
  cleanupTimeoutMs?: number;
  /** How `by exec` connects its command's output (Context.childStdio); `pipe` unless given. */
  childStdio?: "inherit" | "pipe";
  /** Replaces the tunnels' reconnect pauses and first-connect wait, for tests. */
  tunnel?: { delays?: readonly number[]; firstConnectMs?: number };
  /** Replaces Date.now as the time `acquire --until DURATION` counts from (Context.now), for tests. */
  now?: () => number;
  /** What `by login` may ask and open; none unless given (the `by` bin gives this process's). */
  terminal?: Terminal;
  /** This machine's host name for `by login`; os.hostname() unless given. */
  hostname?: string;
  /** Multiplies the server's poll interval in `by login`, for tests. */
  pollScale?: number;
};

function topHelp(): string {
  const width = Math.max(...COMMANDS.map((command) => command.name.length));
  const lines = COMMANDS.map((command) => `  ${command.name.padEnd(width)}  ${command.summary}`);
  return `Usage: by <command> [options]

Lease ESP boards of a boardyard farm, flash them and read their output. Built for agents: --json on every
command, no prompts (but by login's in a terminal), and these exit codes: 0 ok, 1 error, 2 usage, 3 no matching board, 4 queue timeout,
5 lease ended, 6 board error, 7 client outdated; 130 after Ctrl+C, 143 after SIGTERM, 141 when the
reader of its output went away; by exec exits with its command's code.

Commands:
${lines.join("\n")}

Run by <command> --help for its options. First, sign in with by login. Agents: run by guide to learn how to
use the farm.

${GLOBAL_HELP}`;
}

/** The arguments before `--`. */
const flags = (args: readonly string[]) => {
  const end = args.indexOf("--");
  return end === -1 ? args : args.slice(0, end);
};

/** Runs `by` with `args`; resolves to the exit code. */
export async function main(args: readonly string[], io: MainIo): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    (name === undefined ? io.stderr : io.stdout)(topHelp());
    return name === undefined ? EXIT_CODES.usage : EXIT_CODES.ok;
  }
  if (name === "--version") {
    io.stdout(`${CLIENT_VERSION}\n`);
    return EXIT_CODES.ok;
  }
  const command = COMMANDS.find((each) => each.name === name);
  // `by mcp` owns stdout for the protocol, so nothing of its own may go there, an error body neither.
  const out = new Output(io, command !== mcpCommand && flags(rest).includes("--json"));
  if (command === undefined) {
    const near = closest(
      name,
      COMMANDS.map((each) => each.name),
    );
    const suggestion = near.length === 0 ? "" : ` Did you mean ${near.join(" or ")}?`;
    out.error(
      new BoardyardError("invalid_request", {
        message: `Unknown command: ${name}.${suggestion}`,
        hint: "Run by --help to list the commands.",
      }),
    );
    return EXIT_CODES.usage;
  }
  if (flags(rest).some((arg) => arg === "--help" || arg === "-h")) {
    io.stdout(`${command.help}\n${GLOBAL_HELP}`);
    return EXIT_CODES.ok;
  }
  try {
    const prepared: Prepared = command.parse(rest);
    if ("local" in prepared) return await prepared.local({ out, signal: io.signal, cwd: io.cwd, home: io.home });
    if ("account" in prepared) {
      const ctx: AccountContext = {
        out,
        signal: io.signal,
        cwd: io.cwd,
        home: io.home,
        env: io.env,
        platform: io.platform,
        hostname: io.hostname ?? hostname(),
        version: CLIENT_VERSION,
        client: (server, token, tokenSource = null) =>
          new Client({
            server,
            token,
            version: CLIENT_VERSION,
            signal: io.signal,
            tokenSource,
            onNote: (text) => out.note(text),
            ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
            ...(io.answerTimeoutMs === undefined ? {} : { answerTimeoutMs: io.answerTimeoutMs }),
          }),
        terminal: io.terminal ?? NO_TERMINAL,
        pollScale: io.pollScale ?? 1,
      };
      return await prepared.account(ctx);
    }
    const settings = await resolveSettings({
      flags: { server: prepared.globals.server, token: prepared.globals.token },
      env: io.env,
      home: io.home,
      platform: io.platform,
    });
    // The file's token goes only to its own farm (docs/decisions/cli.md): the file's address, or a server that
    // proves the file's farm ID in its answer to the version check. Until then the client has no token.
    const fromFile = settings.sources.token === "config";
    const file = settings.file ?? {};
    const fileAddress = farmOfFile(file);
    const ownAddress = !fromFile || (fileAddress !== null && sameFarm(fileAddress, settings.server));
    // `by mcp` lives long: a `by login` meanwhile writes a new token to the file, which it then reads again, as long
    // as the file names this farm; also when it started without a token, but not with one from the flag or the
    // environment.
    const watchesFile = command === mcpCommand && (fromFile || settings.sources.token === null);
    // The proof is asked whenever the file's token may go to this server from another address, and for `by mcp` at
    // the file's address too, so that a later `by login` under another address of the farm is still this farm.
    const wantsProof = (fromFile && !ownAddress) || watchesFile;
    const challenge =
      wantsProof && file.farm !== undefined && !downgrades(file, settings.server) ? newChallenge() : undefined;
    let provenId: string | null = null;
    const reload = watchesFile
      ? async () =>
          ownFileToken((await readConfigFile(join(io.home, CONFIG_PATH), io.platform)) ?? {}, settings.server, provenId)
      : undefined;
    const client = new Client({
      server: settings.server,
      token: ownAddress ? settings.token : null,
      version: CLIENT_VERSION,
      agentSession: agentSession(io.env, command === mcpCommand),
      signal: io.signal,
      onNote: (text) => out.note(text),
      tokenSource: ownAddress ? settings.sources.token : null,
      ...(ownAddress ? {} : { withheldFor: fileAddress?.href ?? String(file.server) }),
      ...(reload === undefined ? {} : { reloadToken: reload }),
      ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
      ...(io.answerTimeoutMs === undefined ? {} : { answerTimeoutMs: io.answerTimeoutMs }),
    });
    const ctx: Context = {
      client,
      out,
      signal: io.signal,
      cwd: io.cwd,
      heartbeatCapMs: io.heartbeatCapMs ?? HEARTBEAT_CAP_MS,
      cleanupTimeoutMs: io.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS,
      childStdio: io.childStdio ?? "pipe",
      ...(io.tunnel === undefined ? {} : { tunnel: io.tunnel }),
      ...(io.now === undefined ? {} : { now: io.now }),
    };
    const version = await client.checkVersion(challenge);
    if (challenge !== undefined) {
      const proven = provenFarm(version, challenge, settings.server);
      provenId = proven !== null && proven === file.farm ? proven : null;
      if (provenId !== null && fromFile && !ownAddress && settings.token !== null) client.useFileToken(settings.token);
    }
    return await prepared.run(ctx);
  } catch (error) {
    if (error instanceof Interrupted) {
      io.stderr(`by: ${error.message}\n`);
      return error.exitCode;
    }
    if (error instanceof BoardyardError) {
      out.error(error);
      return error.exitCode;
    }
    io.stderr(`by: unexpected failure: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    return EXIT_CODES.error;
  }
}

/**
 * True when this file is the program Node runs. `import.meta.main` exists from Node 24.2; on 24.0 and 24.1 the
 * path of the entry script (through the bin shim's symlinks) is compared with this module's instead.
 */
function isEntryPoint(): boolean {
  const entry = (import.meta as { main?: boolean }).main;
  if (entry !== undefined) return entry;
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const controller = new AbortController();
  // The first signal aborts the command, which then releases its lease; a second one exits at once.
  let signalled = false;
  const onSignal = (signal: "SIGINT" | "SIGTERM") => {
    const interrupted = new Interrupted(signal);
    if (signalled) process.exit(interrupted.exitCode);
    signalled = true;
    controller.abort(interrupted);
  };
  // A reader of stdout or stderr that went away (`by run … | head`) aborts the command like a first signal, so it
  // releases its lease, and so does any other failed write, such as a full disk; what is written after that may be
  // lost. `EOF` is what Windows may say instead of `EPIPE`.
  let outputFailure: Interrupted | BoardyardError | undefined;
  const onOutputError = (error: NodeJS.ErrnoException) => {
    if (outputFailure !== undefined) return;
    outputFailure =
      error.code === "EPIPE" || error.code === "EOF"
        ? new Interrupted("SIGPIPE")
        : new BoardyardError("internal_error", {
            message: `The output cannot be written: ${error.message}.`,
            hint: "Check that what stdout and stderr go to is writable and its disk has room.",
            retryable: false,
            cause: error,
          });
    controller.abort(outputFailure);
  };
  process.stdout.on("error", onOutputError);
  process.stderr.on("error", onOutputError);
  // The error of a command's last write comes after main() returned 0; a failure keeps its own code.
  process.on("exit", (code) => {
    if (outputFailure === undefined || code !== EXIT_CODES.ok) return;
    if (outputFailure instanceof BoardyardError) process.stderr.write(describeError(outputFailure));
    process.exitCode = outputFailure.exitCode;
  });
  // An empty write's callback runs after those before it; the `error` event of a failed one follows within the tick.
  const flush = (stream: NodeJS.WriteStream) =>
    new Promise<void>((resolve) => stream.write("", () => setImmediate(resolve)));
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  main(process.argv.slice(2), {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (text) => process.stderr.write(text),
    flushed: async () => {
      await Promise.all([flush(process.stdout), flush(process.stderr)]);
    },
    env: process.env,
    cwd: process.cwd(),
    home: homedir(),
    platform: process.platform,
    signal: controller.signal,
    childStdio: "inherit",
    terminal: processTerminal(process.platform, process.env),
  }).then(
    (code) => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`by: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      process.exitCode = EXIT_CODES.error;
    },
  );
}
