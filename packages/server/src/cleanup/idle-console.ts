// The idle firmware's console as the server talks to it (plan U15, R35): open the board's serial port without a
// reset, read heartbeats, optionally send one command first. Cleanup waits for the first heartbeat after the idle
// flash, the healthcheck for one from a free board, and identify for the state after its command. The line protocol
// is docs/idle-heartbeat-v1.md; this module is documented in docs/features/cleanup-technical.md.

import type { Clock, TimeoutHandle } from "../clock.ts";
import type { SerialTransport, TransportHandlers } from "../serial/transport.ts";
import { type IdleHeartbeat, parseIdleHeartbeat } from "./idle-heartbeat.ts";

/** How long cleanup and the healthcheck wait for a heartbeat (docs/spec.md, "Cleanup after a lease": 15 s). */
export const HEARTBEAT_TIMEOUT_MS = 15_000;

/** The idle firmware's baud rate on UART0 (USB-Serial/JTAG ignores it). */
export const IDLE_BAUD = 115_200;

/** How long to wait before opening the port again when it is not there (a board re-enumerating after its reset). */
export const REOPEN_DELAY_MS = 500;

/**
 * How long after sending `command` a heartbeat without the firmware's answer means the command was lost. The
 * firmware answers within milliseconds; a heartbeat sooner may have left the board before the command arrived.
 */
export const COMMAND_ANSWER_MS = 250;

/** Opens the board's console with the handlers; rejects when the port cannot be opened now. */
export type ConsoleOpener = (handlers: TransportHandlers) => Promise<SerialTransport>;

/** The idle firmware answered a command with `ERR <reason>`. */
export class IdleCommandError extends Error {
  override readonly name = "IdleCommandError";
}

export type HeartbeatWait = {
  open: ConsoleOpener;
  clock: Clock;
  /** Default HEARTBEAT_TIMEOUT_MS. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * A command line to send once the port is open; only heartbeats after it count, and `ERR` rejects. A heartbeat
   * that comes COMMAND_ANSWER_MS or more after it, while the firmware has not answered it (`OK` or `ERR`), means
   * the command was lost, and it is sent again:
   * on a board whose UART holds the chip in reset while RTS is asserted, opening the port restarts the chip, and
   * the first command reaches the ROM instead of the firmware.
   */
  command?: string;
  /** Which heartbeats count; any by default. */
  match?: (heartbeat: IdleHeartbeat) => boolean;
  /**
   * A command line to send before closing when `signal` aborts after `command` was sent: identify cut short by a
   * lease sends `identify off`, so the board does not blink through the lease.
   */
  onAbort?: string;
};

/**
 * Resolves with the first heartbeat that matches within the timeout, or null when none came. A port that cannot be
 * opened, or closes with an error, is opened again every REOPEN_DELAY_MS until the deadline. `command` is sent again
 * after each heartbeat that comes COMMAND_ANSWER_MS or more after it while the firmware has not answered it.
 * Rejects with an IdleCommandError when the firmware refuses `command`, and with the signal's reason when it aborts.
 * It settles only once the port is closed again, so whoever runs next (esptool, a lease's recording) finds it free.
 */
export function waitForHeartbeat(options: HeartbeatWait): Promise<IdleHeartbeat | null> {
  const { clock, signal } = options;
  const timeoutMs = options.timeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  const match = options.match ?? (() => true);
  return new Promise((resolve, reject) => {
    let settled = false;
    let transport: SerialTransport | undefined;
    let retry: TimeoutHandle | undefined;
    let sent = options.command === undefined;
    /** Whether the firmware answered the last `command` sent (`OK` or `ERR`). */
    let answered = true;
    /** When the last `command` was sent, on the monotonic clock. */
    let sentAt = 0;
    let pending = "";
    /** The open in flight, so a finish waits for it and closes what it opened. */
    let opening: Promise<unknown> = Promise.resolve();
    const finish = (outcome: () => void, aborted = false) => {
      if (settled) return;
      settled = true;
      clock.clearTimeout(deadline);
      if (retry !== undefined) clock.clearTimeout(retry);
      signal?.removeEventListener("abort", onAbort);
      const goodbye = aborted && options.command !== undefined && sent ? options.onAbort : undefined;
      const close = async () => {
        await opening.catch(() => {});
        const open = transport;
        transport = undefined;
        if (open === undefined) return;
        if (goodbye !== undefined) await open.write(new TextEncoder().encode(`${goodbye}\r\n`)).catch(() => {});
        await open.close().catch(() => {});
      };
      void close().finally(outcome);
    };
    const onAbort = () => finish(() => reject(signal?.reason), true);
    const deadline = clock.setTimeout(() => finish(() => resolve(null)), timeoutMs);
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const line = (text: string) => {
      // An answer can come before the write that carried the command has settled.
      if (text.trim() === "OK") answered = true;
      if (!sent) return;
      if (options.command !== undefined && /^ERR /.test(text.trim())) {
        finish(() => reject(new IdleCommandError(text.trim().slice(4))));
        return;
      }
      const heartbeat = parseIdleHeartbeat(text);
      if (heartbeat === null) return;
      if (match(heartbeat)) finish(() => resolve(heartbeat));
      else if (!answered && clock.monotonic() - sentAt >= COMMAND_ANSWER_MS) void send();
    };
    const handlers: TransportHandlers = {
      data(chunk) {
        pending += Buffer.from(chunk).toString("latin1");
        for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
          const text = pending.slice(0, end);
          pending = pending.slice(end + 1);
          line(text);
          if (settled) return;
        }
        // A line never ends on a board printing garbage at another baud rate: keep the tail bounded.
        if (pending.length > 4096) pending = pending.slice(-512);
      },
      closed(error) {
        if (settled || error === null) return;
        transport = undefined;
        later();
      },
    };
    const later = () => {
      if (settled) return;
      retry = clock.setTimeout(() => {
        retry = undefined;
        void attempt();
      }, REOPEN_DELAY_MS);
    };
    const attempt = async () => {
      if (settled) return;
      let opened: SerialTransport;
      try {
        const started = options.open(handlers);
        opening = started;
        opened = await started;
      } catch {
        later();
        return;
      }
      if (settled) {
        // finish() waited for this open: it closes the port through `transport`.
        transport = opened;
        return;
      }
      transport = opened;
      if (!sent && options.command !== undefined) {
        pending = "";
        await send();
      }
    };
    /** Sends `command` on the open port; a port that went away under the write is opened again, which sends it. */
    const send = async () => {
      const opened = transport;
      if (settled || opened === undefined || options.command === undefined) return;
      answered = false;
      sentAt = clock.monotonic();
      try {
        await opened.write(new TextEncoder().encode(`${options.command}\r\n`));
        sent = true;
      } catch {
        if (transport !== opened) return;
        transport = undefined;
        sent = false;
        await opened.close().catch(() => {});
        later();
      }
    };
    void attempt();
  });
}
