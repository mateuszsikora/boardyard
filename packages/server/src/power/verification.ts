// Automatic power verification (plan U29, docs/spec.md "Automatic power verification", docs/decisions/boards.md):
// whether switching a slot's port off cuts the board's power, learnt from the board itself. The idle firmware's
// heartbeat carries the board's uptime; the port goes off for two seconds and on again, and an uptime that kept
// counting means VBUS kept flowing (the hub only dropped the data lines), so the slot gets verdict `none`; an uptime
// that started over means the board lost power, so the slot gets `per-port` and the `uhubctl` backend, or `ganged`
// when boards in other ports of the hub went away meanwhile. One slot per hub is tested, and the hub's other slots
// take its verdict: on a hub that keeps VBUS on, a board that does not reconnect after its port comes back on (an
// ESP32 on a CH340 on a faulty USB cable did) stays away until it is plugged in again. A test runs only while nothing
// under the hub is busy, and holds every board under it meanwhile, since a hub that switches its ports together cuts
// them all. Documented in docs/features/power-technical.md.

import { BoardyardError, type InterfaceType, type PowerVerdict, type SlotPower } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { checkKind } from "../cleanup/healthcheck.ts";
import { type ConsoleOpener, waitForHeartbeat } from "../cleanup/idle-console.ts";
import type { IdleImages } from "../cleanup/idle-firmware.ts";
import type { IdleHeartbeat } from "../cleanup/idle-heartbeat.ts";
import type { Clock } from "../clock.ts";
import type { Repository } from "../db/repository.ts";
import { board, boardSettings, slot } from "../db/schema.ts";
import { childPath, isRootHub, type SerialDevice } from "../devices/topology.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import { POWER_VERIFICATION } from "../leases/unavailable.ts";
import type { Logger } from "../log.ts";
import type { PortSwitch } from "./uhubctl.ts";

/** How long the port stays off (docs/spec.md: 2 s). */
export const VERIFY_OFF_MS = 2_000;

/** How long the board has to send a heartbeat again after the port is back on. */
export const VERIFY_RETURN_MS = 30_000;

/** How often the verifier looks for slots to verify. */
export const VERIFY_INTERVAL_MS = 60_000;

/**
 * How long after the port comes back on a device that went away under the hub still counts for ganged switching:
 * the UH720 reports a port's disconnect only when the port is switched on again.
 */
export const GANGED_GRACE_MS = 2_000;

/** How many times a slot the owner asked to check again is tried before it is left `unverified`. */
export const RECHECK_ATTEMPTS = 3;

/** Board statuses under a hub that keep a test off it: a test may cut their power. */
const BUSY_STATUSES = new Set(["leased", "cleaning", "power_cycling", "probing"]);

/** Board statuses under a hub that a test holds (`probing`), so no lease takes those boards meanwhile. */
const HELD_STATUSES = new Set(["free", "unidentified"]);

/** Seconds the uptime may be off from the expected one: whole seconds on the board, heartbeats a second apart. */
const SLACK_SECONDS = 2;

/**
 * The uptime a board needs before its test: a board that started a moment ago would look the same whether the port
 * cut its power or not.
 */
export const MIN_UPTIME_SECONDS = 10;

/** What the verifier needs from the rest of the server. */
export type VerifierBoards = {
  /** The board's interfaces present now, with their slots and USB paths; empty while it has none. */
  interfacesOf(boardId: string): { slot: string; type: InterfaceType; usbPath: string }[];
  /** Opens the board's console, as the healthcheck does. */
  console(boardId: string): ConsoleOpener;
  /** Runs `use` with the board's console to itself (FreeBoardHealthcheck.withConsole). */
  withConsole<T>(boardId: string, use: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** Counts as a driver operation on the board, so the registry waits for its re-enumeration (BoardRegistry.busy). */
  busy(boardId: string): () => void;
};

export type PowerVerifierOptions = {
  repo: Repository;
  engine: LeaseEngine;
  ports: PortSwitch;
  boards: VerifierBoards;
  images: IdleImages;
  clock: Clock;
  logger: Logger;
  intervalMs?: number;
  offMs?: number;
  returnMs?: number;
};

/** How one verification ended: a verdict stored, or why none was. */
export type VerifyOutcome =
  | { kind: "verdict"; verdict: Verdict }
  | { kind: "skipped"; reason: string }
  | { kind: "inconclusive"; reason: string };

type Reading = { heartbeat: IdleHeartbeat; at: number };

/**
 * Which board a hub is tested under first: a chip's own USB-Serial/JTAG reconnects after the port comes back on
 * whether or not it lost power, while a UART bridge depends on its own USB chip and cable to come back (one did not on
 * a faulty cable).
 */
const INTERFACE_RANK: Record<InterfaceType, number> = { "usb-serial-jtag": 0, "usb-cdc": 1, uart: 2 };

type Next = { kind: "inherit"; slotId: string; from: string; verdict: Verdict } | { kind: "test"; slotId: string };
type Verdict = Exclude<PowerVerdict, "unverified">;

/**
 * Verifies the power of slots with verdict `unverified`, one slot at a time: every interval on its own, and at once
 * for a slot the owner asks to check again (`recheck`). A slot is tested only under a free ESP board that runs the
 * idle firmware and has no interface in another slot (which would keep it powered); the board is `probing` meanwhile.
 * On its own the verifier tests one slot per hub, the one whose board has the most reliable USB (INTERFACE_RANK),
 * and gives the hub's other unverified slots the verdict of a slot of the same hub that has one. A test after which
 * the board did not come back stops the automatic tests of that hub until the server restarts or the hub is plugged
 * in again; `recheck` still tests it.
 */
export class PowerVerifier {
  readonly #options: PowerVerifierOptions;
  readonly #intervalMs: number;
  readonly #offMs: number;
  readonly #returnMs: number;
  readonly #stopping = new AbortController();
  /** Slots the owner asked to check again, in order. */
  readonly #requested: string[] = [];
  /** The board each slot was tested under without a verdict: not tested again automatically while it stays there. */
  readonly #inconclusive = new Map<string, string>();
  /** The board each slot found too young for its test last time; young twice is no verdict. */
  readonly #young = new Map<string, string>();
  /** Hubs whose automatic tests stopped: a test switched a port and gave no verdict. */
  readonly #blocked = new Set<string>();
  /**
   * Slots the owner asked to check again that have no verdict of their own yet, with the tries so far: they take no
   * verdict from their hub, and are tried again in later rounds after a test that waits (`skipped`).
   */
  readonly #manual = new Map<string, number>();
  /** The slot whose test gave each inherited verdict. */
  readonly #testedIn = new Map<string, string>();
  /** Whether the running test has switched its port. */
  #switched = false;
  /** Devices that went away during a running test: USB path and monotonic time; read for ganged switching. */
  #watch: Map<string, number> | null = null;
  #timer: ReturnType<Clock["setTimeout"]> | undefined;
  #running: Promise<void> | null = null;

  constructor(options: PowerVerifierOptions) {
    this.#options = options;
    this.#intervalMs = options.intervalMs ?? VERIFY_INTERVAL_MS;
    this.#offMs = options.offMs ?? VERIFY_OFF_MS;
    this.#returnMs = options.returnMs ?? VERIFY_RETURN_MS;
  }

  /** Looks for slots to verify every interval from now on. */
  start(): void {
    if (this.#stopping.signal.aborted || this.#timer !== undefined) return;
    this.#timer = this.#options.clock.setTimeout(() => {
      this.#timer = undefined;
      this.#kick();
      this.start();
    }, this.#intervalMs);
  }

  /** Stops the timer and a running test (which switches its port back on first); resolves once it has returned. */
  async stop(): Promise<void> {
    this.#stopping.abort(new Error("the server is stopping"));
    if (this.#timer !== undefined) this.#options.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#running;
  }

  /** A device went away: a test running now counts it towards ganged switching. */
  deviceRemoved(device: SerialDevice): void {
    this.#watch?.set(device.usbPath, this.#options.clock.monotonic());
  }

  /**
   * After a restart: a slot a test switched off (state `off` while `unverified`, written before the switch) when the
   * server died is switched on again, and its state goes back to `unknown`.
   */
  async recover(): Promise<void> {
    const { repo, ports, engine, logger } = this.#options;
    const left = repo.db
      .select()
      .from(slot)
      .all()
      .filter((row) => row.powerVerdict === "unverified" && row.powerState === "off");
    for (const row of left) {
      try {
        await ports.set({ hubPath: row.hubPath, port: row.port }, "on");
        engine.scheduler.run("slotPowerRecovered", (ctx) =>
          ctx.tx.update(slot).set({ powerState: "unknown" }).where(eq(slot.id, row.id)).run(),
        );
        logger.info(`power verification: switched slot ${row.id} back on after a test the restart cut short`);
      } catch (error) {
        logger.error(`power verification: cannot switch slot ${row.id} back on:`, error);
      }
    }
  }

  /** A hub appeared at a path: what was learnt about its slots starts over (see recordHub). */
  hubAdded(hubPath: string): void {
    this.#blocked.delete(hubPath);
    for (const slotId of [...this.#inconclusive.keys()]) {
      if (this.#hubOf(slotId) === hubPath) this.#inconclusive.delete(slotId);
    }
  }

  /**
   * The owner's "check again": the slot goes back to `unverified` (backend `none`, state `unknown`) with
   * `slot.power`, and is tested as soon as the verifier is free. Throws `not_found` for an unknown slot and
   * `board_unavailable` when no board in it can be tested now. Returns the slot's power as it is now.
   */
  recheck(slotId: string): SlotPower {
    const { engine } = this.#options;
    const row = this.#slot(slotId);
    if (row === undefined) throw new BoardyardError("not_found", { message: `No slot ${slotId}.` });
    const candidate = this.#candidate(slotId);
    if (candidate.boardId === undefined) {
      throw new BoardyardError("board_unavailable", {
        message: `Slot ${slotId} cannot be tested now: ${candidate.reason}.`,
        details: { slotId },
      });
    }
    const power: SlotPower = { backend: "none", verdict: "unverified", state: "unknown" };
    engine.scheduler.run("resetSlotPower", (ctx) => {
      ctx.tx
        .update(slot)
        .set({ powerBackend: "none", powerVerdict: "unverified", powerVerdictAt: null, powerState: "unknown" })
        .where(eq(slot.id, slotId))
        .run();
      ctx.emit({ type: "slot.power", data: { slotId, power } });
    });
    this.#inconclusive.delete(slotId);
    this.#manual.set(slotId, 0);
    if (!this.#requested.includes(slotId)) this.#requested.push(slotId);
    this.#kick();
    return power;
  }

  /** Runs the requested slots, then every other `unverified` slot that can be tested, unless one run is going. */
  #kick(): void {
    if (this.#running !== null || this.#stopping.signal.aborted) return;
    const running = this.#round()
      .catch((error: unknown) => this.#options.logger.error("power verification:", error))
      .finally(() => {
        if (this.#running === running) this.#running = null;
        if (this.#requested.length > 0) this.#kick();
      });
    this.#running = running;
  }

  async #round(): Promise<void> {
    /** Slots tested in this round already, whatever came of it. */
    const tried = new Set<string>();
    for (;;) {
      if (this.#stopping.signal.aborted) return;
      const requested = this.#requested.shift();
      if (requested !== undefined) {
        tried.add(requested);
        await this.verify(requested);
        continue;
      }
      const next = this.#next(tried);
      if (next === undefined) return;
      tried.add(next.slotId);
      if (next.kind === "inherit") {
        this.#store(next.slotId, next.verdict);
        this.#testedIn.set(next.slotId, next.from);
        this.#options.logger.info(
          `power verification of slot ${next.slotId}: ${next.verdict}, as slot ${next.from} of the same hub`,
        );
      } else {
        await this.verify(next.slotId);
      }
    }
  }

  /**
   * What the round does next on its own: an unverified slot of a hub with a verdict takes it; else the unverified
   * slot of a hub without one, and not stopped, whose board is the best to test (INTERFACE_RANK), unless that board
   * gave no verdict in it before.
   */
  #next(tried: ReadonlySet<string>): Next | undefined {
    const rows = this.#options.repo.db.select().from(slot).all();
    const unverified = rows.filter((row) => row.powerVerdict === "unverified" && !tried.has(row.id));
    // The owner's re-check that waited (a board that had just started) is tried again first, its own way.
    for (const row of unverified) {
      if ((this.#manual.get(row.id) ?? RECHECK_ATTEMPTS) < RECHECK_ATTEMPTS) return { kind: "test", slotId: row.id };
    }
    for (const row of unverified) {
      if (this.#manual.has(row.id)) continue;
      const known = rows.find((other) => other.hubPath === row.hubPath && other.powerVerdict !== "unverified");
      if (known !== undefined && known.powerVerdict !== "unverified") {
        const from = this.#testedIn.get(known.id) ?? known.id;
        return { kind: "inherit", slotId: row.id, from, verdict: known.powerVerdict };
      }
    }
    let best: { slotId: string; rank: number } | undefined;
    for (const row of unverified) {
      if (this.#blocked.has(row.hubPath) || this.#manual.has(row.id)) continue;
      const { boardId } = this.#candidate(row.id);
      if (boardId === undefined || this.#inconclusive.get(row.id) === boardId) continue;
      const rank = Math.min(
        ...this.#options.boards.interfacesOf(boardId).map((each) => INTERFACE_RANK[each.type] ?? 9),
      );
      if (best === undefined || rank < best.rank) best = { slotId: row.id, rank };
    }
    return best === undefined ? undefined : { kind: "test", slotId: best.slotId };
  }

  /** Tests one slot now and stores its verdict; resolves with what happened. Never rejects. */
  async verify(slotId: string): Promise<VerifyOutcome> {
    const { logger } = this.#options;
    const outcome = await this.#verify(slotId);
    const boardId = outcome.boardId;
    const manual = this.#manual.get(slotId);
    if (manual !== undefined) {
      // A re-check is tried again only after a test that waited; a verdict or no verdict ends it.
      if (outcome.kind === "verdict") this.#manual.delete(slotId);
      else this.#manual.set(slotId, outcome.kind === "skipped" ? manual + 1 : RECHECK_ATTEMPTS);
    }
    if (outcome.kind === "verdict") {
      this.#store(slotId, outcome.verdict);
      this.#testedIn.delete(slotId);
    } else if (outcome.kind === "inconclusive" && boardId !== undefined) this.#inconclusive.set(slotId, boardId);
    const hubPath = this.#hubOf(slotId);
    if (
      outcome.kind === "inconclusive" &&
      outcome.switched &&
      !this.#stopping.signal.aborted &&
      hubPath !== undefined
    ) {
      // A board that kept power but whose USB did not reconnect is lost until it is plugged in again: test no other
      // board of this hub on its own.
      this.#blocked.add(hubPath);
      logger.warn(
        `power verification: no more automatic tests on hub ${hubPath}; if ${boardId} stays offline, plug it in again`,
      );
    }
    if (outcome.kind === "verdict") logger.info(`power verification of slot ${slotId}: ${outcome.verdict}`);
    else if (outcome.kind === "skipped") logger.info(`power verification of slot ${slotId} waits: ${outcome.reason}`);
    else logger.warn(`power verification of slot ${slotId} under ${boardId}: no verdict, ${outcome.reason}`);
    const { boardId: _board, switched: _switched, ...result } = outcome;
    return result as VerifyOutcome;
  }

  /** verify without its bookkeeping: claims the hub, runs the test, gives the boards back. */
  async #verify(slotId: string): Promise<VerifyOutcome & { boardId?: string; switched?: boolean }> {
    const { boardId, reason } = this.#candidate(slotId);
    if (boardId === undefined) return { kind: "skipped", reason };
    const port = this.#slot(slotId);
    if (port === undefined) return { kind: "skipped", reason: `slot ${slotId} is gone` };
    const claim = this.#claim(boardId, port.hubPath);
    if (typeof claim === "string") return { kind: "skipped", reason: claim, boardId };
    const done = this.#options.boards.busy(boardId);
    this.#switched = false;
    let outcome: VerifyOutcome;
    // The held boards' consoles too: a healthcheck probe running on one (esptool resets it, which re-enumerates it)
    // is stopped before the test, so it cannot pass for a board cut by a ganged hub.
    const consoles = this.#holdConsoles([...claim.keys()].filter((id) => id !== boardId));
    try {
      // A shutdown does not wait for an identify that holds a console: it ends the test before it switches anything.
      await Promise.race([consoles.held, aborted(this.#stopping.signal)]);
      this.#stopping.signal.throwIfAborted();
      outcome = await this.#options.boards.withConsole(boardId, (signal) =>
        this.#test(slotId, boardId, AbortSignal.any([signal, this.#stopping.signal])),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A switch that cannot reach the hub (not installed, no access to /dev/bus/usb) is the host's problem, not a
      // fact about the hub: no verdict.
      outcome = { kind: "inconclusive", reason: message };
    } finally {
      consoles.release();
      done();
      this.#release(claim);
    }
    return { ...outcome, boardId, switched: this.#switched };
  }

  /**
   * Takes the consoles of `boardIds` through the healthcheck (`withConsole` stops a check that holds one) and keeps
   * them until `release`; `held` resolves once all are taken, or given up on because one failed.
   */
  #holdConsoles(boardIds: readonly string[]): { held: Promise<void>; release: () => void } {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = boardIds.map(
      (id) =>
        new Promise<void>((taken) => {
          void this.#options.boards
            .withConsole(id, async () => {
              taken();
              await released;
            })
            .catch(() => taken());
        }),
    );
    return { held: Promise.all(held).then(() => {}), release };
  }

  /** The test itself, with the board's console held and the board `probing`. */
  async #test(slotId: string, boardId: string, signal: AbortSignal): Promise<VerifyOutcome> {
    const { ports, clock } = this.#options;
    const port = this.#slot(slotId);
    if (port === undefined) return { kind: "skipped", reason: `slot ${slotId} is gone` };
    // A hub uhubctl cannot see is the host's problem (no access to the USB devices); one that says it cannot switch
    // port by port is not switched at all, since switching it would cut every port.
    const mode = await ports.describe(port.hubPath, signal);
    if (mode === null) return { kind: "inconclusive", reason: `the port switch cannot see hub ${port.hubPath}` };
    if (mode !== "ppps") return { kind: "verdict", verdict: "none" };
    const before = await this.#read(boardId, signal);
    if (before === null) return { kind: "inconclusive", reason: "the board sent no heartbeat" };
    if (before.heartbeat.uptimeSeconds < MIN_UPTIME_SECONDS) {
      // A board that restarts whenever its port opens is always young: the second time it is no verdict.
      if (this.#young.get(slotId) === boardId) {
        this.#young.delete(slotId);
        return { kind: "inconclusive", reason: "the board restarts when its port opens, or keeps restarting" };
      }
      this.#young.set(slotId, boardId);
      return { kind: "skipped", reason: `board ${boardId} started ${before.heartbeat.uptimeSeconds} s ago` };
    }
    this.#young.delete(slotId);
    // A board whose port, when opened, restarts it (a UART bridge that holds EN low on RTS, #86) would look like one
    // that lost power: open it once more first, and give up when its uptime started over.
    const control = await this.#read(boardId, signal);
    if (control === null) return { kind: "inconclusive", reason: "the board sent no second heartbeat" };
    if (control.heartbeat.uptimeSeconds < expectedUptime(before, control.at))
      return { kind: "inconclusive", reason: "opening the board's port restarts it" };

    const address = { hubPath: port.hubPath, port: port.port };
    const ownPath = childPath(port.hubPath, port.port);
    const gone = new Map<string, number>();
    this.#watch = gone;
    let offAt: number;
    let onAt: number;
    // Written before the switch, so a restart after a crash in the next seconds switches the port on (recover).
    this.#setState(slotId, "off");
    try {
      offAt = clock.monotonic();
      const off = await ports.set(address, "off", signal);
      // Only a port the hub switched counts as switched (a hub listed as stopped after no verdict).
      this.#switched = true;
      if (off !== "off") return { kind: "verdict", verdict: "none" };
      await sleep(clock, this.#offMs, signal);
    } finally {
      // Back on whatever happened, also when the server is stopping.
      await ports.set(address, "on").then(
        () => this.#setState(slotId, "unknown"),
        (error: unknown) =>
          this.#options.logger.error(`power verification: cannot switch slot ${slotId} back on:`, error),
      );
      onAt = clock.monotonic();
    }
    let after: Reading | null;
    try {
      after = await this.#read(boardId, signal, this.#returnMs);
      // Devices in other ports go away a moment after the board's own on a ganged hub: wait for the next heartbeat.
      if (after !== null) await sleep(clock, 1_000, signal);
    } finally {
      this.#watch = null;
    }
    if (after === null)
      return { kind: "inconclusive", reason: "the board sent no heartbeat after the port came back on" };
    if (after.heartbeat.mac !== before.heartbeat.mac)
      return { kind: "inconclusive", reason: `another board answered (${after.heartbeat.mac})` };

    const kept = expectedUptime(before, after.at);
    const sinceOff = Math.ceil((after.at - offAt) / 1000) + SLACK_SECONDS;
    const counted = after.heartbeat.uptimeSeconds >= kept;
    const restarted = after.heartbeat.uptimeSeconds <= sinceOff;
    if (counted && !restarted) return { kind: "verdict", verdict: "none" };
    if (restarted && !counted) {
      // Only devices that went away while the port was off, or just after it came back on, count: the hub's boards are
      // held meanwhile, so nothing else re-enumerates them.
      const others = [...gone]
        .filter(([, at]) => at >= offAt && at <= onAt + GANGED_GRACE_MS)
        .map(([path]) => path)
        .filter((path) => path !== ownPath && !path.startsWith(`${ownPath}.`));
      const underHub = others.filter((path) => isUnder(port.hubPath, path));
      return { kind: "verdict", verdict: underHub.length > 0 ? "ganged" : "per-port" };
    }
    return {
      kind: "inconclusive",
      reason: `uptime ${after.heartbeat.uptimeSeconds} s after the test does not tell (${before.heartbeat.uptimeSeconds} s before it)`,
    };
  }

  /** The next heartbeat from a freshly opened console, with the monotonic time it came; null when none came. */
  async #read(boardId: string, signal: AbortSignal, timeoutMs?: number): Promise<Reading | null> {
    const { boards, clock } = this.#options;
    const heartbeat = await waitForHeartbeat({
      open: boards.console(boardId),
      clock,
      signal,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    return heartbeat === null ? null : { heartbeat, at: clock.monotonic() };
  }

  /** Stores the verdict with `slot.power`: real power (`uhubctl`, state `on`) for per-port, else backend `none`. */
  #store(slotId: string, verdict: Verdict): void {
    const power: SlotPower =
      verdict === "per-port"
        ? { backend: "uhubctl", verdict, state: "on" }
        : { backend: verdict === "ganged" ? "uhubctl" : "none", verdict, state: "unknown" };
    this.#options.engine.scheduler.run("slotPowerVerdict", (ctx) => {
      ctx.tx
        .update(slot)
        .set({ powerBackend: power.backend, powerVerdict: verdict, powerVerdictAt: ctx.now, powerState: power.state })
        .where(eq(slot.id, slotId))
        .run();
      ctx.emit({ type: "slot.power", data: { slotId, power } });
    });
  }

  /** The board a test of the slot would run under, or why there is none. */
  #candidate(slotId: string): { boardId?: string; reason: string } {
    const { repo, boards, images } = this.#options;
    const rows = repo.db
      .select({
        id: board.id,
        status: board.status,
        needsCleanup: board.needsCleanup,
        family: board.family,
        chip: board.chip,
        cleanup: boardSettings.cleanup,
      })
      .from(board)
      .leftJoin(boardSettings, eq(boardSettings.boardId, board.id))
      .all();
    const slotsOf = (boardId: string) => boards.interfacesOf(boardId).map((each) => each.slot);
    const row = rows.find((each) => slotsOf(each.id).includes(slotId));
    if (row === undefined) return { reason: `no board is plugged into slot ${slotId}` };
    if (checkKind(row, images) !== "heartbeat")
      return { reason: `board ${row.id} in slot ${slotId} does not run the idle firmware` };
    if (row.status !== "free" || row.needsCleanup) return { reason: `board ${row.id} in slot ${slotId} is not free` };
    if (slotsOf(row.id).some((other) => other !== slotId))
      return { reason: `board ${row.id} is also plugged into another slot, which keeps it powered` };
    return { boardId: row.id, reason: "" };
  }

  /**
   * In one command: the test's board, still free, and every board with an interface under the hub, sub-hubs included,
   * that is `free` or `unidentified` go `probing`, so no lease takes them while a hub that switches its ports together
   * may cut them. Answers why not instead when the test's board is no longer free or a board under the hub is busy
   * (BUSY_STATUSES, or `needs_cleanup`), whose lease, flash or cleanup a cut would break.
   */
  #claim(boardId: string, hubPath: string): Map<string, string> | string {
    const { engine, repo, boards } = this.#options;
    const under = repo.db
      .select({ id: board.id })
      .from(board)
      .all()
      .map((row) => row.id)
      .filter((id) => boards.interfacesOf(id).some((each) => isUnder(hubPath, each.usbPath)));
    let outcome: Map<string, string> | string = `board ${boardId} is no longer free`;
    engine.scheduler.run("powerVerificationStart", (ctx) => {
      const rows = ctx.tx
        .select({ id: board.id, status: board.status, needsCleanup: board.needsCleanup })
        .from(board)
        .all()
        .filter((row) => row.id === boardId || under.includes(row.id));
      const own = rows.find((row) => row.id === boardId);
      if (own?.status !== "free" || own.needsCleanup) return;
      const busy = rows.find((row) => BUSY_STATUSES.has(row.status) || row.needsCleanup);
      if (busy !== undefined) {
        outcome = `board ${busy.id} under hub ${hubPath} is ${busy.needsCleanup ? "waiting for its cleanup" : busy.status}`;
        return;
      }
      const held = new Map<string, string>();
      for (const row of rows) {
        if (!HELD_STATUSES.has(row.status)) continue;
        engine.transitionBoard(ctx, row.id, "probing", POWER_VERIFICATION);
        held.set(row.id, row.status);
      }
      outcome = held;
    });
    return outcome;
  }

  /** The held boards go back to what they were, unless something else changed their status meanwhile. */
  #release(held: Map<string, string>): void {
    const { engine, boards } = this.#options;
    try {
      engine.scheduler.run("powerVerificationEnd", (ctx) => {
        for (const [boardId, before] of held) {
          const row = ctx.tx
            .select({ status: board.status, detail: board.statusDetail })
            .from(board)
            .where(eq(board.id, boardId))
            .get();
          // A board the registry probes now (it went away and came back) is the registry's to give back.
          if (row?.status !== "probing" || row.detail !== POWER_VERIFICATION) continue;
          const back = before === "unidentified" ? "unidentified" : "free";
          engine.transitionBoard(ctx, boardId, boards.interfacesOf(boardId).length > 0 ? back : "offline");
        }
      });
    } catch (error) {
      this.#options.logger.warn(`power verification: cannot give the boards back: ${error}`);
    }
  }

  /** The slot's power state, written by the test around its switch. */
  #setState(slotId: string, state: "off" | "unknown"): void {
    this.#options.engine.scheduler.run("slotPowerTest", (ctx) =>
      ctx.tx.update(slot).set({ powerState: state }).where(eq(slot.id, slotId)).run(),
    );
  }

  #slot(slotId: string) {
    return this.#options.repo.db.select().from(slot).where(eq(slot.id, slotId)).get();
  }

  #hubOf(slotId: string): string | undefined {
    return this.#slot(slotId)?.hubPath;
  }
}

/** Whether the device or hub at `path` hangs under the hub at `hubPath`: `1-2.1.3` under `1-2`, `1-4` under `usb1`. */
export function isUnder(hubPath: string, path: string): boolean {
  if (path === hubPath) return true;
  const prefix = isRootHub(hubPath) ? `${hubPath.slice(3)}-` : `${hubPath}.`;
  return path.startsWith(prefix);
}

/** Resolves when `signal` aborts (at once if it has). */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** The uptime a board that kept running since `reading` has at `at`, less the slack. */
function expectedUptime(reading: Reading, at: number): number {
  return reading.heartbeat.uptimeSeconds + Math.floor((at - reading.at) / 1000) - SLACK_SECONDS;
}

function sleep(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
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
