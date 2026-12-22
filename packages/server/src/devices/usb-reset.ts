// Resets from the host a USB device that stopped answering (#194). Firmware with its own USB stack can take the chip's
// USB port over from the USB-Serial/JTAG controller without the host seeing a disconnect: the kernel then keeps the
// old device and its tty, and every transfer to it fails. A reset of the device (`USBDEVFS_RESET` on its usbfs node)
// makes the host read its descriptors again, find another device there, and enumerate it. Node has no `ioctl`, so a
// short `python3` run does it, which first makes sure that the device does not answer: a reset takes the tty of a
// healthy device off the bus too. Documented in docs/features/boards-technical.md.

import { spawn } from "node:child_process";
import type { Logger } from "../log.ts";
import type { SerialDevice } from "./topology.ts";

/**
 * How long one check and reset may take. On a Raspberry Pi 4 the check of a device that answers took 0.2 s, the check
 * and reset of an ESP32-S3 that did not 3.3 s; the kernel gives each transfer that gets no answer at all 5 s.
 */
export const USB_RESET_TIMEOUT_MS = 20_000;

/**
 * What became of the device: `left`, it was reset and another device takes its place (or none); `reset`, it was reset
 * and is the same device, with the same device number and, as a rule, the same tty name, which was away for about 0.3 s;
 * `unchanged`, it was not reset, because it answers or is gone already, or because the reset failed.
 */
export type UsbResetOutcome = "left" | "reset" | "unchanged";

/** Resets the USB device behind a tty from the host when it does not answer. Never rejects. */
export type UsbReset = (
  device: Pick<SerialDevice, "tty" | "busnum" | "devnum">,
  signal?: AbortSignal,
) => Promise<UsbResetOutcome>;

/** The usbfs node of a device: `/dev/bus/usb/001/011`. */
export function usbfsNode(device: Pick<SerialDevice, "busnum" | "devnum">): string {
  const part = (value: number) => String(value).padStart(3, "0");
  return `/dev/bus/usb/${part(device.busnum)}/${part(device.devnum)}`;
}

// Arguments: the tty, then the usbfs node. The check releases DTR and RTS, which restarts nothing on USB-Serial/JTAG;
// cdc_acm passes the device's error on. 0x5514 is USBDEVFS_RESET, _IO('U', 20). The kernel answers it with ENODEV when
// the descriptors changed: the device then leaves and enumerates as what it is now. A node that cannot be opened (no
// /dev/bus/usb in the container, no write access) means that nothing was reset, unless the tty went meanwhile too.
// The answer is one line: `answers`, `gone`, `left`, `reset` or `error <why>`.
const SCRIPT = `
import errno, fcntl, os, struct, sys, termios
GONE = (errno.ENOENT, errno.ENODEV, errno.ENXIO)
SILENT = (errno.EPIPE, errno.EIO, errno.EPROTO, errno.EILSEQ, errno.ETIMEDOUT)
def check(tty):
    try:
        fd = os.open(tty, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            bits = struct.unpack("i", fcntl.ioctl(fd, termios.TIOCMGET, bytes(4)))[0]
            bits &= ~(termios.TIOCM_DTR | termios.TIOCM_RTS)
            fcntl.ioctl(fd, termios.TIOCMSET, struct.pack("i", bits))
        finally:
            os.close(fd)
    except OSError as error:
        if error.errno in GONE:
            return "gone"
        return None if error.errno in SILENT else "error " + error.strerror
    return "answers"
def reset(tty, node):
    try:
        fd = os.open(node, os.O_WRONLY)
    except OSError as error:
        return "error cannot open " + node + ": " + error.strerror if os.path.exists(tty) else "gone"
    try:
        fcntl.ioctl(fd, 0x5514)
    except OSError as error:
        return "left" if error.errno == errno.ENODEV else "error " + error.strerror
    finally:
        os.close(fd)
    return "reset"
print(check(sys.argv[1]) or reset(sys.argv[1], sys.argv[2]), flush=True)
`;

export type UsbResetOptions = {
  logger?: Logger;
  /** The Python interpreter; default `python3` on `PATH`. Tests give a stand-in. */
  python?: string;
  /** Default USB_RESET_TIMEOUT_MS. */
  timeoutMs?: number;
};

/** The UsbReset that `boardyard serve` uses; it needs write access to the usbfs nodes. */
export function usbReset(options: UsbResetOptions = {}): UsbReset {
  const { logger, python = "python3", timeoutMs = USB_RESET_TIMEOUT_MS } = options;
  return async (device, signal) => {
    const node = usbfsNode(device);
    const answer = await run(python, [device.tty, node], timeoutMs, signal);
    switch (answer) {
      case "left":
      case "reset":
        logger?.warn(
          `USB device ${node} (${device.tty}) stopped answering and was reset from the host: ` +
            (answer === "left" ? "it enumerates again" : "it is the same device"),
        );
        return answer;
      case "answers":
      case "gone":
        return "unchanged";
      default:
        if (!signal?.aborted) {
          logger?.warn(`USB device ${node} (${device.tty}) could not be checked or reset: ${answer}`);
        }
        return "unchanged";
    }
  };
}

/** Runs the script and resolves with its line, or with why there is none; it never rejects. */
function run(python: string, args: string[], timeoutMs: number, signal: AbortSignal | undefined): Promise<string> {
  if (signal?.aborted) return Promise.resolve("cancelled");
  return new Promise((resolve) => {
    const child = spawn(python, ["-I", "-S", "-c", SCRIPT, ...args], { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    // A process inside the kernel's reset does not die before the reset ends: it is killed, but not waited for.
    const finish = (answer: string) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(answer);
    };
    const stop = (why: string) => {
      child.kill("SIGKILL");
      child.unref();
      child.stdout.destroy();
      finish(why);
    };
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop(`no answer within ${timeoutMs / 1000} s`), timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(`${python} did not start: ${error.message}`));
    child.on("close", (code, killed) =>
      finish(output.trim().replace(/^error /, "") || `${python} exited (${killed ?? `code ${code}`})`),
    );
  });
}
