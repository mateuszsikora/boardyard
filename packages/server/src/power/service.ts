import { randomUUID } from "node:crypto";
import {
  BoardyardError,
  type CaptureSettings,
  type Fingerprint,
  type LogCursor,
  type LogFormat,
  type LogRead,
  type PowerAction,
  type PowerResult,
} from "@boardyard/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Clock } from "../clock.ts";
import { board, boardHealth, lease, leaseItem, operation, slot } from "../db/schema.ts";
import { DriverError, withDeadline } from "../drivers/contract.ts";
import { POWER_CYCLE_FAILED } from "../events/notifications.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import { busyError, type OccupationKind } from "../leases/occupation.ts";
import { consoleLogger, type Logger } from "../log.ts";
import { type CapturePort, recordWindow } from "../serial/capture.ts";
import { backendFor, type PowerSlot, unreachablePower } from "./backend.ts";
import type { PortSwitch } from "./uhubctl.ts";

export type PowerHardware = {
  present(boardId: string): boolean;
  /**
   * The reset of an emulated cycle. `begin`, when given, is called right before the reset's marker, where a capture
   * window opens. Resolves true when the reset left the board's USB devices as they were, so the board that is there
   * is the one that was: the cycle then skips the check of the returning board, as a reset has none.
   */
  reset(leaseId: string, boardId: string, signal: AbortSignal, slotId: string, begin?: () => void): Promise<boolean>;
  fingerprint(leaseId: string, boardId: string, slotId: string, signal: AbortSignal): Promise<Fingerprint | undefined>;
  /** The end of the lease item's session log. */
  cursor(leaseId: string, boardId: string): LogCursor;
  /** The lease item's logical port, which a capture records through; undefined when the lease item has none. */
  capturePort(leaseId: string, boardId: string): Promise<CapturePort | undefined>;
  /** Reads the lease item's session log, for a capture. */
  read(options: { leaseId: string; boardId: string; format: LogFormat; since?: string }): Promise<LogRead>;
};

function delay(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const handle = clock.setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clock.clearTimeout(handle);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export class PowerService {
  readonly #engine: LeaseEngine;
  readonly #hardware: PowerHardware;
  /** The boards with an operation on them, by what it is. */
  readonly #reserved = new Map<string, OccupationKind>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #stopping = new AbortController();
  /** The hub port switch of `uhubctl` slots; uhubctl itself unless a test passes another. */
  readonly #ports: PortSwitch | undefined;

  constructor(engine: LeaseEngine, hardware: PowerHardware, logger: Logger = consoleLogger, ports?: PortSwitch) {
    this.#engine = engine;
    this.#hardware = hardware;
    this.#ports = ports;
    engine.onLeaseEnded(({ leaseId }) => {
      const ports = engine.scheduler.repo.db
        .select()
        .from(leaseItem)
        .innerJoin(board, eq(board.id, leaseItem.boardId))
        .innerJoin(slot, eq(slot.id, leaseItem.powerSlotId))
        .where(eq(leaseItem.leaseId, leaseId))
        .all();
      if (ports.length === 0) return;
      engine.scheduler.run("clearPowerTargets", (ctx) =>
        ctx.tx
          .update(leaseItem)
          .set({ powerSlotId: null, powerRestorePending: false })
          .where(eq(leaseItem.leaseId, leaseId))
          .run(),
      );
      for (const target of ports) {
        if (target.board.status === "cleaning" && !hardware.present(target.board.id))
          engine.setBoardStatus(target.board.id, "offline");
        if (target.slot.powerState !== "off" || this.#backend(target.slot).emulated) continue;
        const restore = withDeadline(engine.scheduler.clock, "restore slot power", 30_000, ({ signal }) =>
          this.#switch(leaseId, target.board.id, target.slot, "on", signal),
        );
        this.#track(restore).catch((error) => logger.error(`Cannot restore power to slot ${target.slot.id}`, error));
      }
    });
  }

  #backend(port: PowerSlot) {
    return backendFor(port, this.#ports);
  }

  /**
   * What the slot's power can do on this server: `real` VBUS switching, `emulated` (a cycle is a reset, `none`), or
   * `missing`, a `uhubctl` slot on a server without a port switch, whose every action is `capability_missing`.
   */
  capability(port: PowerSlot): "real" | "emulated" | "missing" {
    const backend = this.#backend(port);
    if (backend === unreachablePower) return "missing";
    return backend.emulated ? "emulated" : "real";
  }

  async withBoard<T>(boardId: string, kind: OccupationKind, run: () => Promise<T>) {
    const release = this.#reserve(boardId, kind);
    try {
      return await run();
    } finally {
      release();
    }
  }

  /** Reserves the board for one operation, or throws `board_busy_operation`; the returned function releases it. */
  #reserve(boardId: string, kind: OccupationKind): () => void {
    const running = this.#reserved.get(boardId);
    if (running !== undefined) throw busyError({ kind: running, boardId });
    this.#reserved.set(boardId, kind);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#reserved.delete(boardId);
    };
  }

  async verifyLateReturn(leaseId: string, boardId: string, slotId: string, expected: Fingerprint) {
    const lease = this.#engine.getLease(leaseId);
    if (this.#stopping.signal.aborted || !lease || lease.ended || !lease.items.some((item) => item.boardId === boardId))
      return;
    const port = this.#engine.scheduler.repo.db.select().from(slot).where(eq(slot.id, slotId)).get();
    if (!port) throw new Error(`Missing power slot ${slotId}`);
    // Pin the slot and freeze tunnel input synchronously, including while an earlier
    // RFC2217 reset is finishing. Only the MAC read waits for that reservation.
    return this.#track(this.#apply(leaseId, boardId, port, "on", expected, "verify"));
  }

  recover(logger: Logger) {
    const { scheduler } = this.#engine;
    scheduler.run("interruptPower", (ctx) =>
      ctx.tx
        .update(operation)
        .set({ state: "interrupted", errorCode: "interrupted", finishedAt: ctx.now })
        .where(and(eq(operation.kind, "power"), eq(operation.state, "running")))
        .run(),
    );
    const pending = scheduler.repo.db
      .select()
      .from(leaseItem)
      .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
      .innerJoin(board, eq(board.id, leaseItem.boardId))
      .innerJoin(slot, eq(slot.id, leaseItem.powerSlotId))
      .where(and(isNull(lease.endedAt), eq(leaseItem.powerRestorePending, true)))
      .all();
    for (const item of pending) {
      this.#track(
        this.withBoard(item.board.id, "power", () =>
          this.#apply(
            item.lease.id,
            item.board.id,
            item.slot,
            "on",
            { kind: item.board.fingerprintKind, value: item.board.fingerprintValue },
            "recover",
          ),
        ),
      ).catch((error) => logger.warn(`Power recovery of ${item.board.id}: ${error}`));
    }
  }

  async #track<T>(work: Promise<T>): Promise<T> {
    this.#pending.add(work);
    try {
      return await work;
    } finally {
      this.#pending.delete(work);
    }
  }

  async close() {
    this.#stopping.abort();
    await Promise.allSettled(this.#pending);
  }

  async #switch(
    leaseId: string,
    boardId: string,
    port: PowerSlot,
    action: PowerAction,
    signal: AbortSignal,
    begin?: () => void,
    stayed?: () => void,
  ) {
    const { scheduler } = this.#engine;
    const backend = this.#backend(port);
    let state = port.powerState;
    await backend.apply(
      action,
      {
        signal,
        reset: async () => {
          if (await this.#hardware.reset(leaseId, boardId, signal, port.id, begin)) stayed?.();
        },
        wait: (ms) => delay(scheduler.clock, ms, signal),
        changed: (next) => {
          signal.throwIfAborted();
          state = next;
          scheduler.run("slotPower", (ctx) => {
            ctx.tx.update(slot).set({ powerState: next }).where(eq(slot.id, port.id)).run();
            ctx.emit({
              type: "lease.power",
              leaseId,
              boardId,
              data: { leaseId, boardId, action, emulated: backend.emulated, state: next },
            });
          });
        },
      },
      port,
    );
    return state;
  }

  #returningFingerprint(
    leaseId: string,
    boardId: string,
    slotId: string,
    lifetime: AbortSignal,
    waitForReset: boolean,
  ) {
    const { clock } = this.#engine.scheduler;
    return withDeadline(
      clock,
      "power return",
      30_000,
      async ({ signal }) => {
        for (;;) {
          signal.throwIfAborted();
          try {
            if (!waitForReset || !this.#reserved.has(boardId)) {
              const found = await this.#hardware.fingerprint(leaseId, boardId, slotId, signal);
              if (found) return found;
            }
          } catch (error) {
            // Enumeration can finish before the serial driver can talk to the chip.
            if (!(error instanceof DriverError) || error.kind !== "failed") throw error;
          }
          await delay(clock, 100, signal);
        }
      },
      lifetime,
    );
  }

  /**
   * Runs `action` on the board's slot, with the board reserved while it runs. The answer's `logCursor` is the log
   * position at the start of the action. With `capture`, the action runs inside a capture window (`recordWindow`), as
   * a reset's does: it opens before the action (on an emulated slot, at the reset's marker) and closes
   * `capture.seconds` after it opened.
   */
  apply(
    leaseId: string,
    boardId: string,
    port: PowerSlot,
    action: PowerAction,
    expected: Fingerprint,
    capture: CaptureSettings | null = null,
  ): Promise<PowerResult> {
    if (capture !== null) {
      return this.#track(this.#applyAndCapture(leaseId, boardId, port, action, expected, capture));
    }
    return this.#track(
      this.withBoard(boardId, "power", async () => {
        const logCursor = this.#hardware.cursor(leaseId, boardId);
        return { ...(await this.#apply(leaseId, boardId, port, action, expected)), logCursor, capture: null };
      }),
    );
  }

  /**
   * The action inside a capture window, and the window read from the session log. The board is reserved only while
   * the action runs, so the check of a board that returns late on its firmware's USB CDC (`verifyLateReturn`) does
   * not wait for the window. The lease is `busy` from the start of the window to its end (`power_cycling` during the
   * action itself), which keeps out every other flash, reset, power action and tunnel line change, freezes the idle
   * deadline and drops the agent's tunnel input until the capture is read, as during a reset's capture.
   */
  async #applyAndCapture(
    leaseId: string,
    boardId: string,
    port: PowerSlot,
    action: PowerAction,
    expected: Fingerprint,
    capture: CaptureSettings,
  ): Promise<PowerResult> {
    const engine = this.#engine;
    const release = this.#reserve(boardId, "power");
    let finishActivity = () => {};
    let unlisten = () => {};
    let done: Omit<PowerResult, "logCursor" | "capture"> | undefined;
    try {
      const logical = await this.#hardware.capturePort(leaseId, boardId);
      if (logical === undefined) {
        throw new BoardyardError("board_unavailable", {
          message: "The board's serial port is not attached to the lease, so nothing can be captured.",
        });
      }
      // Another board of the lease may have started an operation while this one waited for its port.
      if (engine.getLease(leaseId)?.state !== "active") throw engine.busyError(leaseId);
      const ended = new AbortController();
      unlisten = engine.onLeaseEnded((event) => {
        if (event.leaseId === leaseId) ended.abort();
      });
      const signal = AbortSignal.any([ended.signal, this.#stopping.signal]);
      finishActivity = engine.beginBoardActivity(leaseId, "busy", { kind: "power_capture", boardId });
      const from = await recordWindow({
        port: logical,
        clock: engine.scheduler.clock,
        settings: capture,
        signal,
        reset: async (begin) => {
          // Real power opens the window before the action; an emulated cycle opens it at its reset's marker, as a
          // reset's capture does, after the backlog of a USB-Serial/JTAG chip.
          let cursor: LogCursor | undefined;
          const open = () => {
            if (cursor !== undefined) return;
            begin();
            cursor = this.#hardware.cursor(leaseId, boardId);
          };
          if (!this.#backend(port).emulated) open();
          try {
            done = await this.#apply(leaseId, boardId, port, action, expected, "action", open);
          } finally {
            release();
          }
          open();
          return cursor ?? this.#hardware.cursor(leaseId, boardId);
        },
      });
      const log = await this.#hardware.read({ leaseId, boardId, format: capture.format, since: from });
      // A lease that ended or a server that stopped while the log was read answers so, not with the capture.
      signal.throwIfAborted();
      if (done === undefined) throw new Error("the window closed before the power action ran");
      return { ...done, logCursor: from, capture: { from, log, duration: capture.seconds } };
    } catch (error) {
      throw this.#captureFailure(leaseId, action, done !== undefined, error);
    } finally {
      release();
      finishActivity();
      unlisten();
    }
  }

  /**
   * The error a power action with a capture answers: `interrupted` on shutdown, `lease_ended` once the lease ended,
   * and before the action succeeded a `BoardyardError` as it is, anything else `operation_failed`. After the action
   * succeeded, the error keeps that outcome whatever stopped the capture: `details.applied` is true, and it is not
   * retryable, so that neither the agent nor a client that resends retryable errors switches the power again. A
   * shutdown is then `interrupted` that says the action is done, a lease end `lease_ended` with `details.applied`,
   * and any other error, a `BoardyardError` too, `operation_failed` with reason `capture_failed`; the log holds the
   * boot.
   */
  #captureFailure(leaseId: string, action: PowerAction, applied: boolean, error: unknown): BoardyardError {
    const hint = `Read the board's output with GET /leases/${leaseId}/log; the power ${action} is done, so do not send it again.`;
    const applies = applied ? { details: { applied: true } } : {};
    if (this.#stopping.signal.aborted) {
      if (!applied) return new BoardyardError("interrupted");
      return new BoardyardError("interrupted", {
        retryable: false,
        hint,
        message: `The power ${action} is done, but the server stopped before its capture ended.`,
        ...applies,
      });
    }
    const reason = this.#engine.getLease(leaseId)?.ended?.reason;
    if (reason !== undefined) return new BoardyardError("lease_ended", { reason, ...applies });
    // Without its final full stop, since the messages below end with their own.
    const message = (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
    if (!applied) {
      if (error instanceof BoardyardError) return error;
      return new BoardyardError("operation_failed", { message: `The power ${action} failed: ${message}.` });
    }
    return new BoardyardError("operation_failed", {
      reason: "capture_failed",
      retryable: false,
      hint,
      message: `The power ${action} is done, but its capture failed: ${message}.`,
      ...applies,
    });
  }

  async #apply(
    leaseId: string,
    boardId: string,
    port: PowerSlot,
    action: PowerAction,
    expected: Fingerprint,
    mode: "action" | "recover" | "verify" = "action",
    begin?: () => void,
  ) {
    const engine = this.#engine;
    const { scheduler } = engine;
    const backend = this.#backend(port);
    const operationId = randomUUID();
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, this.#stopping.signal]);
    signal.throwIfAborted();
    const unlisten = engine.onLeaseEnded((ended) => {
      if (ended.leaseId === leaseId) lifetime.abort();
    });
    const item = and(eq(leaseItem.leaseId, leaseId), eq(leaseItem.boardId, boardId));
    const finishActivity = engine.beginBoardActivity(leaseId, "power_cycling", { kind: "power", boardId });
    engine.setBoardStatus(boardId, "power_cycling");
    scheduler.run("startPower", (ctx) => {
      ctx.tx.update(leaseItem).set({ powerSlotId: port.id, powerRestorePending: true }).where(item).run();
      ctx.tx
        .insert(operation)
        .values({ id: operationId, leaseId, boardId, kind: "power", state: "running", startedAt: ctx.now })
        .run();
    });
    let replaced = false;
    // An emulated cycle whose reset left the board's USB devices as they were needs no check: it cut no power, and a
    // check through esptool would reset the board again.
    let unchanged = false;
    try {
      const state =
        mode === "verify" || (mode === "recover" && port.powerState !== "off")
          ? port.powerState
          : await this.#switch(leaseId, boardId, port, action, signal, begin, () => {
              unchanged = true;
            });
      if (action !== "off" && !unchanged) {
        const found = await this.#returningFingerprint(leaseId, boardId, port.id, signal, mode === "verify");
        replaced = found.kind !== expected.kind || found.value !== expected.value;
        if (replaced) throw new Error("A different board returned.");
      }
      signal.throwIfAborted();
      engine.setBoardStatus(boardId, "leased");
      finishActivity();
      scheduler.run("finishPower", (ctx) => {
        ctx.tx
          .update(leaseItem)
          .set({ powerSlotId: action === "off" ? port.id : null, powerRestorePending: false })
          .where(item)
          .run();
        ctx.tx
          .update(operation)
          .set({ state: "succeeded", finishedAt: ctx.now })
          .where(eq(operation.id, operationId))
          .run();
        if (action === "cycle")
          ctx.tx
            .update(boardHealth)
            .set({ powerCycles: sql`${boardHealth.powerCycles} + 1` })
            .where(eq(boardHealth.boardId, boardId))
            .run();
        if (action !== "off") ctx.emit({ type: "lease.power_restored", leaseId, boardId, data: { leaseId, boardId } });
      });
      return { boardId, action, state, emulated: backend.emulated, operationId };
    } catch {
      const stopped = this.#stopping.signal.aborted;
      scheduler.run("failPower", (ctx) =>
        ctx.tx
          .update(operation)
          .set({
            state: stopped ? "interrupted" : "failed",
            errorCode: stopped ? "interrupted" : "operation_failed",
            finishedAt: ctx.now,
          })
          .where(eq(operation.id, operationId))
          .run(),
      );
      if (stopped) throw new BoardyardError("interrupted");
      if (!lifetime.signal.aborted) {
        // A board that failed its power cycle ends the lease with a detail the notification names (plan U28); the
        // same detail on the board's error keeps the incident to that one notification.
        engine.setBoardStatus(boardId, "error", POWER_CYCLE_FAILED);
        engine.endLease(leaseId, replaced ? "board_replaced" : "board_error", {
          boardId,
          ...(replaced ? {} : { detail: POWER_CYCLE_FAILED }),
        });
      }
      throw new BoardyardError("lease_ended", { reason: engine.getLease(leaseId)?.ended?.reason ?? "board_error" });
    } finally {
      unlisten();
    }
  }
}
