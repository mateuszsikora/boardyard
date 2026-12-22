// The USB reset from the host (usb-reset.ts): the outcome of each answer of its script through a stand-in interpreter,
// and the real python3 script on ttys that are no USB device, which it must leave alone, and without a usbfs node. The reset itself was checked
// on the farm (docs/guides/hardware-checklist.md).

import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { usbfsNode, usbReset } from "../../src/devices/usb-reset.ts";
import { tempDir } from "../db/helpers.ts";
import { MemoryLogger } from "../helpers.ts";

const DEVICE = { tty: "/dev/ttyACM5", busnum: 1, devnum: 11 };

/** An interpreter that keeps its last two arguments (the script's) and runs `body`, which has the script in `$script`. */
function standIn(body: string) {
  const dir = tempDir("boardyard-usb-reset-");
  const python = join(dir, "python3");
  const args = join(dir, "args");
  writeFileSync(python, `#!/bin/sh\nscript=$4\nshift 4\necho "$@" > ${JSON.stringify(args)}\n${body}\n`);
  chmodSync(python, 0o755);
  return { python, args: () => (existsSync(args) ? readFileSync(args, "utf8").trim() : null) };
}

describe.skipIf(process.platform === "win32")("usbReset", () => {
  it("names the usbfs node by bus and device number", () => {
    expect(usbfsNode({ busnum: 1, devnum: 11 })).toBe("/dev/bus/usb/001/011");
    expect(usbfsNode({ busnum: 12, devnum: 127 })).toBe("/dev/bus/usb/012/127");
  });

  it("turns the script's answer into an outcome, and logs a reset and a failure", async () => {
    const cases = [
      ["left", "left", "stopped answering and was reset from the host: it enumerates again"],
      ["reset", "reset", "stopped answering and was reset from the host: it is the same device"],
      ["answers", "unchanged", null],
      ["gone", "unchanged", null],
      ["error Operation not permitted", "unchanged", "could not be checked or reset: Operation not permitted"],
    ] as const;
    for (const [answer, outcome, logged] of cases) {
      const logger = new MemoryLogger();
      const { python, args } = standIn(`echo "${answer}"`);
      expect(await usbReset({ python, logger })(DEVICE)).toBe(outcome);
      expect(args()).toBe("/dev/ttyACM5 /dev/bus/usb/001/011");
      expect(logger.lines.map((line) => line.message)).toEqual(
        logged === null ? [] : [`USB device /dev/bus/usb/001/011 (/dev/ttyACM5) ${logged}`],
      );
    }
  });

  it("leaves the device alone when python3 is missing, fails, hangs or is cancelled", async () => {
    const logger = new MemoryLogger();
    expect(await usbReset({ python: "/nonexistent/python3", logger })(DEVICE)).toBe("unchanged");
    expect(await usbReset({ python: standIn("exit 3").python, logger })(DEVICE)).toBe("unchanged");
    expect(await usbReset({ python: standIn("exec sleep 30").python, logger, timeoutMs: 200 })(DEVICE)).toBe(
      "unchanged",
    );
    expect(logger.lines.map((line) => line.message.replace(/^.*reset: /, ""))).toEqual([
      expect.stringContaining("did not start"),
      expect.stringMatching(/exited \(code 3\)$/),
      "no answer within 0.2 s",
    ]);
    const cancel = new AbortController();
    const waiting = usbReset({ python: standIn("exec sleep 30").python, logger })(DEVICE, cancel.signal);
    cancel.abort();
    expect(await waiting).toBe("unchanged");
    expect(await usbReset({ python: standIn("echo left").python, logger })(DEVICE, cancel.signal)).toBe("unchanged");
    expect(logger.lines).toHaveLength(3);
  });

  it("resets nothing for a tty that is gone or is no USB device, with the real python3", async () => {
    const logger = new MemoryLogger();
    const reset = usbReset({ logger });
    // No such bus or device number either, so the script could reset nothing by mistake.
    const nowhere = { busnum: 999, devnum: 999 };
    expect(await reset({ tty: "/dev/ttyBOARDYARD", ...nowhere })).toBe("unchanged");
    expect(logger.lines).toEqual([]);
    const file = join(tempDir("boardyard-usb-reset-"), "file");
    writeFileSync(file, "");
    expect(await reset({ tty: file, ...nowhere })).toBe("unchanged");
    expect(logger.lines[0]?.message).toMatch(/could not be checked or reset: \S/);
  });

  it("says that the usbfs node cannot be opened instead of reporting a reset, with the real python3", async () => {
    // As in a container without /dev/bus/usb: the tty is there and refuses the lines, the node does not exist.
    const refusing = (then: string) => {
      const { python } = standIn(
        `exec python3 -I -S -c "import errno, fcntl, os
def refuse(*args):
    ${then}
    raise OSError(errno.EPIPE, os.strerror(errno.EPIPE))
fcntl.ioctl = refuse
$script" "$@"`,
      );
      return python;
    };
    const file = join(tempDir("boardyard-usb-reset-"), "file");
    writeFileSync(file, "");
    const device = { tty: file, busnum: 999, devnum: 999 };
    const logger = new MemoryLogger();
    expect(await usbReset({ python: refusing("pass"), logger })(device)).toBe("unchanged");
    expect(logger.lines.map((line) => line.message)).toEqual([
      `USB device /dev/bus/usb/999/999 (${file}) could not be checked or reset: ` +
        "cannot open /dev/bus/usb/999/999: No such file or directory",
    ]);
    // A device that left between the check and the reset took its tty along: there is nothing to report.
    expect(await usbReset({ python: refusing(`os.unlink('${file}')`), logger })(device)).toBe("unchanged");
    expect(logger.lines).toHaveLength(1);
  });
});
