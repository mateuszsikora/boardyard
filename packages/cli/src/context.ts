// What every `by` command gets (plan U17): the client, the output, and the signal that Ctrl+C, SIGTERM or a
// closed stdout or stderr aborts; a command that needs no server gets only the output, the signal and the
// directories, and `by login` and `by logout`, which choose the server and token themselves, get what they need to
// make their own client.
// Documented in docs/features/cli-technical.md.

import type { Client } from "./client.ts";
import type { TokenSource } from "./config.ts";
import type { Output } from "./output.ts";

export type Context = {
  client: Client;
  out: Output;
  /** Aborted with an Interrupted on SIGINT, SIGTERM or a closed stdout or stderr, a BoardyardError on another failed write. */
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
  /** Replaces Date.now as the time a duration given to `acquire --until` counts from, for tests. */
  now?: () => number;
};

/** How long a release or ticket cancel may take once the command is ending (after Ctrl+C too). */
export const CLEANUP_TIMEOUT_MS = 10_000;

/**
 * What interrupts a command: a signal, or `SIGPIPE` when the reader of `by`'s stdout or stderr went away. Node.js
 * ignores the real SIGPIPE, so the bin makes that one from the failed write.
 */
export const INTERRUPTS = ["SIGINT", "SIGTERM", "SIGPIPE"] as const;
export type InterruptSignal = (typeof INTERRUPTS)[number];

/** The reason of the context's signal on SIGINT, SIGTERM or a closed stdout or stderr (SIGPIPE). */
export class Interrupted extends Error {
  override readonly name = "Interrupted";
  readonly signal: InterruptSignal;

  constructor(signal: InterruptSignal) {
    super(`interrupted by ${signal}`);
    this.signal = signal;
  }

  /** The shell's exit code for the signal: 130 for SIGINT, 143 for SIGTERM, 141 for SIGPIPE. */
  get exitCode(): number {
    return { SIGINT: 130, SIGTERM: 143, SIGPIPE: 141 }[this.signal];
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
  /** Aborted with an Interrupted on SIGINT, SIGTERM or a closed stdout or stderr, a BoardyardError on another failed write. */
  signal: AbortSignal;
  /** The working directory, for relative paths. */
  cwd: string;
  /** The user's home directory. */
  home: string;
};

/** What `by login` uses of the terminal; tests pass their own. */
export type Terminal = {
  /** True when stdin and stderr are a terminal: only then may `by login` ask anything (docs/decisions/cli.md). */
  interactive: boolean;
  /** True when a browser opened here would show on the user's screen: not over SSH without a display. */
  display: boolean;
  /** Writes `question` on stderr and resolves with the line typed, trimmed. */
  ask: (question: string, signal: AbortSignal) => Promise<string>;
  /** Resolves when Enter is pressed; never settles while `signal` is not aborted otherwise. */
  enter: (signal: AbortSignal) => Promise<void>;
  /** Opens `url` in the default browser; false when that failed. */
  open: (url: string) => Promise<boolean>;
};

/** What `by login` and `by logout` get: no client, since they choose the server and token themselves. */
export type AccountContext = LocalContext & {
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  /** This machine's host name, sent with a sign-in so the owner sees where it comes from. */
  hostname: string;
  /** This client's version. */
  version: string;
  /** A client of `server` that sends `token`, when not null, as Bearer. */
  client: (server: URL, token: string | null, tokenSource?: TokenSource | null) => Client;
  terminal: Terminal;
  /** Multiplies the server's poll interval; 1 but in tests. */
  pollScale: number;
};

/**
 * A command whose arguments were parsed: `run` once the client exists and the version is checked; `local` for a
 * command that needs no server, which then runs without the server address, the token and the version check; or
 * `account` for `by login` and `by logout`, which find the server and token and check the version themselves.
 */
export type Prepared =
  | { globals: Globals; run: (ctx: Context) => Promise<number> }
  | { globals: Globals; local: (ctx: LocalContext) => Promise<number> }
  | { globals: Globals; account: (ctx: AccountContext) => Promise<number> };

export type Command = {
  name: string;
  /** One line for `by --help`. */
  summary: string;
  /** The text of `by <name> --help`, without the global options. */
  help: string;
  /** Parses the arguments; throws a usage error (exit 2) before anything is sent. */
  parse: (args: readonly string[]) => Prepared;
};
