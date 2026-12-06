import { randomUUID } from "node:crypto";
import { BoardyardError, type Fingerprint, type PowerAction } from "@boardyard/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Clock } from "../clock.ts";
import { board, boardHealth, lease, leaseItem, operation, slot } from "../db/schema.ts";
import { DriverError, withDeadline } from "../drivers/contract.ts";
import { POWER_CYCLE_FAILED } from "../events/notifications.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import { consoleLogger, type Logger } from "../log.ts";
import { backendFor, type PowerSlot, unreachablePower } from "./backend.ts";
import type { PortSwitch } from "./uhubctl.ts";

export type PowerHardware = {
  present(boardId: string): boolean;
  reset(leaseId: string, boardId: string, signal: AbortSignal, slotId: string): Promise<void>;
  fingerprint(leaseId: string, boardId: string, slotId: string, signal: AbortSignal): Promise<Fingerprint | undefined>;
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
  readonly #reserved = new Set<string>();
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

  async withBoard<T>(boardId: string, run: () => Promise<T>) {
    if (this.#reserved.has(boardId)) throw new BoardyardError("board_busy_operation");
    this.#reserved.add(boardId);
    try {
      return await run();
    } finally {
      this.#reserved.delete(boardId);
    }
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
        this.withBoard(item.board.id, () =>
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

  async #switch(leaseId: string, boardId: string, port: PowerSlot, action: PowerAction, signal: AbortSignal) {
    const { scheduler } = this.#engine;
    const backend = this.#backend(port);
    let state = port.powerState;
    await backend.apply(
      action,
      {
        signal,
        reset: () => this.#hardware.reset(leaseId, boardId, signal, port.id),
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

  apply(leaseId: string, boardId: string, port: PowerSlot, action: PowerAction, expected: Fingerprint) {
    return this.#track(this.withBoard(boardId, () => this.#apply(leaseId, boardId, port, action, expected)));
  }

  async #apply(
    leaseId: string,
    boardId: string,
    port: PowerSlot,
    action: PowerAction,
    expected: Fingerprint,
    mode: "action" | "recover" | "verify" = "action",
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
    const finishActivity = engine.beginBoardActivity(leaseId, "power_cycling");
    engine.setBoardStatus(boardId, "power_cycling");
    scheduler.run("startPower", (ctx) => {
      ctx.tx.update(leaseItem).set({ powerSlotId: port.id, powerRestorePending: true }).where(item).run();
      ctx.tx
        .insert(operation)
        .values({ id: operationId, leaseId, boardId, kind: "power", state: "running", startedAt: ctx.now })
        .run();
    });
    let replaced = false;
    try {
      const state =
        mode === "verify" || (mode === "recover" && port.powerState !== "off")
          ? port.powerState
          : await this.#switch(leaseId, boardId, port, action, signal);
      if (action !== "off") {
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
