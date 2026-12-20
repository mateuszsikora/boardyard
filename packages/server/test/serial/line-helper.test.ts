// The DTR/RTS helper (line-helper.ts): the real python3 helper on a pseudo-terminal, which takes no TIOCMSET, so
// every change is answered with the tty's error while the helper keeps serving; the protocol and its order through
// a stand-in interpreter; and a helper that cannot start.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, openSync, readSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { type LineHelper, startLineHelper } from "../../src/serial/line-helper.ts";
import { lineHelperStandIn as standIn } from "./line-helper-stand-in.ts";

const stops: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A pty kept open by a Python process; resolves to the slave's path. */
async function pty(): Promise<string> {
  const keeper = spawn("python3", [
    "-I",
    "-S",
    "-c",
    "import os, pty, sys; master, slave = pty.openpty(); print(os.ttyname(slave), flush=True); sys.stdin.read()",
  ]);
  const exited = once(keeper, "close");
  stops.push(async () => {
    keeper.stdin.end();
    await exited;
  });
  const [path] = await once(keeper.stdout, "data");
  return String(path).trim();
}

async function started(fd: number, python?: string): Promise<LineHelper> {
  const helper = await startLineHelper(fd, python === undefined ? {} : { python });
  stops.push(() => helper.close());
  return helper;
}

describe.skipIf(process.platform === "win32")("startLineHelper", () => {
  it("answers every change with the tty's error on a pty, keeps serving, and leaves the descriptor non-blocking", async () => {
    const fd = openSync(await pty(), constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK);
    stops.push(() => closeSync(fd));
    const helper = await started(fd);
    // A pty takes no modem lines: TIOCMSET fails, and the error says why.
    await expect(helper.set({ dtr: false, rts: false })).rejects.toThrow(/^TIOCMSET failed: \S/);
    await expect(helper.set({ dtr: true, rts: false })).rejects.toThrow(/^TIOCMSET failed: /);
    // An empty tty still answers at once.
    expect(() => readSync(fd, Buffer.alloc(16))).toThrow(expect.objectContaining({ code: "EAGAIN" }));
  });

  it("sends each change as `<dtr> <rts>` and answers them in order", async () => {
    const fd = openSync("/dev/null", constants.O_RDWR);
    stops.push(() => closeSync(fd));
    const stand = standIn("ok");
    const helper = await started(fd, stand.python);
    await Promise.all([
      helper.set({ dtr: false, rts: true }),
      helper.set({ dtr: true, rts: false }),
      helper.set({ dtr: false, rts: false }),
    ]);
    expect(stand.received()).toEqual(["0 1", "1 0", "0 0"]);
  });

  it("rejects a change the helper reports as failed", async () => {
    const fd = openSync("/dev/null", constants.O_RDWR);
    stops.push(() => closeSync(fd));
    const helper = await started(fd, standIn("error Input/output error").python);
    await expect(helper.set({ dtr: false, rts: false })).rejects.toThrow("TIOCMSET failed: Input/output error.");
  });

  it("rejects when the helper cannot start, and every change after its exit", async () => {
    const fd = openSync("/dev/null", constants.O_RDWR);
    stops.push(() => closeSync(fd));
    await expect(startLineHelper(fd, { python: "/nonexistent/python3" })).rejects.toThrow(/DTR\/RTS helper/);
    const helper = await started(fd, standIn("ok").python);
    expect(helper.running).toBe(true);
    await helper.close();
    expect(helper.running).toBe(false);
    await expect(helper.set({ dtr: false, rts: false })).rejects.toThrow(/DTR\/RTS helper exited/);
  });
});
