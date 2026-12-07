// What every `by` command gets (plan U17): the client, the output, and the signal that Ctrl+C or SIGTERM aborts;
// a command that needs no server gets only the output, the signal and the directories.
// Documented in docs/features/cli-technical.md.

import type { Client } from "./client.ts";
import type { Output } from "./output.ts";

export type Context = {
  client: Client;
  out: Output;
  /** Aborted with an Interrupted on SIGINT or SIGTERM. */
  signal: AbortSignal;
  /** The working directory, for relative paths. */
  cwd: string;
  /** The longest pause between two ticket heartbeats, in milliseconds. */
  heartbeatCapMs: number;
  /** How long each request that gives a lease or ticket back may take, in milliseconds (CLEANUP_TIMEOUT_MS). */
  cleanupTimeoutMs: number;
  /**
   * How `by exec` connects its command's stdout and stderr: `inherit` hands them the terminal (the `by` bin);
   * `pipe` writes them through `out`, for tests that run main() in-process.
   */
  childStdio: "inherit" | "pipe";
  /** Replaces the reconnect pauses and the first-connect wait of tunnels (ws-pipe.ts), for tests. */
  tunnel?: { delays?: readonly number[]; firstConnectMs?: number };
};

/** How long a release or ticket cancel may take once the command is ending (after Ctrl+C too). */
export const CLEANUP_TIMEOUT_MS = 10_000;

/** The reason of the context's signal on SIGINT or SIGTERM. */
export class Interrupted extends Error {
  override readonly name = "Interrupted";
  readonly signal: "SIGINT" | "SIGTERM";

  constructor(signal: "SIGINT" | "SIGTERM") {
    super(`interrupted by ${signal}`);
    this.signal = signal;
  }

  /** The shell's exit code for the signal: 130 for SIGINT, 143 for SIGTERM. */
  get exitCode(): number {
    return this.signal === "SIGINT" ? 130 : 143;
  }
}

/** The global flags every command takes. */
export type Globals = {
  json?: boolean | undefined;
  token?: string | undefined;
  server?: string | undefined;
  help?: boolean | undefined;
};

/** What a command that needs no server gets (`guide`, `skill`). */
export type LocalContext = {
  out: Output;
  /** Aborted with an Interrupted on SIGINT or SIGTERM. */
  signal: AbortSignal;
  /** The working directory, for relative paths. */
  cwd: string;
  /** The user's home directory. */
  home: string;
};

/**
 * A command whose arguments were parsed: `run` once the client exists and the version is checked, or `local` for a
 * command that needs no server, which then runs without the server address, the token and the version check.
 */
export type Prepared =
  | { globals: Globals; run: (ctx: Context) => Promise<number> }
  | { globals: Globals; local: (ctx: LocalContext) => Promise<number> };

export type Command = {
  name: string;
  /** One line for `by --help`. */
  summary: string;
  /** The text of `by <name> --help`, without the global options. */
  help: string;
  /** Parses the arguments; throws a usage error (exit 2) before anything is sent. */
  parse: (args: readonly string[]) => Prepared;
};
