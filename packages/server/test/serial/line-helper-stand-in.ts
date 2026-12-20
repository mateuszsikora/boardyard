// A stand-in for the python3 of the DTR/RTS helper (src/serial/line-helper.ts), for tests on ttys that take no
// modem lines: a Python script that ignores the helper's arguments, makes the shared descriptor non-blocking again
// as the helper does (spawning can clear O_NONBLOCK, and the tty reader thread would then wait in read()), answers
// `ready`, then `answer` to every line, and keeps the lines it got and the process ID of every start. With
// `failStart`, it exits 300 ms after it started, without `ready`.

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type StandIn = {
  /** The executable to pass as `python`. */
  python: string;
  /** The `<dtr> <rts>` lines it received, in order. */
  received(): string[];
  /** The process ID of its last start. */
  pid(): number;
  /** How many times it started. */
  starts(): number;
};

export function lineHelperStandIn(answer = "ok", options: { failStart?: boolean } = {}): StandIn {
  const dir = mkdtempSync(join(tmpdir(), "line-helper-"));
  const log = join(dir, "lines");
  const pidFile = join(dir, "pid");
  writeFileSync(log, "");
  writeFileSync(pidFile, "");
  const python = join(dir, "python3");
  writeFileSync(
    python,
    [
      "#!/usr/bin/env python3",
      "import os, sys",
      "os.set_blocking(3, False)",
      `open(${JSON.stringify(pidFile)}, "a").write(str(os.getpid()) + "\\n")`,
      ...(options.failStart ? ["import time", "time.sleep(0.3)", "sys.exit(1)"] : []),
      'print("ready", flush=True)',
      "for line in sys.stdin:",
      `    open(${JSON.stringify(log)}, "a").write(line)`,
      `    print(${JSON.stringify(answer)}, flush=True)`,
      "",
    ].join("\n"),
  );
  chmodSync(python, 0o755);
  return {
    python,
    received: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    pid: () => Number(readFileSync(pidFile, "utf8").split("\n").filter(Boolean).at(-1)),
    starts: () => readFileSync(pidFile, "utf8").split("\n").filter(Boolean).length,
  };
}
