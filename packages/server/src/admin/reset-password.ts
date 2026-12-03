// `boardyard admin reset-password` (docs/spec.md, "First run"; plan U22, KTD23): sets the owner's password without
// email. Sent to the running server over the admin socket, which also closes the WebSockets of the sessions it
// signs out; with no server running, it writes the auth tables of the database directly, the one admin command
// allowed to. Documented in docs/features/admin-cli-user.md and docs/features/admin-cli-technical.md.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import {
  BoardyardError,
  getOperation,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PasswordSchema,
  type ResetPasswordResult,
} from "@boardyard/shared";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { resetOwnerPassword } from "../auth/better-auth.ts";
import { DATABASE_FILE, openSqlite } from "../db/client.ts";
import * as schema from "../db/schema.ts";

/** Reads one secret line: from a terminal without echo after showing `prompt`, else the next line of stdin. */
export type ReadSecret = (prompt: string) => Promise<string>;

/** What `reset-password` did: the server's answer, and whether it went to the database directly. */
export type ResetOutcome = ResetPasswordResult & { direct: boolean };

const usage = (message: string, hint: string) => new BoardyardError("invalid_request", { message, hint });

/** The answer to Ctrl-C or Ctrl-D at a password prompt: a usage error with no hint, since there is nothing to fix. */
export const cancelled = () => usage("Cancelled; nothing was changed.", "");

/**
 * Reads the new password: twice from a terminal (`interactive`), which must match, once from a pipe. Throws
 * `invalid_request` for a password Better Auth would refuse.
 */
export async function readNewPassword(read: ReadSecret, interactive: boolean): Promise<string> {
  const password = await read("New password: ");
  const checked = PasswordSchema.safeParse(password);
  if (!checked.success) {
    throw usage(
      `The password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters long.`,
      "Run boardyard admin reset-password again with a longer password.",
    );
  }
  if (interactive && (await read("Repeat it: ")) !== password) {
    throw usage("The two passwords differ; nothing was changed.", "Run boardyard admin reset-password again.");
  }
  return password;
}

/** Sets the password in `<dataDir>/boardyard.db` directly, for a server that is not running. */
export async function resetPasswordInDatabase(dataDir: string, password: string): Promise<ResetPasswordResult> {
  const path = join(dataDir, DATABASE_FILE);
  if (!existsSync(path)) {
    throw new BoardyardError("not_found", {
      message: `No boardyard database at ${path}.`,
      hint: "Check BOARDYARD_DATA_DIR; the server creates the database on its first start.",
    });
  }
  const sqlite = openSqlite(path);
  try {
    const table = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user'").get();
    if (table === undefined) {
      throw new BoardyardError("not_found", {
        message: "This database has no accounts yet.",
        hint: "Start the server once so it migrates the database, then create the account on the first-run screen.",
      });
    }
    return await resetOwnerPassword(drizzle(sqlite, { schema }), password, new Date());
  } finally {
    sqlite.close();
  }
}

/**
 * Runs the command: reads the password, asks the server on `socket`, and when no server answers there (the socket
 * is missing or refuses connections) writes the database in `dataDir` instead.
 */
export async function resetPassword(options: {
  socket: string;
  dataDir: string;
  read: ReadSecret;
  interactive: boolean;
  request: (path: string, body: unknown) => Promise<ResetPasswordResult>;
}): Promise<ResetOutcome> {
  const password = await readNewPassword(options.read, options.interactive);
  try {
    return { ...(await options.request(getOperation("resetPassword").path, { password })), direct: false };
  } catch (error) {
    // adminRequest marks a socket nobody answers on as a retryable server_unreachable; permission denied is not.
    if (!(error instanceof BoardyardError) || error.code !== "server_unreachable" || !error.retryable) throw error;
  }
  return { ...(await resetPasswordInDatabase(options.dataDir, password)), direct: true };
}

/** The text `reset-password` prints. */
export function formatReset(outcome: ResetOutcome): string {
  const sessions = `${outcome.sessionsEnded} ${outcome.sessionsEnded === 1 ? "session" : "sessions"}`;
  const where = outcome.direct ? " No server was running, so the database was changed directly." : "";
  return `Set a new password for ${outcome.email}; ${sessions} signed out.${where}\n`;
}

/**
 * Raw terminal input as lines, for a password typed without echo. Enter (`\r`, `\n` or `\r\n`) ends a line,
 * Backspace deletes, Ctrl-C and Ctrl-D cancel, and escape sequences (arrow keys and the like) and other control
 * characters are dropped. Lines beyond the one asked for are kept, so a pasted `password\npassword\n` answers both
 * prompts.
 */
export class TerminalLines {
  #typed = "";
  #escape: "none" | "start" | "csi" | "ss3" = "none";
  #afterCr = false;
  /** Finished lines, oldest first; null for a cancel. */
  readonly #ready: (string | null)[] = [];

  feed(text: string): void {
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0;
      const afterCr = this.#afterCr;
      this.#afterCr = false;
      if (this.#escape === "start") {
        this.#escape = char === "[" ? "csi" : char === "O" ? "ss3" : "none";
        continue;
      }
      if (this.#escape === "csi") {
        if (code >= 0x40 && code <= 0x7e) this.#escape = "none";
        continue;
      }
      if (this.#escape === "ss3") {
        this.#escape = "none";
        continue;
      }
      if (char === "\n" && afterCr) continue;
      if (char === "\r" || char === "\n") {
        this.#ready.push(this.#typed);
        this.#typed = "";
        this.#afterCr = char === "\r";
      } else if (char === "\u0003" || char === "\u0004") {
        this.#ready.push(null);
        this.#typed = "";
      } else if (char === "\u001b") this.#escape = "start";
      else if (char === "\u007f" || char === "\b") this.#typed = [...this.#typed].slice(0, -1).join("");
      else if (code >= 0x20) this.#typed += char;
    }
  }

  /** The next finished line, null for a cancel, or undefined while none is finished. */
  next(): string | null | undefined {
    return this.#ready.length === 0 ? undefined : this.#ready.shift();
  }
}

/**
 * The ReadSecret of `boardyard admin`: on a terminal, a prompt on stderr and a line typed without echo (Ctrl-C or
 * Ctrl-D aborts; TerminalLines); otherwise the next line of stdin. `close` releases stdin afterwards.
 */
export function stdinSecretReader(
  stdin: NodeJS.ReadStream,
  stderr: NodeJS.WriteStream,
): { read: ReadSecret; interactive: boolean; close: () => void } {
  if (stdin.isTTY) {
    const lines = new TerminalLines();
    // Keeps a character whose bytes a chunk splits until the rest arrives, instead of decoding it as U+FFFD.
    const decoder = new StringDecoder("utf8");
    const read: ReadSecret = (prompt) =>
      new Promise((resolve, reject) => {
        stderr.write(prompt);
        let listening = false;
        const settle = (): boolean => {
          const line = lines.next();
          if (line === undefined) return false;
          if (listening) {
            stdin.off("data", onData);
            stdin.setRawMode(false);
            stdin.pause();
          }
          stderr.write("\n");
          if (line === null) reject(cancelled());
          else resolve(line);
          return true;
        };
        const onData = (chunk: Buffer) => {
          lines.feed(decoder.write(chunk));
          settle();
        };
        if (settle()) return;
        listening = true;
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("data", onData);
      });
    return { read, interactive: true, close: () => stdin.pause() };
  }
  const lines = createInterface({ input: stdin, terminal: false });
  const iterator = lines[Symbol.asyncIterator]();
  const read: ReadSecret = async () => {
    const next = await iterator.next();
    if (next.done === true) {
      throw usage("No password on stdin.", "Pipe the new password in, or run the command in a terminal.");
    }
    return next.value;
  };
  return { read, interactive: false, close: () => lines.close() };
}
