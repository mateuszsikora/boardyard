// `by exec` (plan U18, R23, KTD10, AE7): lease a board, open a local tunnel to it, run a command with the tunnel's
// URL in BY_PORT, renew the lease while the command runs, and release the lease on every way out, Ctrl+C and
// SIGTERM included. Exits with the command's own code. Documented in docs/features/cli-user.md.

import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:os";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { BoardyardError, ErrorDetailSchema, type Lease, LeaseSchema } from "@boardyard/shared";
import { z } from "zod";
import { leaseWish, parseCommand, SELECTOR_HELP, SELECTOR_OPTIONS, usage } from "../args.ts";
import { type Command, type Context, Interrupted } from "../context.ts";
import { acquire, describeLease, releaseLease } from "../lease.ts";
import { openTunnel, type Tunnel } from "../tunnel/local-listener.ts";
import { portFlag } from "./attach.ts";

const HELP = `Usage: by exec [selector] [--port PORT] [--json] -- COMMAND [ARGS...]

Lease a board, open a local RFC2217 port for it as by attach does, run COMMAND, and release the lease when
COMMAND ends, also on Ctrl+C and SIGTERM (which are passed on to COMMAND). While COMMAND runs, by renews the
lease, so a long build or a silent test keeps the board. by exits with COMMAND's exit code.

COMMAND gets the port's URL, rfc2217://localhost:<port>, in BY_PORT, the lease ID in BY_LEASE and the board
ID in BY_BOARD. $BY_PORT, $BY_LEASE and $BY_BOARD (or \${BY_PORT} …) in ARGS are replaced too; quote them so
that your shell leaves them to by:
  by exec --chip esp32 -- esptool --port '$BY_PORT' chip-id

  --port PORT         Listen on this port instead of a free one.

${SELECTOR_HELP}`;

/** What `by exec --json` prints when it ends: one object, also when the command could not run or was interrupted. */
export const ExecResultSchema = z.object({
  lease: LeaseSchema.describe("The lease as granted."),
  boardId: z.string(),
  url: z.string().nullable().describe("The tunnel's URL; null when it could not be opened."),
  command: z
    .array(z.string())
    .describe(
      "The command as it was to be run, with $BY_PORT and the others replaced; exitCode and signal say whether it ran.",
    ),
  exitCode: z.int().nullable().describe("The command's exit code; null when it did not exit by itself."),
  signal: z.string().nullable().describe("The signal that ended the command, e.g. SIGTERM."),
  released: z
    .boolean()
    .describe(
      "True when the lease has ended released, by this release or an earlier one; false when the release failed (noted on stderr) or the lease had ended for another reason.",
    ),
  error: ErrorDetailSchema.nullable().describe("Why by stopped the command, or why it could not run."),
  interrupted: z.enum(["SIGINT", "SIGTERM"]).nullable(),
});
export type ExecResult = z.infer<typeof ExecResultSchema>;

/** The variables `by exec` sets for its command, and replaces in its arguments. */
type Variables = { BY_PORT: string; BY_LEASE: string; BY_BOARD: string };

/** `args` with `$NAME` and `${NAME}` of each variable replaced by its value. */
export function substitute(args: readonly string[], variables: Variables): string[] {
  return args.map((arg) =>
    arg.replace(/\$(?:\{(BY_PORT|BY_LEASE|BY_BOARD)\}|(BY_PORT|BY_LEASE|BY_BOARD)(?![A-Za-z0-9_]))/g, (_, a, b) => {
      return variables[(a ?? b) as keyof Variables];
    }),
  );
}

/** The shell's exit code for a process a signal ended: 128 plus the signal's number. */
function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + (constants.signals[signal] ?? 0);
}

/** A duration as the last note of `by exec` gives it: `14s`, `2m14s`, `1h2m14s`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h${minutes}m${seconds}s`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

/**
 * The last note of `by exec` after a release: the lease, its board, how long it was held and how the command
 * ended, so that the stderr of parallel sessions interleaved in one log can be read line by line, e.g.
 * `Released lease l-… (c6-a1b2c3) after 2m14s; esptool exited 0.`
 */
export function releasedNote(
  leaseId: string,
  boardId: string,
  heldMs: number,
  command: readonly string[],
  exitCode: number | null,
  signal: string | null,
): string {
  const name = basename(command[0] ?? "command");
  const outcome = exitCode !== null ? `exited ${exitCode}` : signal !== null ? `was ended by ${signal}` : "did not run";
  return `Released lease ${leaseId} (${boardId}) after ${formatElapsed(heldMs)}; ${name} ${outcome}.`;
}

/** A failure as `by exec` reports it: an Interrupted or a BoardyardError as they are, anything else as a bug. */
function asReported(error: unknown): Interrupted | BoardyardError {
  if (error instanceof Interrupted || error instanceof BoardyardError) return error;
  return new BoardyardError("internal_error", {
    message: `by exec failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
    hint: "This is a bug in by; the lease was released.",
    retryable: false,
    cause: error,
  });
}

type Outcome = { code: number | null; signal: NodeJS.Signals | null; failure?: Interrupted | BoardyardError };

/**
 * Renews the lease while the command runs (plan KTD10): every third of its idle timeout, at most
 * `ctx.heartbeatCapMs` apart. Calls `onEnded` when the server says the lease has ended; other failures are noted
 * once and retried.
 */
function keepRenewed(ctx: Context, lease: Lease, onEnded: (error: BoardyardError) => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let warned = false;
  const schedule = (idleTimeout: number | null) => {
    if (stopped || idleTimeout === null) return;
    timer = setTimeout(renew, Math.min(ctx.heartbeatCapMs, (idleTimeout * 1000) / 3));
  };
  const renew = async () => {
    let idleTimeout = lease.idleTimeout;
    try {
      const renewed = await ctx.client.call("renewLease", LeaseSchema, { params: { id: lease.id }, json: {} });
      idleTimeout = renewed.idleTimeout;
      if (warned) ctx.out.note(`Lease ${lease.id} renewed again.`);
      warned = false;
    } catch (error) {
      if (stopped || ctx.signal.aborted) return;
      if (error instanceof BoardyardError && error.code === "lease_ended") return onEnded(error);
      if (!warned) ctx.out.note(`Could not renew lease ${lease.id}: ${(error as Error).message} Trying again.`);
      warned = true;
    }
    schedule(idleTimeout);
  };
  schedule(lease.idleTimeout);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * Runs the command until it exits. Ctrl+C and SIGTERM are passed on to it; when the lease ends it gets SIGTERM.
 * Either way it is killed when it has not exited `ctx.cleanupTimeoutMs` later.
 */
async function runChild(
  ctx: Context,
  lease: Lease,
  tunnel: Tunnel,
  argv: readonly string[],
  variables: Variables,
  onInterrupt: () => void,
): Promise<Outcome> {
  const [file, ...rest] = argv as [string, ...string[]];
  // Ctrl+C between the lease and here: the command must not start, e.g. open the port and reset the board.
  if (ctx.signal.aborted) {
    const reason = ctx.signal.reason;
    onInterrupt();
    return { code: null, signal: null, failure: reason instanceof Interrupted ? reason : new Interrupted("SIGTERM") };
  }
  const child: ChildProcess = spawn(file, rest, {
    cwd: ctx.cwd,
    env: { ...process.env, ...variables },
    stdio:
      ctx.childStdio === "inherit" ? ["inherit", ctx.out.json ? 2 : "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
  });
  for (const [stream, from] of [
    [child.stdout, "stdout"],
    [child.stderr, "stderr"],
  ] as const) {
    const decoder = new StringDecoder("utf8");
    stream?.on("data", (chunk: Buffer) => ctx.out.child(from, decoder.write(chunk)));
    stream?.on("end", () => ctx.out.child(from, decoder.end()));
  }
  const exited = new Promise<Outcome>((resolve) => {
    child.once("error", (error) =>
      resolve({
        code: null,
        signal: null,
        failure: new BoardyardError("invalid_request", {
          message: `Cannot run ${file}: ${error.message}.`,
          hint: "Check the command after --; it runs without a shell, so give a shell explicitly (sh -c '…') for pipes and variables.",
        }),
      }),
    );
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  let failure: Interrupted | BoardyardError | undefined;
  let killer: NodeJS.Timeout | undefined;
  const stop = (signal: NodeJS.Signals, why: Interrupted | BoardyardError) => {
    if (failure !== undefined) return;
    failure = why;
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    killer = setTimeout(() => child.kill("SIGKILL"), ctx.cleanupTimeoutMs);
  };
  const onAbort = () => {
    const reason = ctx.signal.reason;
    const interrupted = reason instanceof Interrupted ? reason : new Interrupted("SIGTERM");
    onInterrupt();
    stop(interrupted.signal, interrupted);
  };
  const onEnded = (error: BoardyardError) => {
    if (failure !== undefined) return;
    ctx.out.note(`${error.message}${error.reason === undefined ? "" : ` (${error.reason})`} Stopping ${file}.`);
    stop("SIGTERM", error);
  };
  const stopRenewing = keepRenewed(ctx, lease, onEnded);
  void tunnel.ended.then(onEnded);
  if (ctx.signal.aborted) onAbort();
  else ctx.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const outcome = await exited;
    const why = failure ?? outcome.failure;
    return why === undefined ? outcome : { ...outcome, failure: why };
  } finally {
    clearTimeout(killer);
    stopRenewing();
    ctx.signal.removeEventListener("abort", onAbort);
  }
}

async function exec(ctx: Context, argv: readonly string[], wish: ReturnType<typeof leaseWish>, port?: number) {
  const lease = await acquire(ctx, wish);
  ctx.out.note(describeLease(lease));
  const leasedAt = Date.now();
  const boardId = lease.items[0]?.board.id ?? "";
  const result: ExecResult = {
    lease,
    boardId,
    url: null,
    command: [...argv],
    exitCode: null,
    signal: null,
    released: false,
    error: null,
    interrupted: null,
  };
  // One release, which Ctrl+C starts at once while the command is still being stopped.
  let releasing: Promise<void> | undefined;
  let releaseError: BoardyardError | Interrupted | undefined;
  let releasedAt: number | undefined;
  const release = () => {
    releasing ??= releaseLease(ctx, lease.id).then(
      () => {
        result.released = true;
        releasedAt = Date.now();
      },
      (error: unknown) => {
        // A lease that ended for another reason is reported by its own error, not as a failed release.
        if (!(error instanceof BoardyardError && error.code === "lease_ended")) {
          ctx.out.note(`Could not release lease ${lease.id}: ${(error as Error).message}`);
        }
        releaseError = asReported(error);
      },
    );
    return releasing;
  };
  let failure: Interrupted | BoardyardError | undefined;
  let tunnel: Tunnel | undefined;
  try {
    tunnel = await openTunnel({
      client: ctx.client,
      leaseId: lease.id,
      label: boardId,
      ...(port === undefined ? {} : { port }),
      onNotice: (text) => ctx.out.note(text),
      ...(ctx.tunnel === undefined ? {} : { pipe: ctx.tunnel }),
    });
    result.url = tunnel.url;
    const variables: Variables = { BY_PORT: tunnel.url, BY_LEASE: lease.id, BY_BOARD: boardId };
    const command = substitute(argv, variables);
    result.command = command;
    ctx.out.note(`Tunnel to ${boardId} at ${tunnel.url}; running ${command.join(" ")}`);
    const outcome = await runChild(ctx, lease, tunnel, command, variables, () => void release());
    result.exitCode = outcome.code;
    result.signal = outcome.signal;
    failure = outcome.failure;
  } catch (error) {
    failure = asReported(error);
  }
  await tunnel?.close();
  // Released on every way out, before the command ends: after an error, and after Ctrl+C, whose signal this does
  // not use.
  await release();
  // Noted once the command has ended, also after a Ctrl+C released the lease while the command was stopping, so
  // that the note can say how it ended.
  if (releasedAt !== undefined) {
    ctx.out.note(
      releasedNote(lease.id, boardId, releasedAt - leasedAt, result.command, result.exitCode, result.signal),
    );
  }
  if (releaseError !== undefined && failure === undefined && result.exitCode === 0) failure = releaseError;
  if (failure instanceof Interrupted) result.interrupted = failure.signal;
  else if (failure !== undefined) result.error = failure.toBody().error;
  ctx.out.result(result, () => "");
  if (failure !== undefined) throw failure;
  if (result.signal !== null) return signalExitCode(result.signal as NodeJS.Signals);
  return result.exitCode ?? 0;
}

export const execCommand: Command = {
  name: "exec",
  summary: "Acquire, open a tunnel, run a command with $BY_PORT, and release.",
  help: HELP,
  parse(args) {
    const end = args.indexOf("--");
    if (end === -1 || end === args.length - 1) {
      throw usage("by exec needs a command after --, e.g. by exec --chip esp32 -- esptool --port '$BY_PORT' chip-id.");
    }
    const parsed = parseCommand(args.slice(0, end), { ...SELECTOR_OPTIONS, port: { type: "string" } });
    if (parsed.positionals.length > 0) {
      throw usage(`by exec takes the command after --, not ${parsed.positionals[0]} before it.`);
    }
    const wish = leaseWish(parsed.values);
    const port = portFlag(parsed.values.port);
    const argv = args.slice(end + 1);
    return { globals: parsed.values, run: (ctx) => exec(ctx, argv, wish, port) };
  },
};
