// The board registry (plan U6, R1, R2, R3, R33, KTD4): turns the device source's events into boards. It picks a
// driver per device, links interfaces whose USB descriptors prove a known fingerprint, probes the rest one at a
// time through one global probe queue, falls back to generic-serial when a probe fails, applies the identity rules
// (same fingerprint, replaced, unidentified, the 10 s re-enumeration window), and keeps which interfaces are
// present and on which tty, which `GET /boards` shows. Board rows are written through the lease engine's
// scheduler, and leases end through the engine. Documented in docs/features/boards-technical.md.

import {
  type BoardInterface,
  type Fingerprint,
  type InterfaceType,
  type LeaseMode,
  SIM_FAMILY,
} from "@boardyard/shared";
import { and, eq, isNull } from "drizzle-orm";
import { boardViews, TUNNEL_ORDER } from "../api/boards.ts";
import { type Clock, systemClock, type TimeoutHandle } from "../clock.ts";
import type { Queryable, Repository, Transaction } from "../db/repository.ts";
import { board, boardHealth, boardInterface, boardSettings, lease, leaseItem, slot } from "../db/schema.ts";
import { recordHub } from "../devices/hubs.ts";
import type { SourceEvent } from "../devices/source.ts";
import type { SerialDevice } from "../devices/topology.ts";
import {
  type Driver,
  type DriverCall,
  type DriverCapabilities,
  DriverError,
  type DriverTarget,
  type ProbeResult,
  withDeadline,
} from "../drivers/contract.ts";
import type { DriverRegistry } from "../drivers/registry.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import type { CommandContext } from "../leases/scheduler.ts";
import { consoleLogger, type Logger } from "../log.ts";
import {
  boardIdFor,
  descriptorFingerprint,
  GENERIC_SERIAL,
  hardwareOf,
  isStrong,
  REENUMERATION_GRACE_MS,
  removalWaits,
  returningStatus,
} from "./identity.ts";

/** How long a probe may take before it is aborted and the device becomes a generic-serial board (plan R33). */
export const PROBE_TIMEOUT_MS = 30_000;

/** How long reading the eFuse baseline may take (plan R33). */
export const EFUSE_TIMEOUT_MS = 30_000;

/**
 * How long an operation waits for the device scan after it, past its own deadline (plan R33): a sysfs scan takes
 * milliseconds, and one that hangs must not keep the operation from ending.
 */
export const REFRESH_TIMEOUT_MS = 2_000;

/** Bigger than any number of fingerprints whose IDs collide; reaching it is a bug. */
const MAX_ID_ATTEMPTS = 1000;

/** What `GET /boards` needs from the registry: which interfaces are present now, on which tty. */
export interface BoardPresence {
  /** True while one of the board's interfaces is present, or may still come back within its 10 s window. */
  isPresent(boardId: string): boolean;
  /** The device of the board's interface of `type` while it is present. */
  interfaceOf(boardId: string, type: InterfaceType): SerialDevice | undefined;
  /** What the boards of `family` can do, from their driver; undefined for a family without a driver here. */
  capabilities(family: string): DriverCapabilities | undefined;
  /**
   * Whether the server can switch hub ports (it was given a port switch, plan U29): a board in a `uhubctl` slot has
   * `capabilities.power` only then. Absent: it cannot.
   */
  switchesPorts?(): boolean;
  /**
   * Whether `slotId` is a slot now: a port of a hub the device source reports plugged in, which leads to no hub.
   * Absent: every recorded slot counts.
   */
  hasSlot?(slotId: string): boolean;
}

export type BoardRegistryOptions = {
  verifyLateReturn?: (leaseId: string, boardId: string, slotId: string, expected: Fingerprint) => void;
  onInterface?: (boardId: string, device: SerialDevice, present: boolean, previous?: SerialDevice) => void;
  repo: Repository;
  engine: LeaseEngine;
  drivers: DriverRegistry;
  clock?: Clock;
  logger?: Logger;
  probeTimeoutMs?: number;
  efuseTimeoutMs?: number;
  graceMs?: number;
  /** Whether the server can switch hub ports (`BoardPresence.switchesPorts`); false by default. */
  switchesPorts?: boolean;
  /**
   * Brings the registry up to date with the USB devices before each driver operation (`LinuxDeviceSource.scan`),
   * so a reset at the end of the previous operation, which the source reports only after its settle delay, is
   * known before the next one picks the board's interface. Resolves false when the scan could not read the devices.
   */
  refresh?: () => Promise<boolean>;
};

/** How `BoardRegistry.operate` picks the board's interface and what it gives the driver. */
export type OperateOptions = {
  /** Runs on the board's interface in this slot (a power action's). */
  slotId?: string;
  /**
   * Gives the target `current` on a native interface of a leased board too, which only a call that ends with the
   * chip running its firmware may ask for (a lease's reset, a flash that resets): the esp driver then follows a
   * board whose firmware ignores esptool's reset with a 1200 baud touch and ends with a watchdog reset, which clears
   * the "force download boot" bit that the touch sets. A call that leaves the chip in its bootloader must not: the
   * bit would stay set, and the lease's later resets with RTS would restart the chip into download mode again.
   */
  followLeased?: boolean;
};

/** A device waiting for its probe, or being probed. */
type ProbeEntry = {
  /** Its latest appearance: a device that re-enumerates during its probe is the same entry. */
  device: SerialDevice;
  /** The drivers to try, most specific first, without generic-serial. */
  drivers: Driver[];
  /** The fingerprint its USB descriptors prove, if any. */
  hint: Fingerprint | null;
  /** `probed`: the probe finished while the device was away in its window, and waits for it to come back. */
  state: "queued" | "probing" | "probed";
  /** Aborts the probe once the device is gone for good. */
  controller: AbortController;
  /** The board shown `probing` while the probe runs (see #candidate). */
  candidate: string | undefined;
  /** What the probe found (a null result: no driver identified it), once it finished. */
  outcome?: { result: ProbeResult | null; driver: Driver };
};

/** A removed interface that may still come back in its slot (plan KTD4). */
type Window = {
  slot: string;
  /** The appearance that went away. */
  device: SerialDevice;
  owner: { kind: "board"; boardId: string } | { kind: "probe"; entry: ProbeEntry };
  handle: TimeoutHandle;
  /** The lease holding this board when the interface disappeared. */
  leaseId: string | null;
  finishActivity?: () => void;
};

type PowerProbe = { device: SerialDevice; result: ProbeResult; expires: number };
type PowerReturn = {
  boardId: string;
  leaseId: string;
  previous?: SerialDevice; // The interface the lease recording was using.
  candidate?: SerialDevice;
  departed?: SerialDevice;
  // A ROM interface whose descriptor proved the leased MAC, between firmware appearances.
  rom?: { key: string; predecessor: string; mac: string };
};

function sameUsbInterface(a: SerialDevice, b: SerialDevice) {
  return (
    a.slot === b.slot &&
    a.usbPath === b.usbPath &&
    a.interfaceType === b.interfaceType &&
    a.vid === b.vid &&
    a.pid === b.pid &&
    a.serial === b.serial &&
    a.interfaceNumber === b.interfaceNumber
  );
}

function isProbeSuccessor(read: PowerProbe, pending: PowerReturn, device: SerialDevice, now: number) {
  if (now > read.expires || device.slot !== read.device.slot || device.usbPath !== read.device.usbPath) return false;
  const rom = pending.rom;
  const throughRom =
    rom &&
    rom.predecessor === read.device.key &&
    read.result.fingerprint.kind === "mac" &&
    rom.mac === read.result.fingerprint.value;
  if (throughRom && device.key === rom.key) return true;
  return (
    sameUsbInterface(read.device, device) &&
    (pending.departed?.key === read.device.key || (throughRom && pending.departed?.key === rom.key))
  );
}

type Tracked = { kind: "board"; boardId: string } | { kind: "probe"; entry: ProbeEntry };

type BoardRow = typeof board.$inferSelect;

const describeDevice = (device: SerialDevice) => `${device.tty} in slot ${device.slot}`;

const sameFingerprint = (row: Pick<BoardRow, "fingerprintKind" | "fingerprintValue">, fingerprint: Fingerprint) =>
  row.fingerprintKind === fingerprint.kind && row.fingerprintValue === fingerprint.value;

/** Whether the board would show this interface differently: another kind, slot, ID or tty. */
const differs = (a: SerialDevice, b: SerialDevice) =>
  a.interfaceType !== b.interfaceType || a.slot !== b.slot || a.vid !== b.vid || a.pid !== b.pid || a.tty !== b.tty;

/** The active lease of a board, if it has one. */
export function activeLeaseOf(q: Queryable, boardId: string): { id: string; mode: LeaseMode } | null {
  return (
    q
      .select({ id: lease.id, mode: lease.mode })
      .from(leaseItem)
      .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
      .where(and(eq(leaseItem.boardId, boardId), isNull(lease.endedAt)))
      .get() ?? null
  );
}

export class BoardRegistry implements BoardPresence {
  readonly #repo: Repository;
  readonly #engine: LeaseEngine;
  readonly #drivers: DriverRegistry;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #probeTimeoutMs: number;
  readonly #efuseTimeoutMs: number;
  readonly #graceMs: number;
  /** Every device the registry follows, by its key. */
  readonly #devices = new Map<string, Tracked>();
  /** The slot IDs of each hub the device source reports plugged in now, by hub path. */
  readonly #hubs = new Map<string, ReadonlySet<string>>();
  /** The present interfaces of each board. */
  readonly #interfaces = new Map<string, Map<InterfaceType, SerialDevice>>();
  // A native interface may change its USB identity when a leased ESP boots CDC firmware.
  // Leave the new tty unassigned until the power operation reads its chip fingerprint.
  readonly #powerReturns = new Map<string, PowerReturn>();
  // An HTTP response can precede both udev events for the final reset. Carry the
  // verified firmware identity into the normal leased-board re-enumeration window.
  readonly #verifiedNative = new Map<string, { key: string; leaseId: string; read: PowerProbe }>();
  readonly #powerProbes = new WeakMap<AbortSignal, PowerProbe>();
  readonly #queue: ProbeEntry[] = [];
  readonly #windows: Window[] = [];
  /** Driver operations running per board. */
  readonly #operations = new Map<string, number>();
  /** Driver operations waiting for an interface of their board to come back (#presentInterface). */
  readonly #presenceWaiters = new Set<() => void>();
  #running: Promise<void> | null = null;
  #stopped = false;
  /** Aborts the registry's own driver operations (the eFuse baseline) on `stop`. */
  readonly #stopping = new AbortController();

  readonly #verifyLateReturn: BoardRegistryOptions["verifyLateReturn"];
  readonly #onInterface: BoardRegistryOptions["onInterface"];
  readonly #refresh: BoardRegistryOptions["refresh"];
  readonly #switchesPorts: boolean;

  constructor(options: BoardRegistryOptions) {
    this.#verifyLateReturn = options.verifyLateReturn;
    this.#onInterface = options.onInterface;
    this.#refresh = options.refresh;
    this.#switchesPorts = options.switchesPorts ?? false;
    this.#repo = options.repo;
    this.#engine = options.engine;
    this.#drivers = options.drivers;
    this.#engine.onLeaseEnded(({ leaseId, boardIds }) => {
      for (const id of boardIds) this.#verifiedNative.delete(id);
      for (const [slotId, pending] of this.#powerReturns) {
        if (pending.leaseId !== leaseId) continue;
        this.#powerReturns.delete(slotId);
        if (pending.candidate) this.#added(pending.candidate);
      }
    });
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? consoleLogger;
    this.#probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.#efuseTimeoutMs = options.efuseTimeoutMs ?? EFUSE_TIMEOUT_MS;
    this.#graceMs = options.graceMs ?? REENUMERATION_GRACE_MS;
  }

  // --- Presence ---------------------------------------------------------------------------------------------

  switchesPorts(): boolean {
    return this.#switchesPorts;
  }

  hasSlot(slotId: string): boolean {
    for (const slots of this.#hubs.values()) if (slots.has(slotId)) return true;
    return false;
  }

  isPresent(boardId: string): boolean {
    return (
      (this.#interfaces.get(boardId)?.size ?? 0) > 0 ||
      this.#windows.some((w) => w.owner.kind === "board" && w.owner.boardId === boardId)
    );
  }

  interfaceOf(boardId: string, type: InterfaceType): SerialDevice | undefined {
    return this.#interfaces.get(boardId)?.get(type);
  }

  capabilities(family: string): DriverCapabilities | undefined {
    return this.#drivers.byFamily(family)?.capabilities;
  }

  /** The interface driver operations and the tunnel use first: `uart`, then native USB (plan KTD4). */
  preferredInterface(boardId: string, slotId?: string): SerialDevice | undefined {
    const present = this.#interfaces.get(boardId);
    for (const type of TUNNEL_ORDER) {
      const device = present?.get(type);
      if (device && (slotId === undefined || device.slot === slotId)) return device;
    }
    return undefined;
  }

  // --- Lifecycle --------------------------------------------------------------------------------------------

  /** The device source's listener. Never throws: a failure is logged and the next event is handled. */
  handle(event: SourceEvent): void {
    if (this.#stopped) return;
    try {
      switch (event.type) {
        case "hub-added": {
          this.#hubs.set(event.hub.path, new Set(event.hub.slots.map((each) => each.id)));
          const { replaced } = recordHub(this.#repo, event.hub, this.#clock.now());
          if (replaced !== null) {
            this.#logger.warn(
              `hub at ${event.hub.path} changed from ${replaced.vid}:${replaced.pid} to ${event.hub.vid}:${event.hub.pid}; ` +
                "the power settings of its slots start over",
            );
          }
          return;
        }
        case "hub-removed":
          this.#hubs.delete(event.hub.path);
          return;
        case "added":
          this.#added(event.device);
          return;
        case "removed":
          this.#removed(event.device);
          return;
      }
    } catch (error) {
      this.#logger.error(`board registry: ${event.type} failed:`, error);
    }
  }

  /**
   * Called once the device source's first scan has been handled: every board that is not present, and not
   * `offline` or `tainted` already, becomes `offline`, except a board with an active lease that is not a hold, which
   * restart recovery decides on (plan U10). A board whose device still waits in the probe queue is not present yet,
   * so it becomes `offline` too, and `probing` when its probe starts; a `cleaning` board (a cleanup the restart left)
   * that a queued or running probe may find again stays `cleaning`, and its cleanup waits for the probe
   * (`awaitsProbe`).
   */
  reconcile(): void {
    const rows = this.#repo.db.select({ id: board.id, status: board.status, family: board.family }).from(board).all();
    const awaited = this.#probeCandidates();
    for (const row of rows) {
      if (row.family === SIM_FAMILY || this.isPresent(row.id) || row.status === "offline" || row.status === "tainted")
        continue;
      if (row.status === "cleaning" && awaited.has(row.id)) continue;
      const active = activeLeaseOf(this.#repo.db, row.id);
      if (active !== null && active.mode !== "hold") continue;
      this.#guard(() => this.#engine.setBoardStatus(row.id, "offline"));
    }
  }

  /**
   * Whether a queued or running probe may find this board again: the board is its candidate (see #candidate). A
   * cleanup a restart left waits for it, since linking a board whose USB descriptors prove nothing (a CH340 without
   * a serial number) needs the MAC the probe reads.
   */
  awaitsProbe(boardId: string): boolean {
    // A stopped registry probes nothing more: a cleanup must not wait for it during a shutdown.
    return !this.#stopped && this.#probeCandidates().has(boardId);
  }

  /** The candidates of the probes that are queued, running, or whose device is away in its window. */
  #probeCandidates(): Set<string> {
    const entries = new Set<ProbeEntry>();
    for (const tracked of this.#devices.values()) if (tracked.kind === "probe") entries.add(tracked.entry);
    for (const window of this.#windows) if (window.owner.kind === "probe") entries.add(window.owner.entry);
    const candidates = new Set<string>();
    for (const entry of entries) {
      const candidate = entry.candidate ?? (entry.state === "queued" ? this.#candidate(entry.device) : undefined);
      if (candidate !== undefined) candidates.add(candidate);
    }
    return candidates;
  }

  /** Resolves once the probe queue is empty and no probe or eFuse read runs. */
  async settled(): Promise<void> {
    while (this.#running !== null) await this.#running;
  }

  /** Whether `stop()` was called. */
  isStopped(): boolean {
    return this.#stopped;
  }

  /**
   * Stops handling events, clears the windows, and aborts queued and running probes and eFuse reads; nothing is
   * written afterwards. `settled()` then resolves once they have returned.
   */
  stop(): void {
    this.#stopped = true;
    this.#stopping.abort();
    for (const window of this.#windows.splice(0)) {
      this.#clock.clearTimeout(window.handle);
      window.finishActivity?.();
      // A probe whose device is away in its window is reachable only through the window.
      if (window.owner.kind === "probe") window.owner.entry.controller.abort();
    }
    for (const tracked of this.#devices.values()) if (tracked.kind === "probe") tracked.entry.controller.abort();
    this.#queue.splice(0);
    this.#presenceChanged();
  }

  /**
   * Runs a driver operation on a board's preferred interface with a deadline `timeoutMs` away (plan R33). While it
   * runs, a removed interface of the board waits 10 s before it counts as removed, because the operation may reset
   * the board (plan KTD4). It starts and ends with `refresh`, so a reset at the end of the operation before (a
   * cleanup's previous step) or of this one, which the device source reports only after its settle delay, is known
   * while an operation counts. A board whose interface is away in its
   * window is waited for within the deadline, and the operation runs on the interface it comes back as. Rejects
   * with a DriverError on timeout or failure, and when no interface is present and none is awaited.
   */
  async operate<T>(
    boardId: string,
    operation: string,
    timeoutMs: number,
    run: (driver: Driver, target: DriverTarget, call: DriverCall) => Promise<T>,
    signal?: AbortSignal,
    options: OperateOptions = {},
  ): Promise<T> {
    const { slotId, followLeased = false } = options;
    const row = this.#row(boardId);
    const driver = this.#drivers.byFamily(row.family) ?? this.#drivers.fallback;
    // Counted before the refresh, so a removal it reports opens a window instead of taking the board offline.
    this.#operations.set(boardId, (this.#operations.get(boardId) ?? 0) + 1);
    try {
      return await withDeadline(
        this.#clock,
        operation,
        timeoutMs,
        async (call) => {
          await this.#refresh?.();
          const device = await this.#presentInterface(boardId, operation, call.signal, slotId);
          const target: DriverTarget = { port: device.tty, device };
          // A leased board's re-enumerations belong to its lease (power returns, the lease's window), not to the
          // driver, unless the caller's call ends with the chip in its firmware (`followLeased`).
          if (device.interfaceType !== "uart" && (followLeased || activeLeaseOf(this.#repo.db, boardId) === null)) {
            target.current = () => this.#nativeInterface(boardId, device.slot) ?? null;
          }
          return run(driver, target, call);
        },
        signal,
      );
    } finally {
      // The reset at the end of the operation may have taken the port off the bus already: hear of it while the
      // operation still counts, so the removal opens a window.
      await this.#refreshAfter(operation);
      const left = (this.#operations.get(boardId) ?? 1) - 1;
      if (left > 0) this.#operations.set(boardId, left);
      else this.#operations.delete(boardId);
    }
  }

  /**
   * Scans the devices once, as at the end of a driver operation, for an operation that ran outside one (`operation`
   * names it in the warning when the scan takes longer than REFRESH_TIMEOUT_MS): a removal it caused is heard of then.
   * Resolves true when the registry is up to date with the devices: the scan ended in time and read them (always,
   * without `refresh`); false when it failed or was given up.
   */
  async rescan(operation: string): Promise<boolean> {
    return this.#refreshAfter(operation);
  }

  /** The refresh at the end of an operation, given up after REFRESH_TIMEOUT_MS. Resolves whether it succeeded. */
  async #refreshAfter(operation: string): Promise<boolean> {
    const refresh = this.#refresh;
    if (refresh === undefined) return true;
    let handle: TimeoutHandle | undefined;
    const late = new Promise<"late">((resolve) => {
      handle = this.#clock.setTimeout(() => resolve("late"), REFRESH_TIMEOUT_MS);
    });
    const scanned = refresh().then(
      (read) => (read ? ("done" as const) : ("failed" as const)),
      (error: unknown) => {
        this.#logger.error("board registry: refresh failed:", error);
        return "failed" as const;
      },
    );
    try {
      const outcome = await Promise.race([scanned, late]);
      if (outcome === "late") {
        this.#logger.warn(
          `board registry: the device scan after ${operation} did not end within ${REFRESH_TIMEOUT_MS / 1000} s; the operation ends without it`,
        );
      }
      return outcome === "done";
    } finally {
      if (handle !== undefined) this.#clock.clearTimeout(handle);
    }
  }

  /** Whether an interface of the board is away in its re-enumeration window. */
  #reenumerating(boardId: string): boolean {
    return this.#windows.some((w) => w.owner.kind === "board" && w.owner.boardId === boardId);
  }

  /**
   * The board's preferred interface, once it is present: while it is away in its re-enumeration window, waits for
   * it to come back (or for the window to end, which rejects). Rejects with `signal`'s reason when it aborts.
   */
  async #presentInterface(
    boardId: string,
    operation: string,
    signal: AbortSignal,
    slotId?: string,
  ): Promise<SerialDevice> {
    for (;;) {
      if (signal.aborted) throw signal.reason;
      const device = this.preferredInterface(boardId, slotId);
      if (device !== undefined) return device;
      if (this.#stopped || !this.#reenumerating(boardId)) {
        throw new DriverError("failed", operation, `board ${boardId} has no interface present`);
      }
      await this.#presenceChange(signal);
    }
  }

  /** Resolves at the next change of interfaces or windows (#presenceChanged), or when `signal` aborts. */
  #presenceChange(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        this.#presenceWaiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      this.#presenceWaiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** Wakes the operations waiting for an interface of a board (#presentInterface). */
  #presenceChanged(): void {
    for (const waiter of [...this.#presenceWaiters]) waiter();
  }

  /**
   * The board's present native-USB interface in `slot`: what an operation on a native interface follows when the
   * board re-enumerates under it, which may come back as another type (firmware with its own USB stack, `usb-cdc`,
   * restarted into the ROM's download mode on USB-Serial/JTAG).
   */
  #nativeInterface(boardId: string, slot: string): SerialDevice | undefined {
    const present = this.#interfaces.get(boardId);
    for (const type of TUNNEL_ORDER) {
      const device = present?.get(type);
      if (device !== undefined && type !== "uart" && device.slot === slot) return device;
    }
    return undefined;
  }

  /**
   * Marks a driver operation as running on the board until the returned function is called, so a removed interface
   * waits 10 s before it counts as removed (plan KTD4). Cleanup (plan U15) holds it across its steps, between which
   * the board resets and re-enumerates.
   */
  busy(boardId: string): () => void {
    this.#operations.set(boardId, (this.#operations.get(boardId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.#operations.get(boardId) ?? 1) - 1;
      if (left > 0) this.#operations.set(boardId, left);
      else this.#operations.delete(boardId);
    };
  }

  /**
   * Cleanup found another board behind this board's interfaces (plan KTD20): the board loses them, so it goes
   * `offline` with `board.removed`, and each device is handled again as a new appearance, which probes it.
   */
  replaceBoard(boardId: string): void {
    const devices = [...(this.#interfaces.get(boardId)?.values() ?? [])];
    for (const window of this.#windows.filter((w) => w.owner.kind === "board" && w.owner.boardId === boardId)) {
      this.#closeWindow(window);
      window.finishActivity?.();
    }
    for (const device of devices) {
      this.#forget(device);
      this.#onInterface?.(boardId, device, false);
    }
    const last = devices.at(-1);
    if (last !== undefined) this.#interfaceGone(boardId, last, "board_replaced");
    for (const device of devices) this.#added(device);
  }

  #powerTarget(slotId: string) {
    return this.#repo.db
      .select({
        boardId: board.id,
        leaseId: lease.id,
        family: board.family,
        fingerprintKind: board.fingerprintKind,
        fingerprintValue: board.fingerprintValue,
      })
      .from(leaseItem)
      .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
      .innerJoin(board, eq(board.id, leaseItem.boardId))
      .where(and(eq(leaseItem.powerSlotId, slotId), isNull(lease.endedAt)))
      .get();
  }

  powerInterface(boardId: string, slotId: string) {
    const pending = this.#powerReturns.get(slotId);
    if (pending?.boardId === boardId && pending.candidate) return pending.candidate;
    return this.preferredInterface(boardId, slotId);
  }

  /** Identify a returning tty while the caller owns the serial port. A CDC appearance with
   * ambiguous descriptors becomes an interface of the lease only after its MAC matches. */
  async identifyPowerInterface(boardId: string, device: SerialDevice, signal: AbortSignal) {
    if (this.powerInterface(boardId, device.slot)?.key !== device.key) return;
    const pending = this.#powerReturns.get(device.slot);
    const row = this.#row(boardId);
    const driver = this.#drivers.byFamily(row.family) ?? this.#drivers.fallback;
    const descriptor = driver.fingerprintOf?.(device);
    if (!pending?.candidate && descriptor?.kind === "usb-serial") return { device, fingerprint: descriptor };

    // flash-id resets the chip after reading its MAC. A probe belongs to this power
    // action and follows matching firmware through the ROM bootloader or a USB gap.
    let read = this.#powerProbes.get(signal);
    if (!read || !pending || !isProbeSuccessor(read, pending, device, this.#clock.monotonic())) {
      const result = await withDeadline(
        this.#clock,
        "power fingerprint",
        this.#probeTimeoutMs,
        (call) => driver.probe({ device, port: device.tty }, call),
        signal,
      );
      if (signal.aborted) return;
      read = { device, result, expires: this.#clock.monotonic() + this.#graceMs };
      this.#powerProbes.set(signal, read);
    }
    const current = this.powerInterface(boardId, device.slot);
    if (!current) return;
    const gap = this.#powerReturns.get(device.slot);
    if (current.key !== read.device.key && (!gap || !isProbeSuccessor(read, gap, current, this.#clock.monotonic())))
      return;
    const { result } = read;
    const candidate = gap?.candidate?.key === current.key;
    this.#powerReturns.delete(current.slot);
    if (sameFingerprint(row, result.fingerprint)) {
      if (candidate) this.#attach(boardId, current, gap?.previous);
      if (read.device.interfaceType !== "uart" && result.fingerprint.kind === "mac") {
        const target = this.#powerTarget(current.slot);
        if (target?.boardId === boardId)
          this.#verifiedNative.set(boardId, { key: current.key, leaseId: target.leaseId, read });
      }
    } else {
      if (!candidate) {
        this.#forget(current);
        this.#onInterface?.(boardId, current, false);
      }
      await this.#identified(current, result, driver);
    }
    return { device: current, fingerprint: result.fingerprint };
  }

  // --- Devices that appear ----------------------------------------------------------------------------------

  #added(device: SerialDevice): void {
    if (this.#devices.has(device.key)) return;

    const window = this.#windows.find((w) => w.slot === device.slot);
    if (window !== undefined) {
      if (window.owner.kind === "probe") {
        // A device that re-enumerated during its probe (the probe reset it): the probe goes on with it, or, when
        // it finished meanwhile, its result is applied to the device now, first in the queue.
        const entry = window.owner.entry;
        this.#closeWindow(window);
        entry.device = device;
        this.#devices.set(device.key, { kind: "probe", entry });
        if (entry.state === "probed") {
          this.#queue.unshift(entry);
          this.#kick();
        }
        return;
      }
      const boardId = window.owner.boardId;
      const hint = this.#hint(device);
      const verified = this.#verifiedNative.get(boardId);
      const followsReset =
        verified &&
        verified.key === window.device.key &&
        verified.leaseId === window.leaseId &&
        this.#clock.monotonic() <= verified.read.expires &&
        device.usbPath === verified.read.device.usbPath;
      const verifiedFirmware = followsReset && sameUsbInterface(verified.read.device, device);
      const sameChip = hint !== null && sameFingerprint(this.#row(boardId), hint);
      if (
        followsReset &&
        verified.read.device.interfaceType === "usb-serial-jtag" &&
        device.interfaceType === "usb-cdc" &&
        hint?.kind !== "mac" &&
        this.#verifyLateReturn
      ) {
        // The ROM read established the chip MAC but did not identify this firmware tty.
        // Keep it out of the tunnel until the power verifier reads the MAC through CDC.
        this.#closeWindow(window);
        this.#powerReturns.set(device.slot, {
          boardId,
          leaseId: verified.leaseId,
          previous: window.device,
          candidate: device,
        });
        try {
          this.#verifyLateReturn(verified.leaseId, boardId, device.slot, verified.read.result.fingerprint);
        } finally {
          window.finishActivity?.();
        }
        return;
      }
      if (verifiedFirmware || hint === null || !isStrong(hint) || sameChip) {
        if (followsReset && (verifiedFirmware || sameChip)) verified.key = device.key;
        // The same board, even with another VID/PID (docs/spec.md, "Firmware that takes over native USB").
        this.#attach(boardId, device, window.device);
        this.#closeWindow(window);
        window.finishActivity?.();
        return;
      }
      // Its descriptors prove another board: the board of the window is gone from the slot.
      this.#closeWindow(window);
      this.#interfaceGone(boardId, window.device, "board_replaced");
      window.finishActivity?.();
    }

    const returning = this.#absentLeasedInSlot(device);
    if (returning !== undefined) {
      // A board whose lease outlived its absence (a manual hold, or a lease restart recovery kept) comes back to
      // the slot with the same USB identity: it returns to its lease without a probe (plan U10).
      if (this.#attach(returning, device) === true) {
        const row = this.#row(returning);
        this.#guard(() =>
          this.#engine.setBoardStatus(
            returning,
            returningStatus({ status: row.status, family: row.family, leased: true }),
          ),
        );
        this.#replaceInSlot(device, returning);
      }
      return;
    }

    const [first = this.#drivers.fallback] = this.#drivers.driversFor(device);
    const hint = first.fingerprintOf?.(device) ?? null;
    if (device.interfaceType !== "uart") {
      const target = this.#powerTarget(device.slot);
      if (target?.family === "esp" && (hint?.kind !== target.fingerprintKind || sameFingerprint(target, hint))) {
        const previous = this.#powerReturns.get(device.slot);
        const pending: PowerReturn = {
          ...previous,
          boardId: target.boardId,
          leaseId: target.leaseId,
          candidate: device,
        };
        if (
          device.interfaceType === "usb-serial-jtag" &&
          hint?.kind === "mac" &&
          previous?.departed?.usbPath === device.usbPath
        ) {
          pending.rom = { key: device.key, predecessor: previous.departed.key, mac: hint.value };
        }
        this.#powerReturns.set(device.slot, pending);
        return;
      }
    }
    this.#powerReturns.delete(device.slot);
    if (hint !== null) {
      const known = this.#byFingerprint(hint);
      // A board that comes back without an eFuse baseline gets it read in the probe queue instead.
      if (known !== undefined && !this.#needsBaseline(known)) {
        this.#link(known, device);
        return;
      }
    }
    if (first === this.#drivers.fallback) {
      const result: ProbeResult = {
        family: GENERIC_SERIAL,
        chip: null,
        fingerprint: hint ?? descriptorFingerprint(device),
        flashSize: null,
        hardware: null,
      };
      const boardId = this.#create(result, device);
      if (boardId === undefined) return;
      this.#guard(() => this.#engine.setBoardStatus(boardId, "unidentified"));
      this.#replaceInSlot(device, boardId);
      return;
    }
    const entry: ProbeEntry = {
      device,
      drivers: this.#drivers.driversFor(device).filter((driver) => driver !== this.#drivers.fallback),
      hint,
      state: "queued",
      controller: new AbortController(),
      candidate: undefined,
    };
    this.#devices.set(device.key, { kind: "probe", entry });
    this.#queue.push(entry);
    this.#kick();
  }

  /** The fingerprint the first matching driver reads from the device's USB descriptors, if any. */
  #hint(device: SerialDevice): Fingerprint | null {
    const [first = this.#drivers.fallback] = this.#drivers.driversFor(device);
    return first.fingerprintOf?.(device) ?? null;
  }

  /**
   * Links a device to a known board without a probe. A board that was absent comes back with the status
   * `returningStatus` gives; one that was present already gets another interface.
   */
  #link(row: BoardRow, device: SerialDevice): void {
    const wasAbsent = this.#attach(row.id, device);
    if (wasAbsent === undefined) return;
    if (wasAbsent) {
      const leased = activeLeaseOf(this.#repo.db, row.id) !== null;
      this.#guard(() =>
        this.#engine.setBoardStatus(row.id, returningStatus({ status: row.status, family: row.family, leased })),
      );
    }
    this.#replaceInSlot(device, row.id);
  }

  // --- The probe queue --------------------------------------------------------------------------------------

  #kick(): void {
    if (this.#running !== null || this.#stopped) return;
    const running = this.#drain().finally(() => {
      if (this.#running !== running) return;
      this.#running = null;
      // An entry queued while the drain was returning.
      if (this.#queue.length > 0) this.#kick();
    });
    this.#running = running;
  }

  async #drain(): Promise<void> {
    // Let the rest of the scan's events arrive, so the whole first scan is queued before the first probe.
    await Promise.resolve();
    for (;;) {
      if (this.#stopped) return;
      const entry = this.#next();
      if (entry === undefined) return;
      try {
        await this.#probe(entry);
      } catch (error) {
        this.#logger.error(`board registry: probe of ${describeDevice(entry.device)} failed:`, error);
      }
    }
  }

  /**
   * The next entry to probe: the oldest one whose descriptors prove no fingerprint, else the oldest one. A probe of
   * a UART interface can reveal the MAC that a native interface reports as its serial, so that interface is linked
   * afterwards without a second probe (plan KTD4).
   */
  #next(): ProbeEntry | undefined {
    let index = this.#queue.findIndex((entry) => entry.state === "probed");
    if (index < 0) index = this.#queue.findIndex((entry) => entry.hint === null);
    const [entry] = this.#queue.splice(Math.max(index, 0), 1);
    return entry;
  }

  async #probe(entry: ProbeEntry): Promise<void> {
    if (entry.outcome === undefined && !(await this.#runProbe(entry))) return;
    const outcome = entry.outcome;
    if (outcome === undefined || this.#stopped) return;
    entry.state = "probing";
    const device = entry.device;
    this.#devices.delete(device.key);
    let { result, driver } = outcome;
    if (result === null) {
      result = {
        family: GENERIC_SERIAL,
        chip: null,
        fingerprint: descriptorFingerprint(device),
        flashSize: null,
        hardware: null,
      };
      driver = this.#drivers.fallback;
    }

    const known = this.#byFingerprint(result.fingerprint);
    this.#resetCandidate(entry, known?.id);
    await this.#identified(device, result, driver, known);
  }

  async #identified(
    device: SerialDevice,
    result: ProbeResult,
    driver: Driver,
    known = this.#byFingerprint(result.fingerprint),
  ) {
    let boardId: string | undefined;
    let wasAbsent: boolean | undefined;
    if (known !== undefined) {
      if (
        (result.chip !== null && result.chip !== known.chip) ||
        (result.flashSize !== null && result.flashSize !== known.flashSize) ||
        result.hardware !== null
      ) {
        const { chip, flashSize } = result;
        this.#guard(() =>
          this.#engine.scheduler.run("updateBoard", (ctx) =>
            ctx.tx
              .update(board)
              .set({
                chip: chip ?? known.chip,
                flashSize: flashSize ?? known.flashSize,
                ...(result.hardware === null ? {} : { hardware: hardwareOf(result, ctx.now) }),
              })
              .where(eq(board.id, known.id))
              .run(),
          ),
        );
      }
      boardId = known.id;
      wasAbsent = this.#attach(known.id, device);
    } else {
      boardId = this.#create(result, device);
      wasAbsent = boardId === undefined ? undefined : true;
    }
    if (boardId === undefined || wasAbsent === undefined) return;
    this.#replaceInSlot(device, boardId);
    if (wasAbsent) await this.#settle(boardId, driver);
  }

  /**
   * Probes the entry's device and stores the outcome in the entry. Returns false when there is nothing to apply:
   * the device was linked to a known board instead, it is gone for good, the registry stopped, or it is away in
   * its window (the entry is then `probed` and is queued again when the device comes back).
   */
  async #runProbe(entry: ProbeEntry): Promise<boolean> {
    entry.state = "probing";
    if (entry.hint !== null) {
      const known = this.#byFingerprint(entry.hint);
      if (known !== undefined) {
        this.#devices.delete(entry.device.key);
        if (!this.#needsBaseline(known)) {
          this.#link(known, entry.device);
          return false;
        }
        if (this.#attach(known.id, entry.device) === true) {
          this.#replaceInSlot(entry.device, known.id);
          await this.#settle(known.id, this.#drivers.byFamily(known.family) ?? this.#drivers.fallback);
        }
        return false;
      }
    }
    const candidate = this.#candidate(entry.device);
    entry.candidate = candidate;
    // A `cleaning` candidate (a cleanup the restart left) stays `cleaning`: its cleanup waits for this probe.
    if (candidate !== undefined && this.#row(candidate).status !== "cleaning") {
      this.#guard(() => this.#engine.setBoardStatus(candidate, "probing"));
    }

    let result: ProbeResult | null = null;
    let driver: Driver = this.#drivers.fallback;
    for (const each of entry.drivers) {
      try {
        const device = entry.device;
        // The entry follows its device through a re-enumeration (see #added), and the driver through the entry.
        const current = () => {
          const tracked = this.#devices.get(entry.device.key);
          return tracked?.kind === "probe" && tracked.entry === entry ? entry.device : null;
        };
        result = await withDeadline(
          this.#clock,
          "probe",
          this.#probeTimeoutMs,
          (call) => each.probe({ port: device.tty, device, current }, call),
          entry.controller.signal,
        );
        driver = each;
        break;
      } catch (error) {
        if (entry.controller.signal.aborted || this.#stopped) break;
        const message = error instanceof Error ? error.message : String(error);
        this.#logger.warn(`probe of ${describeDevice(entry.device)} by the ${each.family} driver failed: ${message}`);
      }
    }
    // A shutdown writes nothing: the database may be closed by now.
    if (this.#stopped) return false;
    if (entry.controller.signal.aborted) {
      this.#resetCandidate(entry, undefined);
      return false;
    }
    entry.outcome = { result, driver };
    if (this.#windows.some((w) => w.owner.kind === "probe" && w.owner.entry === entry)) {
      // The probe ended while its device is away (esptool's reset at the end of a probe re-enumerates native USB):
      // its result waits for the device to come back, and is dropped with the window.
      entry.state = "probed";
      return false;
    }
    return true;
  }

  /**
   * The entry's candidate, still `probing` (or `cleaning`, waiting for the probe) and absent, goes (back) to
   * `offline`, unless it is the board `except`.
   */
  #resetCandidate(entry: ProbeEntry, except: string | undefined): void {
    const candidate = entry.candidate;
    if (candidate === undefined || candidate === except || this.isPresent(candidate)) return;
    this.#guard(() => {
      const status = this.#row(candidate).status;
      if (status === "probing" || status === "cleaning") this.#engine.setBoardStatus(candidate, "offline");
    });
  }

  /**
   * The board a probe in this slot is most likely to find again: one with no interface present and no active
   * lease, whose interface of this kind and USB ID was last seen in this slot, and that is not `tainted`; of several,
   * a `cleaning` one (a cleanup a restart left), then the one seen last. It shows `probing` while the probe runs
   * (`offline` → `probing`); a `cleaning` one stays `cleaning`, its cleanup waiting for the probe.
   */
  #candidate(device: SerialDevice): string | undefined {
    const rows = this.#repo.db
      .select({ boardId: boardInterface.boardId, status: board.status, lastSeenAt: boardInterface.lastSeenAt })
      .from(boardInterface)
      .innerJoin(board, eq(board.id, boardInterface.boardId))
      .where(
        and(
          eq(boardInterface.slotId, device.slot),
          eq(boardInterface.type, device.interfaceType),
          eq(boardInterface.vid, device.vid),
          eq(boardInterface.pid, device.pid),
        ),
      )
      .all()
      .sort(
        (a, b) =>
          Number(b.status === "cleaning") - Number(a.status === "cleaning") ||
          b.lastSeenAt.getTime() - a.lastSeenAt.getTime(),
      );
    return rows.find(
      (row) =>
        row.status !== "tainted" && !this.isPresent(row.boardId) && activeLeaseOf(this.#repo.db, row.boardId) === null,
    )?.boardId;
  }

  /**
   * Gives a board that just came (back) its status: first, for a family whose driver reads eFuses, its eFuse
   * baseline when it has none (in `probing`; a failure makes it `error` with detail `efuse_baseline_failed`), then
   * the status `returningStatus` gives. A `cleaning` board (a cleanup a restart left) gets no baseline here: its
   * cleanup's eFuse step takes the dump as the baseline, and going `probing` would void that cleanup.
   */
  async #settle(boardId: string, driver: Driver): Promise<void> {
    const row = this.#row(boardId);
    const leased = activeLeaseOf(this.#repo.db, boardId) !== null;
    const readEfuse = driver.readEfuse;
    if (
      !leased &&
      row.status !== "tainted" &&
      row.status !== "cleaning" &&
      readEfuse !== undefined &&
      row.efuseBaseline === null
    ) {
      if (row.status !== "probing") this.#guard(() => this.#engine.setBoardStatus(boardId, "probing"));
      let dump: unknown;
      try {
        dump = await this.operate(
          boardId,
          "readEfuse",
          this.#efuseTimeoutMs,
          (_driver, target, call) => readEfuse.call(driver, target, call),
          this.#stopping.signal,
        );
      } catch (error) {
        if (this.#stopped || !this.isPresent(boardId)) return;
        const message = error instanceof Error ? error.message : String(error);
        this.#logger.warn(`eFuse baseline of board ${boardId} failed: ${message}`);
        this.#guard(() => this.#engine.setBoardStatus(boardId, "error", "efuse_baseline_failed"));
        return;
      }
      if (this.#stopped || !this.isPresent(boardId)) return;
      this.#engine.scheduler.run("efuseBaseline", (ctx) =>
        ctx.tx
          .update(board)
          .set({ efuseBaseline: dump ?? null, efuseBaselineAt: ctx.now })
          .where(eq(board.id, boardId))
          .run(),
      );
    }
    if (this.#stopped || !this.isPresent(boardId)) return;
    const status = returningStatus({ status: this.#row(boardId).status, family: row.family, leased });
    this.#guard(() => this.#engine.setBoardStatus(boardId, status));
  }

  // --- Devices that go away ---------------------------------------------------------------------------------

  #removed(device: SerialDevice): void {
    const pending = this.#powerReturns.get(device.slot);
    if (pending?.candidate?.key === device.key) {
      pending.departed = device;
      delete pending.candidate;
      return;
    }
    const tracked = this.#devices.get(device.key);
    if (tracked === undefined) return;
    this.#devices.delete(device.key);

    if (tracked.kind === "probe") {
      const entry = tracked.entry;
      const queued = this.#queue.indexOf(entry);
      if (queued >= 0) this.#queue.splice(queued, 1);
      if (entry.state === "queued") {
        // A `cleaning` board that waited for this probe (see reconcile) is not coming back with it.
        const candidate = this.#candidate(device);
        if (candidate !== undefined && this.#row(candidate).status === "cleaning" && !this.awaitsProbe(candidate)) {
          this.#guard(() => this.#engine.setBoardStatus(candidate, "offline"));
        }
        return;
      }
      // Gone during its probe, which may have reset it: it gets the same 10 s as a known board (plan KTD4). A
      // probe that has finished keeps its result until then; when the window ends, the result is dropped.
      this.#openWindow({ slot: device.slot, device, owner: { kind: "probe", entry } }, () => {
        entry.controller.abort();
        if (entry.state === "probed") this.#resetCandidate(entry, undefined);
      });
      return;
    }

    const boardId = tracked.boardId;
    const present = this.#interfaces.get(boardId);
    if (present?.get(device.interfaceType)?.key === device.key) present.delete(device.interfaceType);
    this.#onInterface?.(boardId, device, false);
    const active = activeLeaseOf(this.#repo.db, boardId);
    if (active && this.#powerTarget(device.slot)?.boardId === boardId) {
      const gap: PowerReturn = { leaseId: active.id, boardId, previous: device, departed: device };
      // The proof may already have attached the ROM tty while the logical port was
      // reopening. Preserve its link to firmware if CDC returns before HTTP completion.
      const verified = this.#verifiedNative.get(boardId);
      if (
        device.interfaceType === "usb-serial-jtag" &&
        verified?.key === device.key &&
        verified.leaseId === active.id &&
        this.#clock.monotonic() <= verified.read.expires &&
        verified.read.result.fingerprint.kind === "mac"
      ) {
        gap.rom = {
          key: device.key,
          predecessor: verified.read.device.key,
          mac: verified.read.result.fingerprint.value,
        };
      }
      this.#powerReturns.set(device.slot, gap);
      return;
    }
    const waits = removalWaits({
      interfaceType: device.interfaceType,
      leased: active !== null,
      operation: (this.#operations.get(boardId) ?? 0) > 0,
    });
    if (!waits) {
      this.#interfaceGone(boardId, device, "board_removed");
      return;
    }
    const leaseId = active?.id ?? null;
    const activity = leaseId
      ? { finishActivity: this.#engine.beginBoardActivity(leaseId, "reenumerating", { kind: "away", boardId }) }
      : {};
    this.#openWindow({ slot: device.slot, device, owner: { kind: "board", boardId }, leaseId, ...activity }, () =>
      this.#interfaceGone(boardId, device, "board_removed"),
    );
  }

  #openWindow(spec: Omit<Window, "handle" | "leaseId"> & { leaseId?: string | null }, expire: () => void): Window {
    const window: Window = { ...spec, leaseId: spec.leaseId ?? null, handle: undefined as unknown as TimeoutHandle };
    window.handle = this.#clock.setTimeout(() => {
      const index = this.#windows.indexOf(window);
      if (index < 0 || this.#stopped) return;
      this.#windows.splice(index, 1);
      try {
        expire();
      } catch (error) {
        this.#logger.error("board registry: re-enumeration window failed:", error);
      } finally {
        window.finishActivity?.();
        this.#presenceChanged();
      }
    }, this.#graceMs);
    this.#windows.push(window);
    return window;
  }

  #closeWindow(window: Window): void {
    const index = this.#windows.indexOf(window);
    if (index >= 0) this.#windows.splice(index, 1);
    this.#clock.clearTimeout(window.handle);
    this.#presenceChanged();
  }

  /**
   * An interface of a board counts as gone. A board that keeps another interface gets `board.interface_changed`;
   * one that has none left becomes `offline` (a `tainted` one stays `tainted`) with `board.removed`, and its active
   * lease ends with `reason`, unless it is a manual hold, which outlives the board's absence (plan R9).
   */
  #interfaceGone(boardId: string, device: SerialDevice, reason: "board_removed" | "board_replaced"): void {
    if (this.isPresent(boardId)) {
      this.#emitInterfaceChanged(boardId);
      return;
    }
    const row = this.#row(boardId);
    if (row.status !== "tainted" && row.status !== "offline") {
      this.#guard(() => this.#engine.setBoardStatus(boardId, "offline"));
    }
    this.#engine.scheduler.run("boardRemoved", (ctx) => {
      ctx.tx.update(board).set({ lastSeenAt: ctx.now }).where(eq(board.id, boardId)).run();
      ctx.emit({ type: "board.removed", boardId, data: { boardId } });
    });
    this.#logger.info(`board removed: ${boardId} from slot ${device.slot}`);
    const active = activeLeaseOf(this.#repo.db, boardId);
    if (active !== null && active.mode !== "hold") {
      this.#guard(() => this.#engine.endLease(active.id, reason, { boardId }));
    }
  }

  /**
   * A device in a slot turned out to be `boardId`: any other board with an active lease that is not a hold, no
   * interface present, and an interface last seen in that slot was replaced, and its lease ends `board_replaced`
   * (docs/spec.md, "Flow after plug-in", step 5).
   */
  #replaceInSlot(device: SerialDevice, boardId: string): void {
    const pinned = this.#powerTarget(device.slot);
    if (pinned && pinned.boardId !== boardId) {
      if (!this.preferredInterface(pinned.boardId))
        this.#guard(() => this.#engine.setBoardStatus(pinned.boardId, "offline"));
      this.#guard(() => this.#engine.endLease(pinned.leaseId, "board_replaced", { boardId: pinned.boardId }));
    }
    const others = this.#repo.db
      .select({ boardId: boardInterface.boardId })
      .from(boardInterface)
      .where(eq(boardInterface.slotId, device.slot))
      .all();
    for (const { boardId: other } of others) {
      if (other === boardId || this.isPresent(other)) continue;
      const active = activeLeaseOf(this.#repo.db, other);
      if (active === null) continue;
      if (active.mode === "hold") continue;
      this.#logger.warn(
        `board ${other} in slot ${device.slot} was replaced by board ${boardId}; lease ${active.id} ends`,
      );
      this.#guard(() => this.#engine.endLease(active.id, "board_replaced", { boardId: other }));
    }
  }

  /**
   * An absent board with an active lease whose interface of the device's kind was last seen in its slot with the
   * same VID/PID and USB serial (plan U10: leased boards are matched by slot and USB serial only), unless the
   * device's descriptors prove another fingerprint.
   */
  #absentLeasedInSlot(device: SerialDevice): string | undefined {
    if (this.#repo.db.select().from(slot).where(eq(slot.id, device.slot)).get()?.powerState === "off") return undefined;
    const rows = this.#repo.db
      .select({ boardId: boardInterface.boardId, usbSerial: boardInterface.usbSerial })
      .from(boardInterface)
      .where(
        and(
          eq(boardInterface.slotId, device.slot),
          eq(boardInterface.type, device.interfaceType),
          eq(boardInterface.vid, device.vid),
          eq(boardInterface.pid, device.pid),
        ),
      )
      .all();
    const hint = this.#hint(device);
    return rows.find(
      (row) =>
        this.#row(row.boardId).status !== "power_cycling" &&
        row.usbSerial === device.serial &&
        !this.isPresent(row.boardId) &&
        activeLeaseOf(this.#repo.db, row.boardId) !== null &&
        (hint === null || !isStrong(hint) || sameFingerprint(this.#row(row.boardId), hint)),
    )?.boardId;
  }

  // --- Writes -----------------------------------------------------------------------------------------------

  /**
   * Adds a new board in `probing` with the device as its first interface, its default settings and an empty
   * odometer, and emits `board.added`. Returns its ID.
   */
  #create(result: ProbeResult, device: SerialDevice): string | undefined {
    let boardId: string | undefined;
    try {
      boardId = this.#engine.scheduler.run("addBoard", (ctx) => {
        let id: string | undefined;
        for (let attempt = 0; attempt < MAX_ID_ATTEMPTS && id === undefined; attempt++) {
          const candidate = boardIdFor(result.family, result.chip, result.fingerprint, attempt);
          if (ctx.tx.select({ id: board.id }).from(board).where(eq(board.id, candidate)).get() === undefined) {
            id = candidate;
          }
        }
        if (id === undefined)
          throw new Error(`no free board ID for ${result.fingerprint.kind} ${result.fingerprint.value}`);
        ctx.tx
          .insert(board)
          .values({
            id,
            family: result.family,
            chip: result.chip,
            fingerprintKind: result.fingerprint.kind,
            fingerprintValue: result.fingerprint.value,
            status: "probing",
            recoverable: device.interfaceType === "uart",
            flashSize: result.flashSize,
            hardware: hardwareOf(result, ctx.now),
            lastSlotId: device.slot,
            firstSeenAt: ctx.now,
            lastSeenAt: ctx.now,
          })
          .run();
        ctx.tx.insert(boardSettings).values({ boardId: id, updatedAt: ctx.now }).run();
        ctx.tx
          .insert(boardHealth)
          .values({ boardId: id, scope: isStrong(result.fingerprint) ? "fingerprint" : "slot", since: ctx.now })
          .run();
        this.#writeInterface(ctx.tx, id, device, ctx.now);
        this.#present(id, device);
        ctx.emit({ type: "board.added", boardId: id, data: { board: this.#view(ctx.tx, id) } });
        return id;
      });
    } catch (error) {
      if (boardId === undefined) this.#forget(device);
      throw error;
    }
    this.#devices.set(device.key, { kind: "board", boardId });
    this.#onInterface?.(boardId, device, true);
    const what = result.chip === null ? result.family : `${result.family} ${result.chip}`;
    this.#logger.info(
      `board added: ${boardId}, ${what}, ${result.fingerprint.kind} ${result.fingerprint.value}, ${device.interfaceType} in slot ${device.slot} on ${device.tty}`,
    );
    return boardId;
  }

  /**
   * Makes the device an interface of the board: writes the interface row (one per kind of interface), the board's
   * last slot and `recoverable` (true once the board has a UART interface), and emits `board.added` when the
   * board was absent, or `board.interface_changed` when it was present and shows its interfaces differently now
   * (`previous` is the appearance that went away in a re-enumeration window). Returns whether the board was
   * absent, or undefined when the device was ignored because the board already has an interface of that kind
   * present on another device.
   */
  #attach(boardId: string, device: SerialDevice, previous?: SerialDevice): boolean | undefined {
    const other = this.#interfaces.get(boardId)?.get(device.interfaceType);
    if (other !== undefined && other.key !== device.key) {
      this.#logger.warn(
        `device ignored: ${describeDevice(device)}, because board ${boardId} already has a ${device.interfaceType} interface on ${describeDevice(other)}`,
      );
      return undefined;
    }
    const wasAbsent = !this.isPresent(boardId);
    const changed = !wasAbsent && (previous === undefined || differs(previous, device));
    this.#present(boardId, device);
    this.#devices.set(device.key, { kind: "board", boardId });
    try {
      this.#engine.scheduler.run("attachInterface", (ctx) => {
        this.#writeInterface(ctx.tx, boardId, device, ctx.now);
        if (wasAbsent && !previous)
          ctx.emit({ type: "board.added", boardId, data: { board: this.#view(ctx.tx, boardId) } });
        else if (wasAbsent || changed) this.#emitInterfaceChangedIn(ctx, boardId);
      });
    } catch (error) {
      this.#forget(device);
      throw error;
    }
    this.#onInterface?.(boardId, device, true, previous);
    if (wasAbsent || changed) {
      this.#logger.info(`board ${boardId}: ${device.interfaceType} interface in slot ${device.slot} on ${device.tty}`);
    }
    return wasAbsent;
  }

  #writeInterface(tx: Transaction, boardId: string, device: SerialDevice, now: Date): void {
    tx.insert(boardInterface)
      .values({
        boardId,
        type: device.interfaceType,
        slotId: device.slot,
        vid: device.vid,
        pid: device.pid,
        usbSerial: device.serial,
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: [boardInterface.boardId, boardInterface.type],
        set: { slotId: device.slot, vid: device.vid, pid: device.pid, usbSerial: device.serial, lastSeenAt: now },
      })
      .run();
    const preferred = this.preferredInterface(boardId) ?? device;
    const row = tx.select({ recoverable: board.recoverable }).from(board).where(eq(board.id, boardId)).get();
    tx.update(board)
      .set({
        lastSlotId: preferred.slot,
        lastSeenAt: now,
        recoverable: (row?.recoverable ?? false) || device.interfaceType === "uart",
      })
      .where(eq(board.id, boardId))
      .run();
  }

  #present(boardId: string, device: SerialDevice): void {
    let present = this.#interfaces.get(boardId);
    if (present === undefined) {
      present = new Map();
      this.#interfaces.set(boardId, present);
    }
    present.set(device.interfaceType, device);
    this.#presenceChanged();
  }

  #forget(device: SerialDevice): void {
    this.#devices.delete(device.key);
    for (const [boardId, present] of this.#interfaces) {
      if (present.get(device.interfaceType)?.key === device.key) present.delete(device.interfaceType);
      if (present.size === 0) this.#interfaces.delete(boardId);
    }
  }

  #emitInterfaceChanged(boardId: string): void {
    this.#engine.scheduler.run("interfaceChanged", (ctx) => this.#emitInterfaceChangedIn(ctx, boardId));
  }

  #emitInterfaceChangedIn(ctx: CommandContext, boardId: string): void {
    const view = this.#view(ctx.tx, boardId);
    const leaseId = activeLeaseOf(ctx.tx, boardId)?.id ?? null;
    const interfaces: BoardInterface[] = view.interfaces;
    const tunnel = this.preferredInterface(boardId)?.interfaceType ?? null;
    ctx.emit({
      type: "board.interface_changed",
      boardId,
      leaseId,
      data: { boardId, leaseId, interfaces, interface: tunnel },
    });
  }

  #view(q: Queryable, boardId: string) {
    const [view] = boardViews(q, this.#engine, [boardId], this);
    if (view === undefined) throw new Error(`no board ${boardId}`);
    return view;
  }

  #row(boardId: string): BoardRow {
    const row = this.#repo.db.select().from(board).where(eq(board.id, boardId)).get();
    if (row === undefined) throw new Error(`no board ${boardId}`);
    return row;
  }

  #byFingerprint(fingerprint: Fingerprint): BoardRow | undefined {
    return this.#repo.db
      .select()
      .from(board)
      .where(and(eq(board.fingerprintKind, fingerprint.kind), eq(board.fingerprintValue, fingerprint.value)))
      .get();
  }

  /**
   * Whether a board coming back must have its eFuse baseline read first: it has none, is absent, has no active
   * lease, is not `tainted`, and its driver reads eFuses.
   */
  #needsBaseline(row: BoardRow): boolean {
    return (
      row.efuseBaseline === null &&
      row.status !== "tainted" &&
      !this.isPresent(row.id) &&
      this.#drivers.byFamily(row.family)?.readEfuse !== undefined &&
      activeLeaseOf(this.#repo.db, row.id) === null
    );
  }

  /** Runs an engine call whose failure must not stop the registry, and logs it. */
  #guard(run: () => unknown): void {
    try {
      run();
    } catch (error) {
      this.#logger.error("board registry:", error);
    }
  }
}
