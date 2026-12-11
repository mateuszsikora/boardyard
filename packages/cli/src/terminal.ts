// The terminal of `by login` (docs/decisions/cli.md): whether it may ask anything, the questions on stderr, the
// Enter that opens the browser, and the browser itself (`open` on macOS, `xdg-open` on Linux, `cmd /c start` on
// Windows). Every other command asks nothing. Documented in docs/features/cli-technical.md.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Terminal } from "./context.ts";

/** The command that opens a URL in the default browser on `platform`. */
export function browserCommand(platform: NodeJS.Platform, url: string): { file: string; args: string[] } {
  if (platform === "darwin") return { file: "open", args: [url] };
  // `start` takes its first quoted argument as a window title, so an empty one comes first: an empty string, which
  // libuv quotes as `""`, where a literal `""` would reach cmd as `"\"\""` and leave the URL inside an open quote.
  if (platform === "win32") return { file: "cmd", args: ["/c", "start", "", url] };
  return { file: "xdg-open", args: [url] };
}

/**
 * True when a browser opened here shows on the user's screen: a Linux or BSD desktop has DISPLAY or WAYLAND_DISPLAY,
 * and a session over SSH has neither unless X is forwarded.
 */
export function hasDisplay(platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>): boolean {
  const graphical = env.DISPLAY !== undefined || env.WAYLAND_DISPLAY !== undefined;
  if (graphical) return true;
  if (env.SSH_CONNECTION !== undefined || env.SSH_TTY !== undefined) return false;
  return platform === "darwin" || platform === "win32";
}

/** The terminal of this process: stdin for answers and Enter, stderr for questions. */
export function processTerminal(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): Terminal {
  const interactive = process.stdin.isTTY === true && process.stderr.isTTY === true;
  const lines = (signal: AbortSignal) => {
    const reader = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    // In raw mode Ctrl+C reaches readline, not the process: pass it on, so it stops `by login` as anywhere else.
    reader.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
    const stop = () => reader.close();
    signal.addEventListener("abort", stop, { once: true });
    reader.once("close", () => {
      signal.removeEventListener("abort", stop);
      process.stdin.pause();
    });
    return reader;
  };
  return {
    interactive,
    display: hasDisplay(platform, env),
    ask: (question, signal) =>
      new Promise((resolve, reject) => {
        const reader = lines(signal);
        let answered = false;
        // Ctrl+C aborts the command; the end of input (Ctrl+D) is an empty answer, which takes the default.
        reader.once("close", () => {
          if (answered) return;
          if (signal.aborted) reject(signal.reason);
          else resolve("");
        });
        reader.question(question, (answer) => {
          answered = true;
          reader.close();
          resolve(answer.trim());
        });
      }),
    enter: (signal) =>
      new Promise((resolve) => {
        const reader = lines(signal);
        reader.once("line", () => {
          reader.close();
          resolve();
        });
      }),
    open: (url) =>
      new Promise((resolve) => {
        const { file, args } = browserCommand(platform, url);
        const child = spawn(file, args, { stdio: "ignore", detached: platform !== "win32" });
        child.once("error", () => resolve(false));
        child.once("exit", (code) => resolve(code === 0));
        child.unref();
      }),
  };
}

/** A terminal that is not one: nothing is asked, Enter never comes, and no browser opens. */
export const NO_TERMINAL: Terminal = {
  interactive: false,
  display: false,
  ask: () => Promise.reject(new Error("by asks nothing without a terminal")),
  enter: () => new Promise(() => {}),
  open: () => Promise.resolve(false),
};
