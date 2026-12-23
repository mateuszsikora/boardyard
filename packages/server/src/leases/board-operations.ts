// Flash and reset as lease operations (plan U13, R13, R14, R33): one operation per board at a time, shared with
// power actions and tunnel resets; the lease is `busy` while it runs, so its idle deadline is frozen and agent
// tunnel input is dropped; each one is an `operation` row with `lease.operation.started` and `.finished` events.
// A flash writes through the driver with the port lent to it, then resets the board on the open port, so a capture
// opened before the reset records the board's first bytes. Documented in docs/features/leases-technical.md.

import { createHash, randomUUID } from "node:crypto";
import {
  BoardyardError,
  type Capture,
  type CaptureSettings,
  type FlashResult,
  isErrorCode,
  type LogCursor,
  type LogFormat,
  type LogRead,
  type OperationKind,
  type ResetMode,
  type ResetResult,
} from "@boardyard/shared";
import { and, eq, inArray } from "drizzle-orm";
import { recordServerFlash } from "../cleanup/flash-health.ts";
import { operation } from "../db/schema.ts";
import {
  type Driver,
  type DriverCall,
  DriverError,
  type DriverTarget,
  type FlashImage,
  type LineStep,
  type ResetKind,
} from "../drivers/contract.ts";
import { recordWindow, sleep } from "../serial/capture.ts";
import { type LogicalPort, UsbDeviceReset } from "../serial/logical-port.ts";
import type { LeaseEngine } from "./engine.ts";

/**
 * How long esptool may take to write `bytes`: a minute for connecting, the stub and the MD5 checks, plus the time
 * to send the image uncompressed at 115200 baud (10 bits a byte), although the esp driver writes at 460800 over a
 * UART bridge and esptool compresses. The deadline only stops an esptool that hangs, so it errs on the long side:
 * about 25 minutes for 16 MiB, 3 minutes for a 1 MiB application.
 */
export function flashTimeoutMs(bytes: number): number {
  return 60_000 + Math.ceil((bytes * 10 * 1000) / 115_200);
}

/** How long a reset through the driver (esptool `chip-id`) may take. */
export const RESET_TIMEOUT_MS = 30_000;

/**
 * How long after the reset of a flash or reset the board's serial device may be away before the answer's `warning`
 * says it has not come back (#182), and how often the operation looks. Counted from the end of the reset, and waited
 * for only after the capture window, so a capture of that length or longer adds no wait. Shorter than the registry's
 * re-enumeration window (REENUMERATION_GRACE_MS, 10 s), after which a leased board that stays away ends its lease.
 */
export const RETURN_WAIT_MS = 5_000;
export const RETURN_POLL_MS = 100;

/** The `warning` of a flash or reset whose board's serial device `tty` left after the reset and stayed away. */
export function awayWarning(tty: string, written: boolean): string {
  return `${written ? "The image is written and verified, but the" : "The"} board's USB device ${tty} left after the reset and has not come back within ${RETURN_WAIT_MS / 1000} s: the board may have been unplugged, its hub reset or its power cut, or its firmware took over the USB port.`;
}

/**
 * The driver's DTR/RTS sequence that resets a board behind `port`'s interface into `kind`, run on the open port
 * (`LogicalPort.pulse`); null when the driver has none for the interface, which then resets through the driver
 * with the port lent to it. Flash and `POST /leases/:id/reset` choose with it; the tunnel's recognised resets ask
 * it only on a UART bridge and lend the port to the driver on native USB (`main.ts`).
 */
export function resetLinesOf(driver: Driver, port: LogicalPort, kind: ResetKind): readonly LineStep[] | null {
  return driver.resetLines?.(port.device.interfaceType, kind) ?? null;
}

/** Whether `error` says that the board's USB device had stopped answering and was reset from the host (#194). */
function wasUsbReset(error: unknown): boolean {
  return error instanceof UsbDeviceReset || (error instanceof DriverError && error.failure === "usb_reset");
}

/** The lease operation kinds this module runs. */
type BoardOperationKind = Extract<OperationKind, "flash" | "reset">;

/** What the operations need from the rest of the server; `main.ts` wires it to the recordings and the registry. */
export type BoardOperationsHardware = {
  /** The logical port of the lease item, once its recording is attached; undefined when there is none. */
  port(leaseId: string, boardId: string): Promise<LogicalPort | undefined>;
  /** Aborts when the lease item's recording ends, which it does when the lease ends. */
  leaseSignal(leaseId: string, boardId: string): AbortSignal | undefined;
  /** The end of the lease item's session log. */
  cursor(leaseId: string, boardId: string): LogCursor;
  /** The driver of the board; for a simulated board, the esp driver. */
  driver(boardId: string): Driver;
  /**
   * Runs a driver call on the board's interface with a deadline (a simulated board's is its RFC2217 loopback).
   * `followLeased`, for a call that ends with the chip running its firmware, lets the driver follow a board on native
   * USB through a re-enumeration (`OperateOptions.followLeased` of the board registry).
   */
  operate<T>(
    boardId: string,
    operation: string,
    timeoutMs: number,
    run: (driver: Driver, target: DriverTarget, call: DriverCall) => Promise<T>,
    signal: AbortSignal,
    followLeased: boolean,
  ): Promise<T>;
  /** Reads the lease item's session log. */
  read(options: { leaseId: string; boardId: string; format: LogFormat; since?: string }): Promise<LogRead>;
  /** Runs `run` as the board's one operation, a `kind`; throws `board_busy_operation` while another one runs. */
  reserve<T>(boardId: string, kind: "flash" | "reset", run: () => Promise<T>): Promise<T>;
};

type Running = { port: LogicalPort; signal: AbortSignal; operationId: string };

export class BoardOperations {
  readonly #engine: LeaseEngine;
  readonly #hardware: BoardOperationsHardware;
  readonly #pending = new Set<Promise<unknown>>();
  readonly #stopping = new AbortController();

  constructor(engine: LeaseEngine, hardware: BoardOperationsHardware) {
    this.#engine = engine;
    this.#hardware = hardware;
  }

  /**
   * Writes `image` to the board, then resets it into the new firmware with the port open, recording a capture
   * from the reset when `capture` asks for one. The answer's `logCursor` is the log position at that reset.
   */
  flash(leaseId: string, boardId: string, image: FlashImage, capture: CaptureSettings | null): Promise<FlashResult> {
    return this.#run(leaseId, boardId, "flash", async ({ port, signal, operationId }) => {
      let lines = this.#lines(boardId, port, "run");
      const bytes = image.parts.reduce((sum, part) => sum + part.data.length, 0);
      // Without a line sequence the driver resets the board itself; the window then starts as the port reopens.
      // With one, esptool leaves the chip in its bootloader, which the marker says; a failed write appends
      // `failed: <error>` to it either way, so the log shows where a flash failed.
      // Whatever the outcome, the ranges go on the lease item, so the cleanup's partial erase covers them even
      // outside every partition; a write that ran counts in the board's flash health (plan U15, KTD24).
      const ranges = image.parts.map((part) => ({ offset: part.offset, size: part.data.length }));
      const record = (verified: boolean | null) =>
        this.#engine.scheduler.run("recordServerFlash", (ctx) =>
          recordServerFlash(ctx, leaseId, boardId, ranges, verified),
        );
      let flashed: Awaited<ReturnType<LogicalPort["yieldTo"]>>;
      try {
        flashed = await this.#afterUsbReset(port, signal, () => {
          // The interface may be another one after a USB reset.
          lines = this.#lines(boardId, port, "run");
          const resets = lines === null;
          return port.yieldTo(
            () =>
              this.#hardware.operate(
                boardId,
                "flash",
                flashTimeoutMs(bytes),
                (driver, target, call) => driver.flash(target, image, call, { reset: resets }),
                signal,
                // Only a flash the driver resets into the new firmware ends with the chip running it.
                resets,
              ),
            { kind: "reset", detail: resets ? "run" : "bootloader" },
          );
        });
      } catch (error) {
        record(error instanceof DriverError && error.failure === "verify" ? false : null);
        throw error;
      }
      record(true);
      const reset = (begin: () => void, cancel: () => void) => {
        if (lines === null) {
          // The driver reset the board after the write already: the window starts now.
          begin();
          return Promise.resolve(flashed.cursor ?? this.#hardware.cursor(leaseId, boardId));
        }
        const run = () => this.#reset(leaseId, boardId, port, "run", signal, begin);
        return this.#afterUsbReset(port, signal, run, cancel).catch((error: unknown) => {
          if (signal.aborted) throw error;
          // The image is written and verified: say so, and mark it not retryable, so neither the agent nor a
          // client that resends retryable errors writes the flash again; a reset is what is missing.
          const message = error instanceof Error ? error.message : String(error);
          throw new BoardyardError("operation_failed", {
            reason: "reset_failed",
            retryable: false,
            hint: `Reset the board with POST /leases/${leaseId}/reset; the image is written, so do not flash again.`,
            message: `The image was written and verified, but the reset into it failed: ${message.replace(/\.$/, "")}.`,
            details: { written: true },
          });
        });
      };
      const { away, ...after } = await this.#resetAndCapture(leaseId, boardId, port, capture, reset, signal);
      return {
        boardId,
        operationId,
        written: image.parts.map((part) => ({
          offset: part.offset,
          size: part.data.length,
          sha256: createHash("sha256").update(part.data).digest("hex"),
        })),
        // esptool 5 checks every written region's MD5 and fails the write when one differs (plan KTD24).
        verified: true,
        ...after,
        warning: away === null ? null : awayWarning(away, true),
      };
    });
  }

  /** Resets the board normally or into its ROM bootloader, recording a capture from the reset when asked. */
  reset(leaseId: string, boardId: string, mode: ResetMode, capture: CaptureSettings | null): Promise<ResetResult> {
    const kind: ResetKind = mode === "normal" ? "run" : "bootloader";
    return this.#run(leaseId, boardId, "reset", async ({ port, signal, operationId }) => {
      const reset = (begin: () => void, cancel: () => void) =>
        this.#afterUsbReset(port, signal, () => this.#reset(leaseId, boardId, port, kind, signal, begin), cancel);
      const { away, ...after } = await this.#resetAndCapture(leaseId, boardId, port, capture, reset, signal);
      return { boardId, mode, operationId, ...after, warning: away === null ? null : awayWarning(away, false) };
    });
  }

  /**
   * At startup: every flash or reset still `running` was cut off by the restart, and becomes `interrupted`, with
   * a `lease.operation.finished` event that says so (plan U10).
   */
  recover(): void {
    const { scheduler } = this.#engine;
    const rows = scheduler.repo.db
      .select()
      .from(operation)
      .where(and(eq(operation.state, "running"), inArray(operation.kind, ["flash", "reset", "capture"])))
      .all();
    if (rows.length === 0) return;
    scheduler.run("interruptOperations", (ctx) => {
      for (const row of rows) {
        ctx.tx
          .update(operation)
          .set({ state: "interrupted", errorCode: "interrupted", finishedAt: ctx.now })
          .where(eq(operation.id, row.id))
          .run();
        if (row.kind === "capture") continue;
        ctx.emit({
          type: "lease.operation.finished",
          leaseId: row.leaseId,
          boardId: row.boardId,
          level: "warning",
          data: {
            leaseId: row.leaseId,
            operationId: row.id,
            kind: row.kind,
            boardId: row.boardId,
            ok: false,
            error: new BoardyardError("interrupted").toBody().error,
            logCursor: this.#hardware.cursor(row.leaseId, row.boardId),
          },
        });
      }
    });
  }

  /** Stops the running operations, which answer `interrupted`, and waits for them. */
  async close(): Promise<void> {
    this.#stopping.abort();
    await Promise.allSettled(this.#pending);
  }

  async #track<T>(work: Promise<T>): Promise<T> {
    this.#pending.add(work);
    try {
      return await work;
    } finally {
      this.#pending.delete(work);
    }
  }

  #run<T extends { warning: string | null }>(
    leaseId: string,
    boardId: string,
    kind: BoardOperationKind,
    work: (running: Running) => Promise<T>,
  ): Promise<T> {
    if (this.#stopping.signal.aborted) return Promise.reject(new BoardyardError("interrupted"));
    return this.#track(this.#hardware.reserve(boardId, kind, () => this.#runReserved(leaseId, boardId, kind, work)));
  }

  async #runReserved<T extends { warning: string | null }>(
    leaseId: string,
    boardId: string,
    kind: BoardOperationKind,
    work: (running: Running) => Promise<T>,
  ): Promise<T> {
    const engine = this.#engine;
    const { scheduler } = engine;
    const port = await this.#hardware.port(leaseId, boardId);
    const lease = engine.getLease(leaseId);
    if (lease?.ended) throw new BoardyardError("lease_ended", { reason: lease.ended.reason });
    if (lease === undefined) throw new BoardyardError("not_found", { message: `No lease ${leaseId}.` });
    if (lease.state !== "active") throw engine.busyError(leaseId);
    const leaseSignal = this.#hardware.leaseSignal(leaseId, boardId);
    if (port === undefined || leaseSignal === undefined || port.state !== "open") {
      throw new BoardyardError("board_unavailable", {
        message: "The board's serial port is not open: the board is away or re-enumerating.",
      });
    }
    const signal = AbortSignal.any([leaseSignal, this.#stopping.signal]);
    const operationId = randomUUID();
    const finishActivity = engine.beginBoardActivity(leaseId, "busy", { kind, boardId });
    scheduler.run("startOperation", (ctx) => {
      ctx.tx
        .insert(operation)
        .values({ id: operationId, leaseId, boardId, kind, state: "running", startedAt: ctx.now })
        .run();
      ctx.emit({
        type: "lease.operation.started",
        leaseId,
        boardId,
        data: { leaseId, operation: { id: operationId, kind, boardId, startedAt: ctx.now.toISOString() } },
      });
    });
    // A success with a warning (the board's device did not come back) is a `warning` event too, with the warning.
    const finish = (
      state: "succeeded" | "failed" | "interrupted",
      error: BoardyardError | null,
      warning: string | null = null,
    ) =>
      scheduler.run("finishOperation", (ctx) => {
        ctx.tx
          .update(operation)
          .set({ state, errorCode: error !== null && isErrorCode(error.code) ? error.code : null, finishedAt: ctx.now })
          .where(eq(operation.id, operationId))
          .run();
        ctx.emit({
          type: "lease.operation.finished",
          leaseId,
          boardId,
          ...(error === null && warning === null ? {} : { level: "warning" as const }),
          data: {
            leaseId,
            operationId,
            kind,
            boardId,
            ok: error === null,
            error: error?.toBody().error ?? null,
            logCursor: this.#hardware.cursor(leaseId, boardId),
            ...(warning === null ? {} : { warning }),
          },
        });
      });
    try {
      const result = await work({ port, signal, operationId });
      finish("succeeded", null, result.warning);
      return result;
    } catch (error) {
      const failure = this.#failure(leaseId, kind, error);
      finish(failure.code === "interrupted" ? "interrupted" : "failed", failure);
      throw failure;
    } finally {
      finishActivity();
    }
  }

  /** The error an operation answers: `interrupted` on shutdown, `lease_ended` once the lease ended, else its own. */
  #failure(leaseId: string, kind: BoardOperationKind, error: unknown): BoardyardError {
    if (this.#stopping.signal.aborted) return new BoardyardError("interrupted");
    const ended = this.#engine.getLease(leaseId)?.ended;
    if (ended) return new BoardyardError("lease_ended", { reason: ended.reason });
    if (error instanceof BoardyardError) return error;
    const message = error instanceof Error ? error.message : String(error);
    const timeout = error instanceof DriverError && error.kind === "timeout";
    if (error instanceof DriverError && error.operation === "flash") {
      return new BoardyardError("flash_failed", {
        message: `Flashing failed: ${message}`,
        ...(timeout ? { reason: "timeout" } : {}),
      });
    }
    return new BoardyardError("operation_failed", {
      message: `The ${kind} failed: ${message}`,
      ...(timeout ? { reason: "timeout" } : {}),
    });
  }

  /** The driver's line sequence for this reset on the port's interface, or null when the driver has none. */
  #lines(boardId: string, port: LogicalPort, kind: ResetKind): readonly LineStep[] | null {
    return resetLinesOf(this.#hardware.driver(boardId), port, kind);
  }

  /**
   * Runs `run`, and once more when it failed because the board's USB device had stopped answering and was reset from
   * the host (`wasUsbReset`): once the port has the device that enumerates in its place, which may be another
   * interface (firmware with its own USB stack, `usb-cdc`). One that does not come within RETURN_WAIT_MS leaves the
   * first failure. `again`, when given, is called before the second run.
   */
  async #afterUsbReset<T>(
    port: LogicalPort,
    signal: AbortSignal,
    run: () => Promise<T>,
    again?: () => void,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!wasUsbReset(error) || signal.aborted) throw error;
      if ((await this.#away(port, this.#engine.scheduler.clock.monotonic(), signal)) !== null) throw error;
      again?.();
      return run();
    }
  }

  /** Resets with the lines on the open port; resolves with the log position at the reset. */
  async #pulse(
    leaseId: string,
    boardId: string,
    port: LogicalPort,
    lines: readonly LineStep[],
    kind: ResetKind,
    signal: AbortSignal,
    begin?: () => void,
  ): Promise<LogCursor> {
    // The port's position at its marker: on USB-Serial/JTAG the chip's backlog lands between the call and the marker.
    const before = port.cursor() ?? this.#hardware.cursor(leaseId, boardId);
    return (await port.pulse(lines, (ms) => sleep(this.#engine.scheduler.clock, ms, signal), kind, begin)) ?? before;
  }

  /**
   * Resets the board: with the driver's line sequence on the open port when it has one for the interface, else
   * through the driver with the port lent to it. Resolves with the log position at the reset. Only a reset into the
   * firmware lets the driver follow the board (a 1200 baud touch on `usb-cdc`); a reset into the bootloader that the
   * firmware on `usb-cdc` did not answer (esptool could not connect) fails with a hint that says so. A reset through
   * the driver never calls `begin`, so a capture's window starts when it resolves, as the port reopens: nothing the
   * board prints while the driver holds the tty reaches the log, and a reset that follows the board through a 1200
   * baud touch (about 12 s on the farm) would otherwise use up the window before the port reopens.
   */
  async #reset(
    leaseId: string,
    boardId: string,
    port: LogicalPort,
    kind: ResetKind,
    signal: AbortSignal,
    begin?: () => void,
  ): Promise<LogCursor> {
    const lines = this.#lines(boardId, port, kind);
    if (lines !== null) return this.#pulse(leaseId, boardId, port, lines, kind, signal, begin);
    const interfaceType = port.device.interfaceType;
    try {
      const { cursor } = await port.yieldTo(
        () =>
          this.#hardware.operate(
            boardId,
            kind === "run" ? "reset" : "enterBootloader",
            RESET_TIMEOUT_MS,
            (driver, target, call) =>
              kind === "run" ? driver.reset(target, call) : driver.enterBootloader(target, call),
            signal,
            kind === "run",
          ),
        { kind: "reset", detail: kind },
      );
      return cursor ?? this.#hardware.cursor(leaseId, boardId);
    } catch (error) {
      if (
        kind === "bootloader" &&
        interfaceType === "usb-cdc" &&
        !signal.aborted &&
        error instanceof DriverError &&
        error.failure === "connect"
      ) {
        throw new BoardyardError("operation_failed", {
          message: `The reset failed: ${error.message}`,
          hint: `On usb-cdc the firmware takes the reset into the bootloader, and this firmware did not answer esptool's reset. POST /leases/${leaseId}/reset with mode normal restarts it into its firmware. To reach download mode anyway, restart it there through the firmware (an Arduino sketch does on a 1200 baud touch through the tunnel), run esptool through the tunnel with --before no-reset, and end with --after watchdog-reset, which can report Invalid head of packet although the reset is done: until a watchdog reset, every reset and flash of this lease restarts the chip into download mode again.`,
        });
      }
      throw error;
    }
  }

  /**
   * Runs `reset`, inside a capture window when `capture` asks for one, and reads the window from the log. Then, when
   * the port has lost its device (it left during the reset or the window: a USB-Serial/JTAG reset counts as done when
   * the device leaves after its first step, whatever made it leave), waits until RETURN_WAIT_MS after the reset for it
   * to come back; `away` is the tty of a device that did not, else null.
   */
  async #resetAndCapture(
    leaseId: string,
    boardId: string,
    port: LogicalPort,
    capture: CaptureSettings | null,
    reset: (begin: () => void, cancel: () => void) => Promise<LogCursor>,
    signal: AbortSignal,
  ): Promise<{ logCursor: LogCursor; capture: Capture | null; away: string | null }> {
    const clock = this.#engine.scheduler.clock;
    let resetAt = 0;
    const timed = async (begin: () => void, cancel: () => void) => {
      const at = await reset(begin, cancel);
      resetAt = clock.monotonic();
      return at;
    };
    if (capture === null) {
      const logCursor = await timed(
        () => {},
        () => {},
      );
      return { logCursor, capture: null, away: await this.#away(port, resetAt, signal) };
    }
    const from = await recordWindow({ port, clock, settings: capture, signal, reset: timed });
    const log = await this.#hardware.read({ leaseId, boardId, format: capture.format, since: from });
    return {
      logCursor: from,
      capture: { from, log, duration: capture.seconds },
      away: await this.#away(port, resetAt, signal),
    };
  }

  /** The tty of the port's device when it is away and stays away until RETURN_WAIT_MS after `resetAt`; else null. */
  async #away(port: LogicalPort, resetAt: number, signal: AbortSignal): Promise<string | null> {
    const clock = this.#engine.scheduler.clock;
    while (port.state === "gone") {
      const left = resetAt + RETURN_WAIT_MS - clock.monotonic();
      if (left <= 0) return port.device.tty;
      await sleep(clock, Math.min(RETURN_POLL_MS, left), signal);
    }
    return null;
  }
}
