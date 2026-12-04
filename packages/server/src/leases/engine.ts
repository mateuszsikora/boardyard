// The lease engine (plan U9): lease requests, allocation, the FIFO queue with boards reserved for a starving multi-item
// ticket (plan U32), idle and maxDuration expiry, ticket heartbeats, ownership, the per-token limit, end reasons,
// and the post-end sequence, all as scheduler commands (plan KTD2). Documented in
// docs/features/leases-technical.md.

import { createHash, randomBytes } from "node:crypto";
import {
  type BoardStatus,
  BoardyardError,
  compareCodeUnits,
  type ErrorCode,
  type EventLevel,
  errorBody,
  type Lease,
  type LeaseEnd,
  type LeaseEndReason,
  type LeaseRequest,
  LeaseRequestSchema,
  type LeaseState,
  leaseRequestItems,
  type Owner,
  type Selector,
  type Ticket,
  type TicketState,
} from "@boardyard/shared";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { type Clock, systemClock } from "../clock.ts";
import type { Queryable, Repository } from "../db/repository.ts";
import { board, boardSettings, lease, leaseItem, ticket, ticketItem } from "../db/schema.ts";
import { boardStatusNotifies, leaseEndNotifies } from "../events/notifications.ts";
import { TunnelActivity } from "./activity.ts";
import { assignBoards, isAllocatable, isSatisfiable, noMatchingBoardError, planQueue } from "./allocator.ts";
import { type CleanupAborted, type CleanupHandler, type CleanupOutcome, resetOnlyCleanup } from "./cleanup.ts";
import { type CommandContext, Scheduler } from "./scheduler.ts";
import { type LeaseSettings, readLeaseSettings } from "./settings.ts";
import {
  activeLeases,
  boardsNeedingCleanup,
  countHeld,
  findIdempotencyKey,
  getBoardStatus,
  getLease,
  getTicket,
  type LeaseRow,
  leaseItems,
  listLeases,
  loadBoards,
  nextQueueOrder,
  QUEUED_STATES,
  queuedTickets,
  queuePosition,
  rememberIdempotencyKey,
  type TicketRow,
  ticketReservations,
  ticketSelectors,
} from "./store.ts";
import { Timers } from "./timers.ts";
import { unavailableReason } from "./unavailable.ts";

/** Activity and heartbeats are written to SQLite at most this often per lease or ticket (plan KTD2). */
export const ACTIVITY_WRITE_INTERVAL_MS = 30_000;

/** A queued ticket with no matchable board for this long ends as unsatisfiable (plan KTD12). */
export const UNSATISFIABLE_AFTER_MS = 60_000;

/** How often events and idempotency keys past their retention are deleted. */
export const MAINTENANCE_INTERVAL_MS = 10 * 60_000;

/** Lease states the engine tracks in memory; `ended` comes from the row, `recovering` from restart recovery. */
export type RuntimeLeaseState = Exclude<LeaseState, "ended" | "recovering">;

/** One board of a lease, as the engine knows it; plan U11 adds the board's details and the log cursor. */
export type LeaseItemView = { position: number; boardId: string; selector: Selector; tunnelConnected: boolean };

/** A lease as the engine reports it: the `Lease` response without the parts other units own. */
export type LeaseView = Omit<Lease, "items" | "operation"> & { ticketId: string | null; items: LeaseItemView[] };

/** The body of `POST /leases` before defaults are applied, as a route or a test passes it. */
export type LeaseRequestInput = (typeof LeaseRequestSchema)["_zod"]["input"];

/**
 * What `requestLease` produced. `replayed` is true when the request repeated an idempotency key, so the lease or
 * ticket is the one the first request with that key produced (in its state now).
 */
export type LeaseRequestOutcome =
  | { kind: "lease"; lease: LeaseView; replayed: boolean }
  | { kind: "ticket"; ticket: Ticket; replayed: boolean };

/** Options of `requestLease`. */
export type LeaseRequestOptions = {
  /** The request's `Idempotency-Key` (plan KTD11), checked by the route with IdempotencyKeySchema. */
  idempotencyKey?: string;
};

/**
 * What lease-start listeners get: the serial sessions open each board's port and session log with it (plan U8).
 * `restored` is true for a lease that was active when the engine started (a server restart).
 */
export type LeaseStarted = { leaseId: string; boardIds: string[]; restored: boolean };

/** What lease-end listeners get: the tunnel layer closes the lease's tunnels with it (plan U12). */
export type LeaseEnded = { leaseId: string; end: LeaseEnd; boardIds: string[] };

/** Options of `start`; restart recovery (plan U10) sets them, and without them deadlines are rebuilt as stored. */
export type EngineStartOptions = {
  /**
   * The restart grace (plan R7): a restored lease's idle deadline and a restored ticket's heartbeat deadline are at
   * least this long after the start, so the downtime does not end them. 0 by default.
   */
  graceMs?: number;
  /**
   * Holds the absolute deadlines of restored leases (`hard_expires_at`, the post-restart remainder of
   * `maxDuration`) until `enforceAbsoluteDeadlines()`, for a wall clock that is not synchronized yet (plan KTD3).
   * A lease whose deadline this boot wrote is not held: it is armed from its kernel anchor at once.
   */
  deferAbsoluteDeadlines?: boolean;
  /**
   * Grants nothing from the queue until `releaseGrants()`: the boards' statuses are from before the restart until
   * the first device scan has been handled, and a board stored `free` may be gone (plan U10).
   */
  holdGrants?: boolean;
};

/** Who removed a ticket from the queue (the `by` of `ticket.cancelled`). */
export type CancelledBy = "client" | "owner" | "token_revoked" | "token_expired";

/**
 * Checks, inside the command that would create a lease or a ticket for `owner`, that the owner may still hold one;
 * throws to refuse (plan U23: a token revoked while its request was being read). See `setOwnerCheck`.
 */
export type OwnerCheck = (q: Queryable, owner: Owner) => void;

export type LeaseEngineOptions = {
  repo: Repository;
  clock?: Clock;
  /** Post-lease cleanup; resetOnlyCleanup() until plan U15. */
  cleanup?: CleanupHandler;
  /** Reports failures of timers, effects, subscribers and cleanups, which have no caller to throw to. */
  onError?: (error: unknown) => void;
  /** Builds lease and ticket IDs; random by default. */
  newId?: (kind: "lease" | "ticket") => string;
};

const explicitLeaseState = Symbol("explicit lease state");

type LeaseRuntime = {
  activities: Map<symbol, RuntimeLeaseState>;
  state: RuntimeLeaseState;
  idleTimeoutMs: number | null;
  /** Monotonic idle deadline; null while frozen (busy, power cycling) or for leases without one (hold). */
  idleDeadline: number | null;
  hardDeadline: number | null;
  lastActivity: Date;
  /** Monotonic time activity was last written to SQLite. */
  writtenAt: number;
};

type TicketRuntime = {
  /** Monotonic heartbeat deadline; null for owner tickets. */
  heartbeatDeadline: number | null;
  lastHeartbeat: Date | null;
  writtenAt: number;
  /** Monotonic time since when no matchable board could serve the ticket; null while it can. */
  unsatisfiableSince: number | null;
};

const FROZEN: ReadonlySet<RuntimeLeaseState> = new Set(["busy", "power_cycling"]);

/** Statuses that offer a board to the queue; a board with `needs_cleanup` is cleaned instead of entering one. */
const RETURNS_TO_POOL: ReadonlySet<BoardStatus> = new Set(["free", "powered_off", "unidentified"]);

const ownerOf = (row: { ownerKind: Owner["kind"]; ownerName: string }): Owner => ({
  kind: row.ownerKind,
  name: row.ownerName,
});
const sameOwner = (a: Owner, b: Owner) => a.kind === b.kind && a.name === b.name;
const iso = (date: Date | null) => (date === null ? null : date.toISOString());

function defaultId(kind: "lease" | "ticket"): string {
  return `${kind}_${randomBytes(12).toString("base64url")}`;
}

function endLevel(reason: LeaseEndReason): EventLevel {
  if (reason === "board_error") return "error";
  if (reason === "board_removed" || reason === "board_replaced" || reason === "server_restart") return "warning";
  return "info";
}

/**
 * The lease engine. Every mutation is a scheduler command; ticket heartbeats and lease activity only move
 * in-memory deadlines and are written at most every ACTIVITY_WRITE_INTERVAL_MS. Call `start` once after
 * construction and `stop` on shutdown.
 */
export class LeaseEngine {
  readonly #scheduler: Scheduler;
  readonly #repo: Repository;
  readonly #clock: Clock;
  readonly #timers: Timers;
  readonly #onError: (error: unknown) => void;
  readonly #newId: (kind: "lease" | "ticket") => string;
  readonly #leases = new Map<string, LeaseRuntime>();
  readonly #tickets = new Map<string, TicketRuntime>();
  readonly #leaseStartedListeners = new Set<(started: LeaseStarted) => void>();
  readonly #leaseEndedListeners = new Set<(ended: LeaseEnded) => void>();
  readonly #cleanups = new Map<string, Promise<void>>();
  /** Per board, a counter that every cleanup start and every exit from `cleaning` moves on. */
  readonly #cleanupGeneration = new Map<string, number>();
  /** Per board, the generation of the cleanup whose outcome still counts. */
  readonly #cleanupCurrent = new Map<string, number>();
  /** Invalid settings already reported, as `<key>=<JSON value>`. */
  readonly #reportedSettings = new Set<string>();
  /**
   * Restored leases whose absolute deadlines wait for `enforceAbsoluteDeadlines` (plan KTD3), with their stored
   * `hard_expires_at` and whether a synchronized clock wrote it.
   */
  readonly #deferredDeadlines = new Map<string, { at: Date; synchronized: boolean }>();
  /**
   * Restored leases `enforceAbsoluteDeadlines` armed before the clock synchronized, whose `hard_expires_at` a
   * synchronized clock wrote: `clockSynchronized` arms them again from it.
   */
  readonly #rearmOnSync = new Map<string, Date>();
  /** Whether the wall clock is synchronized, as restart recovery last said (`clockSynchronized`). */
  #clockSynchronized = false;
  /** True from `start({ holdGrants })` until `releaseGrants()`. */
  #grantsHeld = false;
  #cleanup: CleanupHandler;
  #ownerCheck: OwnerCheck = () => {};
  #started = false;
  #stopped = false;

  /** Tunnel connections and traffic (plan KTD10). */
  readonly activity: TunnelActivity;

  constructor(options: LeaseEngineOptions) {
    this.#repo = options.repo;
    this.#clock = options.clock ?? systemClock;
    this.#onError = options.onError ?? ((error) => console.error("lease engine:", error));
    this.#newId = options.newId ?? defaultId;
    this.#cleanup = options.cleanup ?? resetOnlyCleanup();
    this.#scheduler = new Scheduler(this.#repo, this.#clock, this.#onError);
    this.#timers = new Timers(this.#clock, (error, key) => this.#onError(new Error(`timer ${key}`, { cause: error })));
    this.activity = new TunnelActivity(
      (leaseId) => this.#touch(leaseId),
      (leaseId) => this.#leases.has(leaseId),
    );
  }

  get scheduler(): Scheduler {
    return this.#scheduler;
  }

  /** Replaces the cleanup handler (plan U15 registers its pipeline here). */
  setCleanupHandler(handler: CleanupHandler): void {
    this.#cleanup = handler;
  }

  /**
   * Sets the check `requestLease` runs first in its command, idempotent replays included, so a request
   * authenticated before its token was revoked cannot create a lease or ticket after `endOwner` ran. None by default.
   */
  setOwnerCheck(check: OwnerCheck): void {
    this.#ownerCheck = check;
  }

  /**
   * Listens for lease starts: a new lease after its commit, before `ticket.granted` reaches event subscribers, and
   * every active lease when `start` rebuilds them. Register before `start` to get the restored ones.
   */
  onLeaseStarted(listener: (started: LeaseStarted) => void): () => void {
    this.#leaseStartedListeners.add(listener);
    return () => this.#leaseStartedListeners.delete(listener);
  }

  /** Listens for lease ends; listeners run after the commit, before `lease.ended` reaches event subscribers. */
  onLeaseEnded(listener: (ended: LeaseEnded) => void): () => void {
    this.#leaseEndedListeners.add(listener);
    return () => this.#leaseEndedListeners.delete(listener);
  }

  /**
   * Rebuilds the in-memory state from SQLite: deadlines of active leases and queued tickets from their persisted
   * UTC times, timers, unsatisfiable tickets, grants for boards that are free with tickets waiting, and the
   * cleanup of boards with `needs_cleanup` that are `cleaning`, `free` or `powered_off`. With `options` (restart
   * recovery, plan U10), idle and heartbeat deadlines get the grace and absolute deadlines wait for the clock;
   * the board checks after a restart are restart recovery's.
   */
  start(options: EngineStartOptions = {}): void {
    if (this.#started) throw new Error("LeaseEngine.start: already started");
    this.#started = true;
    const graceMs = options.graceMs ?? 0;
    this.#grantsHeld = options.holdGrants === true;
    this.#scheduler.run("start", (ctx) => {
      const settings = this.#settings(ctx.tx);
      const remaining = (at: Date | null) => (at === null ? null : ctx.mono + (at.getTime() - ctx.now.getTime()));
      const withGrace = (deadline: number | null) =>
        deadline === null ? null : Math.max(deadline, ctx.mono + graceMs);
      for (const row of activeLeases(ctx.tx)) {
        // TODO(owner): long leases (plan U27) must defer their `until` deadline the same way.
        const anchored = row.mode === "normal" ? this.#anchoredDeadline(row) : null;
        const deferred =
          options.deferAbsoluteDeadlines === true &&
          row.mode === "normal" &&
          row.hardExpiresAt !== null &&
          anchored === null;
        const runtime: LeaseRuntime = {
          activities: new Map(),
          state: "active",
          idleTimeoutMs: row.mode === "normal" && row.idleTimeout !== null ? row.idleTimeout * 1000 : null,
          // A null idle_expires_at on a normal lease was frozen by an operation the restart interrupted: the
          // lease gets a full idleTimeout from now.
          idleDeadline: withGrace(
            row.mode !== "normal" || row.idleTimeout === null
              ? null
              : row.idleExpiresAt === null
                ? ctx.mono + row.idleTimeout * 1000
                : remaining(row.idleExpiresAt),
          ),
          hardDeadline: row.mode !== "normal" || deferred ? null : (anchored ?? remaining(row.hardExpiresAt)),
          lastActivity: row.lastActivityAt ?? row.createdAt,
          writtenAt: ctx.mono,
        };
        ctx.commit(() => {
          if (deferred && row.hardExpiresAt !== null) {
            this.#deferredDeadlines.set(row.id, { at: row.hardExpiresAt, synchronized: row.hardExpiresSynced });
          }
          this.#addLeaseRuntime(row.id, runtime);
        });
        const boardIds = leaseItems(ctx.tx, row.id).map((item) => item.boardId);
        ctx.effect(() => this.#leaseStarted({ leaseId: row.id, boardIds, restored: true }));
      }
      for (const row of queuedTickets(ctx.tx)) {
        const heartbeat = row.lastHeartbeatAt;
        const runtime: TicketRuntime = {
          heartbeatDeadline: withGrace(
            heartbeat === null ? null : remaining(new Date(heartbeat.getTime() + settings.ticketTtl * 1000)),
          ),
          lastHeartbeat: heartbeat,
          writtenAt: ctx.mono,
          unsatisfiableSince: null,
        };
        ctx.commit(() => this.#addTicketRuntime(row.id, runtime));
        if (row.state === "waiting" && ticketSelectors(ctx.tx, row.id).length > 1) {
          // From the creation, but no later than a full starvationTimeout from now: after a power loss the wall
          // clock lags until NTP synchronizes, and nothing else would move this deadline back.
          const timeoutMs = settings.starvationTimeout * 1000;
          const at = Math.min(
            ctx.mono + (row.createdAt.getTime() + timeoutMs - ctx.now.getTime()),
            ctx.mono + timeoutMs,
          );
          ctx.commit(() => this.#armStarvation(row.id, at));
        }
      }
      for (const boardId of boardsNeedingCleanup(ctx.tx)) {
        this.#setBoardStatus(ctx, boardId, "cleaning", null);
        ctx.effect(() => this.#startCleanup(boardId, null));
      }
      this.#afterBoardsChanged(ctx);
    });
    this.#armMaintenance();
  }

  /**
   * Arms the absolute deadlines `start` deferred, from the wall clock as it is now (plan KTD3): a lease past its
   * `hard_expires_at` ends `expired_max` as soon as the timers run, the earliest deadline first, each lease once.
   * Before `clockSynchronized`, a lease whose `hard_expires_at` a synchronized clock wrote is kept to be armed
   * again then. Returns how many leases it armed; a second call arms none.
   */
  enforceAbsoluteDeadlines(): number {
    if (this.#stopped || this.#deferredDeadlines.size === 0) return 0;
    let armed = 0;
    for (const [leaseId, { at, synchronized }] of this.#deferredDeadlines) {
      if (!this.#armFromWall(leaseId, at)) continue;
      if (synchronized && !this.#clockSynchronized) this.#rearmOnSync.set(leaseId, at);
      armed++;
    }
    this.#deferredDeadlines.clear();
    return armed;
  }

  /** How many restored leases have an absolute deadline that waits for `enforceAbsoluteDeadlines`. */
  get deferredDeadlineCount(): number {
    return this.#deferredDeadlines.size;
  }

  /**
   * The wall clock is synchronized (restart recovery calls it when the `synchronized` file appears): deadlines
   * written from now on are marked synchronized, and the restored leases `enforceAbsoluteDeadlines` armed from
   * the lagging clock, whose `hard_expires_at` a synchronized clock wrote in an earlier boot, are armed again from
   * it, so they end at their real time; one already past ends `expired_max` at once. Returns how many it armed
   * again.
   */
  clockSynchronized(): number {
    this.#clockSynchronized = true;
    if (this.#stopped) return 0;
    let armed = 0;
    for (const [leaseId, at] of this.#rearmOnSync) {
      if (this.#armFromWall(leaseId, at)) armed++;
    }
    this.#rearmOnSync.clear();
    return armed;
  }

  /** Arms the `maxDuration` deadline of an active lease at the UTC time `at` by the wall clock now. */
  #armFromWall(leaseId: string, at: Date): boolean {
    const runtime = this.#leases.get(leaseId);
    if (runtime === undefined) return false;
    runtime.hardDeadline = this.#clock.monotonic() + (at.getTime() - this.#clock.now().getTime());
    this.#timers.set(`max:${leaseId}`, runtime.hardDeadline, () => this.#expire(leaseId, "expired_max"));
    return true;
  }

  /**
   * The monotonic `maxDuration` deadline of a stored lease from its kernel anchor, when this boot wrote it; null
   * otherwise (another boot, no anchor, or no boot ID), and the deadline is then the stored UTC time.
   */
  #anchoredDeadline(row: LeaseRow): number | null {
    const bootId = this.#clock.bootId();
    if (bootId === null || row.hardExpiresBootId !== bootId || row.hardExpiresMono === null) return null;
    if (row.hardExpiresAt === null) return null;
    return this.#clock.monotonic() + (row.hardExpiresMono - this.#clock.kernelMonotonic());
  }

  /**
   * The columns written with `hard_expires_at` for the monotonic deadline `deadline`: the boot ID, the deadline on
   * the kernel's monotonic clock, and whether the wall clock is synchronized.
   */
  #hardAnchor(
    deadline: number,
  ): Pick<typeof lease.$inferInsert, "hardExpiresBootId" | "hardExpiresMono" | "hardExpiresSynced"> {
    const bootId = this.#clock.bootId();
    return {
      hardExpiresBootId: bootId,
      hardExpiresMono:
        bootId === null ? null : Math.round(this.#clock.kernelMonotonic() + (deadline - this.#clock.monotonic())),
      hardExpiresSynced: this.#clockSynchronized,
    };
  }

  /**
   * Writes the UTC deadlines of every active lease again from their monotonic ones and the wall clock now:
   * `hard_expires_at` (with its kernel anchor and synchronized flag) and `idle_expires_at`, each when armed.
   * Restart recovery calls it once the clock has synchronized, so deadlines written while the clock lagged do not
   * shorten the leases after the next restart (plan KTD3). A ticket's `last_heartbeat_at` stays the time of its
   * heartbeat: its TTL is a minute, which the restart grace covers. Returns how many leases it wrote.
   */
  persistDeadlines(): number {
    if (this.#stopped) return 0;
    return this.#scheduler.run("persistDeadlines", (ctx) => {
      const wall = (mono: number) => new Date(ctx.now.getTime() + (mono - ctx.mono));
      let written = 0;
      for (const [leaseId, runtime] of this.#leases) {
        const deadlines = {
          ...(runtime.hardDeadline === null
            ? {}
            : { hardExpiresAt: wall(runtime.hardDeadline), ...this.#hardAnchor(runtime.hardDeadline) }),
          ...(runtime.idleDeadline === null ? {} : { idleExpiresAt: wall(runtime.idleDeadline) }),
        };
        if (Object.keys(deadlines).length === 0) continue;
        ctx.tx.update(lease).set(deadlines).where(eq(lease.id, leaseId)).run();
        written++;
      }
      return written;
    });
  }

  /** Ends `start({ holdGrants })`: grants from the queue again, and grants what the queue can get now. */
  releaseGrants(): void {
    if (!this.#grantsHeld) return;
    this.#grantsHeld = false;
    this.boardsChanged();
  }

  /** Clears every timer and refuses further commands; running cleanups finish but change nothing. */
  stop(): void {
    this.#stopped = true;
    this.#timers.clearAll();
  }

  /** Resolves once no cleanup is running, including cleanups that finishing ones started. */
  async settled(): Promise<void> {
    while (this.#cleanups.size > 0) await Promise.all(this.#cleanups.values());
  }

  /** Throws unless the engine was started and not stopped, so nothing changes state during a shutdown. */
  #assertRunning(): void {
    if (!this.#started || this.#stopped) {
      throw new Error("LeaseEngine: not running; call start() first, and nothing after stop()");
    }
  }

  // --- Requests ---------------------------------------------------------------------------------------------

  /**
   * `POST /leases`: a lease at once when free boards match every item (201), else a ticket at the end of the
   * queue (202). Refuses `no_matching_board` when no matchable boards could ever serve the items together,
   * `lease_limit` when a token already holds `leaseLimitPerToken` leases and queued tickets, and `mode: long`
   * until long leases exist (plan U27).
   *
   * With `idempotencyKey` (plan KTD11), the key is stored with the lease or ticket in the same transaction, per
   * owner, for IDEMPOTENCY_KEY_TTL_MS. A request that repeats a stored key gets that lease or ticket back as it is
   * now (`replayed: true`) without any of the checks above; one that repeats it with another body (compared after
   * defaults are applied) is `invalid_request`. A request that failed stored nothing, so its retry runs again.
   */
  requestLease(owner: Owner, input: LeaseRequestInput, options: LeaseRequestOptions = {}): LeaseRequestOutcome {
    this.#assertRunning();
    const request = parseRequest(input);
    if (request.mode === "long") {
      throw new BoardyardError("invalid_request", {
        message: "Long leases are not supported by this server yet; request mode normal.",
        details: { field: "mode" },
      });
    }
    const selectors = leaseRequestItems(request);
    const key = options.idempotencyKey;
    const hash = key === undefined ? null : requestHash(request);
    const result = this.#scheduler.run(
      "requestLease",
      (ctx): { kind: "lease" | "ticket"; id: string; replayed: boolean } => {
        this.#ownerCheck(ctx.tx, owner);
        if (key !== undefined) {
          const known = findIdempotencyKey(ctx.tx, owner, key, ctx.now);
          if (known !== undefined) {
            if (known.requestHash !== hash) {
              throw new BoardyardError("invalid_request", {
                message: `The Idempotency-Key ${key} was used for another request in the last 10 minutes; send a new key with a new request.`,
                details: { header: "Idempotency-Key" },
              });
            }
            if (known.leaseId !== null) return { kind: "lease", id: known.leaseId, replayed: true };
            if (known.ticketId !== null) return { kind: "ticket", id: known.ticketId, replayed: true };
          }
        }
        const settings = this.#settings(ctx.tx);
        if (owner.kind === "token") {
          const held = countHeld(ctx.tx, owner);
          if (held.leases + held.tickets >= settings.leaseLimitPerToken) {
            throw new BoardyardError("lease_limit", {
              message: `This token holds ${held.leases} leases and ${held.tickets} queued tickets; the limit is ${settings.leaseLimitPerToken}.`,
              details: { limit: settings.leaseLimitPerToken, ...held },
            });
          }
        }
        const boards = loadBoards(ctx.tx);
        if (!isSatisfiable(selectors, boards)) throw noMatchingBoardError(selectors, boards);
        const assignment = assignBoards(selectors, boards, isAllocatable);
        const outcome =
          assignment !== null
            ? {
                kind: "lease" as const,
                id: this.#createLease(ctx, settings, {
                  owner,
                  idleTimeout: request.idleTimeout,
                  label: request.label ?? null,
                  ticketId: null,
                  claimed: true,
                  items: selectors.map((selector, i) => ({ selector, boardId: assignment[i] as string })),
                }),
                replayed: false,
              }
            : {
                kind: "ticket" as const,
                id: this.#createTicket(ctx, settings, owner, request, selectors),
                replayed: false,
              };
        if (key !== undefined && hash !== null) {
          rememberIdempotencyKey(ctx.tx, {
            owner,
            key,
            requestHash: hash,
            leaseId: outcome.kind === "lease" ? outcome.id : null,
            ticketId: outcome.kind === "ticket" ? outcome.id : null,
            createdAt: ctx.now,
          });
        }
        return outcome;
      },
    );
    return result.kind === "lease"
      ? { kind: "lease", lease: this.#leaseView(result.id), replayed: result.replayed }
      : { kind: "ticket", ticket: this.#ticketView(result.id), replayed: result.replayed };
  }

  // --- Leases -----------------------------------------------------------------------------------------------

  /**
   * Any agent call that names the lease (`GET /leases/:id` and every lease operation): checks the owner and that
   * the lease has not ended, claims it on the first call (plan KTD11), and counts as activity (plan KTD10).
   * Throws `not_found`, `lease_not_owned`, or `lease_ended` with the end reason.
   */
  useLease(owner: Owner, leaseId: string): LeaseView {
    this.#assertRunning();
    const row = this.#checkLease(this.#repo.db, owner, leaseId);
    if (row.claimedAt === null) {
      this.#scheduler.run("claimLease", (ctx) => {
        this.#checkLease(ctx.tx, owner, leaseId);
        this.#writeActivity(ctx, leaseId, { claim: true });
      });
    } else {
      this.#touch(leaseId);
    }
    return this.#leaseView(leaseId);
  }

  /** `POST /leases/:id/renew`: activity, written at once, and a `lease.renewed` event. */
  renewLease(owner: Owner, leaseId: string, body: { until?: string } = {}): LeaseView {
    this.#assertRunning();
    if (body.until !== undefined) {
      throw new BoardyardError("invalid_request", {
        message: "until can only be renewed on a long lease, and this server has none yet.",
        details: { field: "until" },
      });
    }
    this.#scheduler.run("renewLease", (ctx) => {
      this.#checkLease(ctx.tx, owner, leaseId);
      const { idleExpiresAt } = this.#writeActivity(ctx, leaseId, { claim: true });
      ctx.emit({ type: "lease.renewed", leaseId, data: { leaseId, idleExpiresAt: iso(idleExpiresAt), until: null } });
    });
    return this.#leaseView(leaseId);
  }

  /** `DELETE /leases/:id`: ends the lease `released`. A second release is answered `lease_ended`, reason `released`. */
  releaseLease(owner: Owner, leaseId: string): LeaseView {
    this.#assertRunning();
    this.#scheduler.run("releaseLease", (ctx) => {
      const row = this.#checkLease(ctx.tx, owner, leaseId);
      this.#endLease(ctx, row, "released", {});
      this.#afterBoardsChanged(ctx);
    });
    return this.#leaseView(leaseId);
  }

  /**
   * Ends a lease for a reason other than its owner's release: the owner's revocation (`revoked_by_user`) and the
   * ends board handling, power and restart recovery decide (`board_removed`, `board_replaced`, `board_error`,
   * `server_restart`). Returns false when the lease had already ended. Throws `not_found` for an unknown ID.
   */
  endLease(
    leaseId: string,
    reason: LeaseEndReason,
    options: { detail?: string | null; boardId?: string | null } = {},
  ): boolean {
    this.#assertRunning();
    return this.#scheduler.run("endLease", (ctx) => this.endLeaseIn(ctx, leaseId, reason, options));
  }

  /** `endLease` in the caller's command, so a board change and the end commit or roll back together. */
  endLeaseIn(
    ctx: CommandContext,
    leaseId: string,
    reason: LeaseEndReason,
    options: { detail?: string | null; boardId?: string | null } = {},
  ): boolean {
    const row = getLease(ctx.tx, leaseId);
    if (row === undefined) throw new BoardyardError("not_found", { message: `No lease ${leaseId}.` });
    if (row.endedAt !== null) return false;
    this.#endLease(ctx, row, reason, options);
    this.#afterBoardsChanged(ctx);
    return true;
  }

  /**
   * Ends everything `owner` holds when its token is revoked or expires (plan U23), in one command: `first` runs in
   * its transaction (the token service deletes the key there, so the key and the leases go together or not at
   * all), then the owner's queued tickets are cancelled (`ticket.cancelled`, by `by`), so a board its leases free
   * never goes to its own ticket, then its active leases end `revoked_by_user` with `by` as the detail. Returns the
   * IDs it ended.
   */
  endOwner(
    owner: Owner,
    by: "token_revoked" | "token_expired",
    first: (q: Queryable) => void = () => {},
  ): { leaseIds: string[]; ticketIds: string[] } {
    this.#assertRunning();
    return this.#scheduler.run("endOwner", (ctx) => {
      first(ctx.tx);
      const tickets = queuedTickets(ctx.tx).filter((row) => sameOwner(ownerOf(row), owner));
      for (const row of tickets) {
        this.#endTicket(ctx, row, "cancelled", "ticket_cancelled", by);
        ctx.emit({ type: "ticket.cancelled", ticketId: row.id, data: { ticketId: row.id, by } });
      }
      const leases = listLeases(ctx.tx, owner, true);
      for (const row of leases) this.#endLease(ctx, row, "revoked_by_user", { detail: by });
      // A starving ticket's end frees the boards reserved for it.
      if (leases.length > 0 || tickets.some((row) => row.state === "starving")) this.#afterBoardsChanged(ctx);
      return { leaseIds: leases.map((row) => row.id), ticketIds: tickets.map((row) => row.id) };
    });
  }

  acceptsTunnelInput(id: string): boolean {
    const runtime = this.#leases.get(id);
    return runtime !== undefined && !FROZEN.has(runtime.state);
  }

  /** A lease without checks, for owner views and the tunnel layer; undefined for an unknown ID. */
  getLease(leaseId: string): LeaseView | undefined {
    return getLease(this.#repo.db, leaseId) === undefined ? undefined : this.#leaseView(leaseId);
  }

  /**
   * `GET /leases`: the leases of `owner` (all when undefined), oldest first; with `limit`, only the newest that
   * many. Not activity.
   */
  listLeases(owner: Owner | undefined, filter: { active?: boolean; limit?: number } = {}): LeaseView[] {
    return listLeases(this.#repo.db, owner, filter.active, filter.limit).map((row) => this.#leaseView(row.id));
  }

  /**
   * Sets the state of an active lease (plan U13, U16, U6 call it), as a command. `busy` and `power_cycling` freeze
   * the idle deadline and store `idle_expires_at` as null, so a restart in the middle gives the lease a full
   * `idleTimeout` instead of an old deadline; leaving them restarts the deadline at a full `idleTimeout` and stores
   * it. The state itself lives in memory: restart recovery decides it again (plan U10). Returns false, changing
   * nothing, for a lease that has ended: an operation can outlive its lease (a release, `maxDuration`, an unplugged
   * board), and the caller then only stops. Throws `not_found` for an unknown ID.
   */
  setLeaseState(leaseId: string, state: RuntimeLeaseState): boolean {
    return this.#setActivity(leaseId, explicitLeaseState, state);
  }

  /**
   * Puts the lease into `state` for one board activity (a power action, a re-enumeration, a flash or reset, plan
   * U13); the returned function ends it. Completing one activity releases only its contribution to the shared
   * lease state: the lease stays `busy` while another activity is still `busy`.
   */
  beginBoardActivity(leaseId: string, state: "power_cycling" | "reenumerating" | "busy"): () => void {
    const key = Symbol(state);
    this.#setActivity(leaseId, key, state);
    return () => {
      if (!this.#stopped && this.#leases.get(leaseId)?.activities.has(key)) this.#setActivity(leaseId, key, "active");
    };
  }

  #setActivity(leaseId: string, key: symbol, requested: RuntimeLeaseState): boolean {
    this.#assertRunning();
    const runtime = this.#leases.get(leaseId);
    if (runtime === undefined) {
      if (getLease(this.#repo.db, leaseId) === undefined) {
        throw new BoardyardError("not_found", { message: `No lease ${leaseId}.` });
      }
      return false;
    }
    const activities = new Map(runtime.activities);
    if (requested === "active") activities.delete(key);
    else activities.set(key, requested);
    const states = new Set(activities.values());
    const state =
      (["power_cycling", "busy", "reenumerating"] as const).find((candidate) => states.has(candidate)) ?? "active";
    const wasFrozen = FROZEN.has(runtime.state);
    const frozen = FROZEN.has(state);
    this.#scheduler.run("setLeaseState", (ctx) => {
      let idleDeadline = runtime.idleDeadline;
      if (frozen && !wasFrozen) {
        idleDeadline = null;
        ctx.tx.update(lease).set({ idleExpiresAt: null }).where(eq(lease.id, leaseId)).run();
      } else if (!frozen && wasFrozen && runtime.idleTimeoutMs !== null) {
        idleDeadline = ctx.mono + runtime.idleTimeoutMs;
        ctx.tx
          .update(lease)
          .set({ lastActivityAt: ctx.now, idleExpiresAt: new Date(ctx.now.getTime() + runtime.idleTimeoutMs) })
          .where(eq(lease.id, leaseId))
          .run();
      }
      ctx.commit(() => {
        runtime.activities = activities;
        runtime.state = state;
        runtime.idleDeadline = idleDeadline;
        if (!frozen && wasFrozen) {
          runtime.lastActivity = ctx.now;
          runtime.writtenAt = ctx.mono;
          this.#armIdle(leaseId);
        }
      });
    });
    return true;
  }

  // --- Tickets ----------------------------------------------------------------------------------------------

  /** `GET /tickets/:id`: the ticket in any state; a granted one carries its `leaseId`. Not a heartbeat. */
  getTicket(owner: Owner, ticketId: string): Ticket {
    this.#checkTicket(owner, ticketId);
    return this.#ticketView(ticketId);
  }

  /**
   * `POST /tickets/:id/heartbeat`. A queued ticket's deadline moves to now plus `ticketTtl`. On a granted ticket
   * whose lease is not claimed yet, it counts as activity on the lease (plan KTD11); after the claim it changes
   * nothing. A ticket that left the queue otherwise answers with why: `ticket_expired`, `ticket_cancelled` (reason:
   * who), or `no_matching_board`.
   */
  heartbeatTicket(owner: Owner, ticketId: string): Ticket {
    this.#assertRunning();
    const row = this.#checkTicket(owner, ticketId);
    if (row.state === "granted") {
      const leaseRow = row.leaseId === null ? undefined : getLease(this.#repo.db, row.leaseId);
      if (leaseRow !== undefined && leaseRow.endedAt === null && leaseRow.claimedAt === null) this.#touch(leaseRow.id);
      return this.#ticketView(ticketId);
    }
    if (!isQueued(row.state)) throw ticketEndedError(row);
    const runtime = this.#tickets.get(ticketId);
    if (runtime !== undefined && runtime.heartbeatDeadline !== null) {
      const ttlMs = this.#settings(this.#repo.db).ticketTtl * 1000;
      const mono = this.#clock.monotonic();
      runtime.heartbeatDeadline = mono + ttlMs;
      runtime.lastHeartbeat = this.#clock.now();
      if (mono - runtime.writtenAt >= ACTIVITY_WRITE_INTERVAL_MS && !this.#scheduler.busy) {
        const at = runtime.lastHeartbeat;
        this.#scheduler.run("writeHeartbeat", (ctx) => {
          ctx.tx.update(ticket).set({ lastHeartbeatAt: at }).where(eq(ticket.id, ticketId)).run();
          ctx.commit(() => {
            runtime.writtenAt = ctx.mono;
          });
        });
      }
    }
    return this.#ticketView(ticketId);
  }

  /**
   * `DELETE /tickets/:id`: leaves the queue (`ticket.cancelled`, by `client`). A granted ticket is returned
   * unchanged, so a client that gives up learns the `leaseId` it must release (plan KTD11). A ticket that already
   * left the queue answers like `heartbeatTicket`.
   */
  cancelTicket(owner: Owner, ticketId: string): Ticket {
    this.#assertRunning();
    this.#checkTicket(owner, ticketId);
    return this.#cancel(ticketId, "client");
  }

  /** `GET /tickets`: every ticket waiting in the queue, first in line first, whoever holds it. Not a heartbeat. */
  listQueuedTickets(): Ticket[] {
    return queuedTickets(this.#repo.db).map((row) => this.#ticketView(row.id));
  }

  /** Removes a ticket for the owner (the UI) or on token revocation, whoever holds it. */
  removeTicket(ticketId: string, by: Exclude<CancelledBy, "client"> = "owner"): Ticket {
    this.#assertRunning();
    if (getTicket(this.#repo.db, ticketId) === undefined) {
      throw new BoardyardError("not_found", { message: `No ticket ${ticketId}.` });
    }
    return this.#cancel(ticketId, by);
  }

  // --- Boards -----------------------------------------------------------------------------------------------

  /**
   * Sets a board's status (plan U6, U15, U16 call it), emits `board.status`, and re-evaluates the queue: a board
   * that became free is granted to the oldest ticket it can serve, and tickets that lost their last matchable board
   * start their 60 s (plan KTD12). A board with `needs_cleanup` that is set `free`, `powered_off` or `unidentified`
   * (one that came back after being unplugged during its lease or its cleanup; a generic-serial board comes back
   * `unidentified`) goes to `cleaning` instead, and its cleanup starts
   * from the beginning (plan KTD20). It does not end leases: callers end them with `endLease`.
   */
  setBoardStatus(boardId: string, status: BoardStatus, detail: string | null = null): void {
    this.#assertRunning();
    this.#scheduler.run("setBoardStatus", (ctx) => this.transitionBoard(ctx, boardId, status, detail));
  }

  /** Change availability atomically with a registry or owner operation. */
  transitionBoard(ctx: CommandContext, boardId: string, status: BoardStatus, detail: string | null = null): void {
    const row = ctx.tx.select({ needsCleanup: board.needsCleanup }).from(board).where(eq(board.id, boardId)).get();
    if (row === undefined) throw new BoardyardError("not_found", { message: `No board ${boardId}.` });
    const cleanFirst = row.needsCleanup && RETURNS_TO_POOL.has(status);
    this.#setBoardStatus(ctx, boardId, cleanFirst ? "cleaning" : status, cleanFirst ? null : detail);
    if (cleanFirst) ctx.effect(() => this.#startCleanup(boardId, null));
    this.#afterBoardsChanged(ctx);
  }

  /** Re-evaluates the queue after a change to boards made outside setBoardStatus (settings, a new board). */
  boardsChanged(): void {
    this.#assertRunning();
    this.#scheduler.run("boardsChanged", (ctx) => this.#afterBoardsChanged(ctx));
  }

  // --- Internals: leases ------------------------------------------------------------------------------------

  #settings(q: Queryable): LeaseSettings {
    return readLeaseSettings(this.#repo, q, (key, value) => {
      const seen = `${key}=${JSON.stringify(value)}`;
      if (this.#reportedSettings.has(seen)) return;
      this.#reportedSettings.add(seen);
      this.#onError(new Error(`setting ${key} has an invalid value ${JSON.stringify(value)}; using the default`));
    });
  }

  #checkLease(q: Queryable, owner: Owner, leaseId: string): LeaseRow {
    const row = getLease(q, leaseId);
    if (row === undefined) throw new BoardyardError("not_found", { message: `No lease ${leaseId}.` });
    if (!sameOwner(ownerOf(row), owner)) throw new BoardyardError("lease_not_owned");
    if (row.endedAt !== null && row.endReason !== null) {
      throw new BoardyardError("lease_ended", {
        message: `The lease has ended: ${row.endReason}.`,
        reason: row.endReason,
        details: { end: leaseEnd(row) },
      });
    }
    return row;
  }

  #createLease(
    ctx: CommandContext,
    settings: LeaseSettings,
    spec: {
      owner: Owner;
      idleTimeout: number;
      label: string | null;
      ticketId: string | null;
      claimed: boolean;
      items: { selector: Selector; boardId: string }[];
    },
  ): string {
    const id = this.#newId("lease");
    const idleMs = spec.idleTimeout * 1000;
    const maxMs = settings.maxDuration * 1000;
    ctx.tx
      .insert(lease)
      .values({
        id,
        ownerKind: spec.owner.kind,
        ownerName: spec.owner.name,
        mode: "normal",
        label: spec.label,
        ticketId: spec.ticketId,
        idleTimeout: spec.idleTimeout,
        maxDuration: settings.maxDuration,
        createdAt: ctx.now,
        claimedAt: spec.claimed ? ctx.now : null,
        lastActivityAt: ctx.now,
        idleExpiresAt: new Date(ctx.now.getTime() + idleMs),
        hardExpiresAt: new Date(ctx.now.getTime() + maxMs),
        ...this.#hardAnchor(ctx.mono + maxMs),
      })
      .run();
    ctx.tx
      .insert(leaseItem)
      .values(
        spec.items.map((item, position) => ({
          leaseId: id,
          position,
          kind: "board" as const,
          boardId: item.boardId,
          selector: item.selector,
        })),
      )
      .run();
    for (const item of spec.items) this.#setBoardStatus(ctx, item.boardId, "leased", null);
    const runtime: LeaseRuntime = {
      activities: new Map(),
      state: "active",
      idleTimeoutMs: idleMs,
      idleDeadline: ctx.mono + idleMs,
      hardDeadline: ctx.mono + maxMs,
      lastActivity: ctx.now,
      writtenAt: ctx.mono,
    };
    ctx.commit(() => this.#addLeaseRuntime(id, runtime));
    const boardIds = spec.items.map((item) => item.boardId);
    ctx.effect(() => this.#leaseStarted({ leaseId: id, boardIds, restored: false }));
    return id;
  }

  #leaseStarted(started: LeaseStarted): void {
    for (const listener of this.#leaseStartedListeners) {
      try {
        listener(started);
      } catch (error) {
        this.#onError(error);
      }
    }
  }

  #addLeaseRuntime(leaseId: string, runtime: LeaseRuntime): void {
    this.#leases.set(leaseId, runtime);
    this.#armIdle(leaseId);
    if (runtime.hardDeadline !== null) {
      this.#timers.set(`max:${leaseId}`, runtime.hardDeadline, () => this.#expire(leaseId, "expired_max"));
    }
  }

  /** Arms the idle timer unless one is armed at or before the deadline; a later deadline is checked when it fires. */
  #armIdle(leaseId: string): void {
    const deadline = this.#leases.get(leaseId)?.idleDeadline;
    if (deadline === null || deadline === undefined) return;
    const armed = this.#timers.get(`idle:${leaseId}`);
    if (armed !== undefined && armed <= deadline) return;
    this.#timers.set(`idle:${leaseId}`, deadline, () => this.#onIdleTimer(leaseId));
  }

  #onIdleTimer(leaseId: string): void {
    const deadline = this.#leases.get(leaseId)?.idleDeadline;
    if (deadline === null || deadline === undefined) return;
    if (this.#clock.monotonic() < deadline) {
      this.#timers.set(`idle:${leaseId}`, deadline, () => this.#onIdleTimer(leaseId));
      return;
    }
    this.#expire(leaseId, "expired_idle");
  }

  #expire(leaseId: string, reason: "expired_idle" | "expired_max"): void {
    if (this.#stopped) return;
    this.#scheduler.run("expireLease", (ctx) => {
      const row = getLease(ctx.tx, leaseId);
      if (row === undefined || row.endedAt !== null) return;
      this.#endLease(ctx, row, reason, {});
      this.#afterBoardsChanged(ctx);
    });
  }

  /** Activity on an active lease: moves the idle deadline in memory and writes it at most every 30 s. */
  #touch(leaseId: string): void {
    const runtime = this.#leases.get(leaseId);
    if (runtime === undefined || this.#stopped) return;
    const mono = this.#clock.monotonic();
    runtime.lastActivity = this.#clock.now();
    if (runtime.idleDeadline !== null && runtime.idleTimeoutMs !== null) {
      runtime.idleDeadline = mono + runtime.idleTimeoutMs;
    }
    if (mono - runtime.writtenAt >= ACTIVITY_WRITE_INTERVAL_MS && !this.#scheduler.busy) {
      this.#scheduler.run("writeActivity", (ctx) => {
        const row = getLease(ctx.tx, leaseId);
        if (row !== undefined && row.endedAt === null) this.#writeActivity(ctx, leaseId, { claim: false });
      });
    }
  }

  /**
   * Activity written in this command: `last_activity_at`, `idle_expires_at`, and `claimed_at` when `claim` and
   * the lease is unclaimed. Returns the new idle deadline in UTC (null when the lease has none or it is frozen).
   */
  #writeActivity(ctx: CommandContext, leaseId: string, options: { claim: boolean }): { idleExpiresAt: Date | null } {
    const runtime = this.#leases.get(leaseId);
    const idleMs = runtime?.idleTimeoutMs ?? null;
    const frozen = runtime !== undefined && FROZEN.has(runtime.state);
    const idleExpiresAt = idleMs === null || frozen ? null : new Date(ctx.now.getTime() + idleMs);
    ctx.tx
      .update(lease)
      .set({ lastActivityAt: ctx.now, ...(idleExpiresAt === null ? {} : { idleExpiresAt }) })
      .where(eq(lease.id, leaseId))
      .run();
    if (options.claim) {
      ctx.tx
        .update(lease)
        .set({ claimedAt: ctx.now })
        .where(and(eq(lease.id, leaseId), isNull(lease.claimedAt)))
        .run();
    }
    ctx.commit(() => {
      if (runtime === undefined) return;
      runtime.lastActivity = ctx.now;
      runtime.writtenAt = ctx.mono;
      if (idleMs !== null && !frozen) runtime.idleDeadline = ctx.mono + idleMs;
    });
    return { idleExpiresAt };
  }

  /**
   * The end of a lease, in this order after the commit: lease-end listeners (the tunnels close), `lease.ended`,
   * `board.status` `cleaning` for each board, then each board's cleanup. Every board gets `needs_cleanup`; one
   * that is not leased or power cycling any more (unplugged, in error) keeps its status and is cleaned later.
   */
  #endLease(
    ctx: CommandContext,
    row: LeaseRow,
    reason: LeaseEndReason,
    options: { detail?: string | null; boardId?: string | null },
  ): void {
    const runtime = this.#leases.get(row.id);
    const detail = options.detail ?? null;
    const endBoardId = options.boardId ?? null;
    ctx.tx
      .update(lease)
      .set({
        endedAt: ctx.now,
        endReason: reason,
        endDetail: detail,
        endBoardId,
        ...(runtime === undefined ? {} : { lastActivityAt: runtime.lastActivity }),
      })
      .where(eq(lease.id, row.id))
      .run();
    const end: LeaseEnd = { reason, detail, boardId: endBoardId, at: ctx.now.toISOString() };
    const items = leaseItems(ctx.tx, row.id);
    const ended: LeaseEnded = { leaseId: row.id, end, boardIds: items.map((item) => item.boardId) };
    ctx.effect(() => {
      for (const listener of this.#leaseEndedListeners) {
        try {
          listener(ended);
        } catch (error) {
          this.#onError(error);
        }
      }
    });
    ctx.emit({
      type: "lease.ended",
      level: endLevel(reason),
      // An end its board caused, or a long lease that expired, is a notification for the owner (plan U28).
      notification: leaseEndNotifies(reason, row.mode),
      leaseId: row.id,
      boardId: endBoardId,
      data: { leaseId: row.id, end },
    });
    const toClean: string[] = [];
    for (const item of items) {
      ctx.tx.update(board).set({ needsCleanup: true }).where(eq(board.id, item.boardId)).run();
      const status = getBoardStatus(ctx.tx, item.boardId);
      if (status === "leased" || status === "power_cycling") {
        this.#setBoardStatus(ctx, item.boardId, "cleaning", null);
        toClean.push(item.boardId);
      }
    }
    ctx.commit(() => {
      this.#leases.delete(row.id);
      this.#deferredDeadlines.delete(row.id);
      this.#rearmOnSync.delete(row.id);
      this.#timers.clear(`idle:${row.id}`);
      this.#timers.clear(`max:${row.id}`);
      this.activity.forget(row.id);
    });
    for (const boardId of toClean) ctx.effect(() => this.#startCleanup(boardId, row.id));
  }

  // --- Internals: boards and cleanup --------------------------------------------------------------------------

  /** Writes a board status and emits `board.status` when it changed; `error`, `tainted` and `unreachable` as notifications. */
  #setBoardStatus(ctx: CommandContext, boardId: string, status: BoardStatus, detail: string | null): void {
    const previous = ctx.tx
      .select({ status: board.status, detail: board.statusDetail, recoverable: board.recoverable })
      .from(board)
      .where(eq(board.id, boardId))
      .get();
    if (previous === undefined) throw new Error(`no board ${boardId}`);
    if (previous.status === status && previous.detail === detail) return;
    ctx.tx.update(board).set({ status, statusDetail: detail }).where(eq(board.id, boardId)).run();
    if (previous.status === status) return;
    // A board that leaves `cleaning` (unplugged, replaced) makes its running cleanup's outcome void.
    if (previous.status === "cleaning") ctx.commit(() => this.#cleanupCurrent.delete(boardId));
    const outOfPool = status === "error" || status === "tainted" || status === "unreachable";
    ctx.emit({
      type: "board.status",
      // `unreachable` waits for the owner's hands on the board; `error` and `tainted` mean it failed.
      level: !outOfPool ? "info" : status === "unreachable" ? "warning" : "error",
      // A board taken out of the pool by a failed check is a notification for the owner (docs/spec.md), unless
      // another notification of the same incident names the cause (boardStatusNotifies).
      notification: outOfPool && boardStatusNotifies(detail),
      boardId,
      data: {
        boardId,
        status,
        previous: previous.status,
        unavailableReason: unavailableReason(status, { detail, recoverable: previous.recoverable }),
      },
    });
  }

  /**
   * Starts the cleanup of a board, unless one whose outcome still counts is running. A cleanup made void by the
   * board leaving `cleaning` may still be running: the new one starts when it has finished, so the handler never
   * cleans one board twice at once, and only the newest outcome is applied.
   */
  #startCleanup(boardId: string, leaseId: string | null): void {
    if (this.#stopped || this.#cleanupCurrent.has(boardId)) return;
    const generation = (this.#cleanupGeneration.get(boardId) ?? 0) + 1;
    this.#cleanupGeneration.set(boardId, generation);
    this.#cleanupCurrent.set(boardId, generation);
    const clean = (): Promise<CleanupOutcome | CleanupAborted> => {
      try {
        return this.#cleanup.clean({ boardId, leaseId });
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const previous = this.#cleanups.get(boardId);
    const done = (previous === undefined ? clean() : previous.then(clean))
      .catch((error: unknown): CleanupOutcome | CleanupAborted => {
        this.#onError(new Error(`cleanup of ${boardId} failed`, { cause: error }));
        return { status: "error", detail: "cleanup_failed" };
      })
      .then((outcome) => {
        if (this.#cleanupCurrent.get(boardId) !== generation) return;
        this.#cleanupCurrent.delete(boardId);
        // A cleanup a shutdown aborted changes nothing, whether or not the engine has stopped by then: the board
        // keeps `cleaning` with `needs_cleanup`, and `start` runs its cleanup again.
        if (!this.#stopped && outcome.status !== "aborted") this.#finishCleanup(boardId, outcome);
      })
      .catch((error: unknown) => this.#onError(error));
    const tracked: Promise<void> = done.finally(() => {
      if (this.#cleanups.get(boardId) === tracked) this.#cleanups.delete(boardId);
    });
    this.#cleanups.set(boardId, tracked);
  }

  /**
   * Returns a cleaned board to the pool or takes it out, then grants from the queue. `free` and `unidentified`
   * clear `needs_cleanup`; a board excluded from the pool meanwhile becomes `disabled` instead of `free`. A board
   * that is no longer `cleaning` (unplugged meanwhile) is left alone; `needs_cleanup` stays set, so its cleanup
   * runs again when it comes back.
   */
  #finishCleanup(boardId: string, outcome: CleanupOutcome): void {
    this.#scheduler.run("finishCleanup", (ctx) => {
      if (getBoardStatus(ctx.tx, boardId) !== "cleaning") return;
      if (outcome.status === "free" || outcome.status === "unidentified") {
        ctx.tx.update(board).set({ needsCleanup: false }).where(eq(board.id, boardId)).run();
        const excluded =
          ctx.tx
            .select({ excluded: boardSettings.excluded })
            .from(boardSettings)
            .where(eq(boardSettings.boardId, boardId))
            .get()?.excluded ?? false;
        this.#setBoardStatus(ctx, boardId, excluded ? "disabled" : outcome.status, null);
      } else {
        this.#setBoardStatus(ctx, boardId, outcome.status, ("detail" in outcome ? outcome.detail : undefined) ?? null);
      }
      this.#afterBoardsChanged(ctx);
    });
  }

  /** Grants free boards to the queue, oldest ticket first, then updates which tickets are unsatisfiable. */
  #afterBoardsChanged(ctx: CommandContext): void {
    this.#grantQueue(ctx);
    this.#reviewSatisfiable(ctx);
  }

  /**
   * Offers the free boards to the queued tickets in queue order (`planQueue`): a ticket is granted when its items
   * and those of every older ticket granted in this pass fit the free boards together, so a freed board goes to the
   * oldest ticket it can serve (plan AE2) and preferences never leave a younger ticket waiting (plan KTD12). The
   * oldest starving ticket that is not granted reserves the free boards it can use, which no other ticket or
   * request gets (plan U32); the reservations are written to `ticket_item.reserved_board_id`.
   */
  #grantQueue(ctx: CommandContext): void {
    if (this.#grantsHeld) return;
    const rows = queuedTickets(ctx.tx).filter((row) => row.state === "waiting" || row.state === "starving");
    // Reservations belong to queued tickets and leave with them (#endTicket), so an empty queue has none to clear.
    if (rows.length === 0) return;
    const tickets = rows.map((row) => ({
      row,
      selectors: ticketSelectors(ctx.tx, row.id),
      starving: row.state === "starving",
      reserved: row.state === "starving" ? ticketReservations(ctx.tx, row.id) : [],
    }));
    const plan = planQueue(
      tickets.map(({ row, selectors, starving, reserved }) => ({ id: row.id, selectors, starving, reserved })),
      loadBoards(ctx.tx),
    );
    // Reservations go first: a granted ticket's are cleared before its boards are leased.
    this.#writeReservations(ctx, plan.reservation);
    let settings: LeaseSettings | undefined;
    for (const { row, selectors } of tickets) {
      const assignment = plan.grants.get(row.id);
      if (assignment === undefined) continue;
      settings ??= this.#settings(ctx.tx);
      const leaseId = this.#createLease(ctx, settings, {
        owner: ownerOf(row),
        idleTimeout: row.idleTimeout,
        label: row.label,
        ticketId: row.id,
        claimed: false,
        items: selectors.map((selector, i) => ({ selector, boardId: assignment[i] as string })),
      });
      ctx.tx.update(ticket).set({ state: "granted", leaseId }).where(eq(ticket.id, row.id)).run();
      ctx.emit({ type: "ticket.granted", ticketId: row.id, leaseId, data: { ticketId: row.id, leaseId } });
      ctx.commit(() => this.#dropTicketRuntime(row.id));
    }
  }

  /**
   * Makes `ticket_item.reserved_board_id` say what `reservation` decided (plan U32): reservations of any other
   * ticket, and those that changed, are cleared first (the column is unique), then the new ones are written with
   * `reserved_at` now.
   */
  #writeReservations(ctx: CommandContext, reservation: { ticketId: string; boards: (string | null)[] } | null): void {
    const current = ctx.tx
      .select({
        id: ticketItem.id,
        ticketId: ticketItem.ticketId,
        position: ticketItem.position,
        boardId: ticketItem.reservedBoardId,
      })
      .from(ticketItem)
      .where(isNotNull(ticketItem.reservedBoardId))
      .all();
    const kept = new Set<number>();
    for (const row of current) {
      if (reservation?.ticketId === row.ticketId && reservation.boards[row.position] === row.boardId) {
        kept.add(row.position);
        continue;
      }
      ctx.tx.update(ticketItem).set({ reservedBoardId: null, reservedAt: null }).where(eq(ticketItem.id, row.id)).run();
    }
    if (reservation === null) return;
    reservation.boards.forEach((boardId, position) => {
      if (boardId === null || kept.has(position)) return;
      ctx.tx
        .update(ticketItem)
        .set({ reservedBoardId: boardId, reservedAt: ctx.now })
        .where(and(eq(ticketItem.ticketId, reservation.ticketId), eq(ticketItem.position, position)))
        .run();
    });
  }

  /** Starts or stops each queued ticket's unsatisfiable countdown (plan KTD12). */
  #reviewSatisfiable(ctx: CommandContext): void {
    const tickets = queuedTickets(ctx.tx);
    if (tickets.length === 0) return;
    const boards = loadBoards(ctx.tx);
    for (const row of tickets) {
      const satisfiable = isSatisfiable(ticketSelectors(ctx.tx, row.id), boards);
      ctx.commit(() => {
        const runtime = this.#tickets.get(row.id);
        if (runtime === undefined) return;
        if (satisfiable) {
          runtime.unsatisfiableSince = null;
          this.#timers.clear(`unsat:${row.id}`);
        } else if (runtime.unsatisfiableSince === null) {
          runtime.unsatisfiableSince = ctx.mono;
          this.#timers.set(`unsat:${row.id}`, ctx.mono + UNSATISFIABLE_AFTER_MS, () => this.#onUnsatisfiable(row.id));
        }
      });
    }
  }

  // --- Internals: tickets -------------------------------------------------------------------------------------

  #createTicket(
    ctx: CommandContext,
    settings: LeaseSettings,
    owner: Owner,
    request: LeaseRequest,
    selectors: Selector[],
  ): string {
    const id = this.#newId("ticket");
    // Owner tickets need no heartbeat (plan KTD12).
    const heartbeat = owner.kind === "owner" ? null : ctx.now;
    ctx.tx
      .insert(ticket)
      .values({
        id,
        ownerKind: owner.kind,
        ownerName: owner.name,
        state: "waiting",
        queueOrder: nextQueueOrder(ctx.tx),
        mode: "normal",
        idleTimeout: request.idleTimeout,
        label: request.label ?? null,
        createdAt: ctx.now,
        lastHeartbeatAt: heartbeat,
      })
      .run();
    ctx.tx
      .insert(ticketItem)
      .values(selectors.map((selector, position) => ({ ticketId: id, position, kind: "board" as const, selector })))
      .run();
    ctx.emit({ type: "ticket.queued", ticketId: id, data: { ticketId: id } });
    const runtime: TicketRuntime = {
      heartbeatDeadline: heartbeat === null ? null : ctx.mono + settings.ticketTtl * 1000,
      lastHeartbeat: heartbeat,
      writtenAt: ctx.mono,
      unsatisfiableSince: null,
    };
    ctx.commit(() => this.#addTicketRuntime(id, runtime));
    if (selectors.length > 1) {
      const at = ctx.mono + settings.starvationTimeout * 1000;
      ctx.commit(() => this.#armStarvation(id, at));
    }
    return id;
  }

  /** Arms the moment a waiting multi-item ticket starts starving (plan U32). */
  #armStarvation(ticketId: string, at: number): void {
    this.#timers.set(`starve:${ticketId}`, at, () => this.#onStarvation(ticketId));
  }

  /**
   * A multi-item ticket has waited `starvationTimeout`: it becomes `starving`, with `starving_since`, and the
   * queue is offered again, so the free boards it can use are reserved for it if it is the oldest starving ticket.
   */
  #onStarvation(ticketId: string): void {
    if (this.#stopped || !this.#tickets.has(ticketId)) return;
    this.#scheduler.run("ticketStarving", (ctx) => {
      const row = getTicket(ctx.tx, ticketId);
      if (row === undefined || row.state !== "waiting") return;
      ctx.tx.update(ticket).set({ state: "starving", starvingSince: ctx.now }).where(eq(ticket.id, ticketId)).run();
      this.#afterBoardsChanged(ctx);
    });
  }

  #addTicketRuntime(ticketId: string, runtime: TicketRuntime): void {
    this.#tickets.set(ticketId, runtime);
    if (runtime.heartbeatDeadline !== null) {
      this.#timers.set(`ttl:${ticketId}`, runtime.heartbeatDeadline, () => this.#onHeartbeatTimer(ticketId));
    }
  }

  #dropTicketRuntime(ticketId: string): void {
    this.#tickets.delete(ticketId);
    this.#timers.clear(`ttl:${ticketId}`);
    this.#timers.clear(`unsat:${ticketId}`);
    this.#timers.clear(`starve:${ticketId}`);
  }

  #onHeartbeatTimer(ticketId: string): void {
    const deadline = this.#tickets.get(ticketId)?.heartbeatDeadline;
    if (deadline === null || deadline === undefined || this.#stopped) return;
    if (this.#clock.monotonic() < deadline) {
      this.#timers.set(`ttl:${ticketId}`, deadline, () => this.#onHeartbeatTimer(ticketId));
      return;
    }
    this.#scheduler.run("expireTicket", (ctx) => {
      const row = getTicket(ctx.tx, ticketId);
      if (row === undefined || !isQueued(row.state)) return;
      this.#endTicket(ctx, row, "expired", "ticket_expired", null);
      ctx.emit({ type: "ticket.expired", ticketId, data: { ticketId } });
      if (row.state === "starving") this.#afterBoardsChanged(ctx);
    });
  }

  #onUnsatisfiable(ticketId: string): void {
    const since = this.#tickets.get(ticketId)?.unsatisfiableSince;
    if (since === null || since === undefined || this.#stopped) return;
    if (this.#clock.monotonic() < since + UNSATISFIABLE_AFTER_MS) {
      this.#timers.set(`unsat:${ticketId}`, since + UNSATISFIABLE_AFTER_MS, () => this.#onUnsatisfiable(ticketId));
      return;
    }
    this.#scheduler.run("ticketUnsatisfiable", (ctx) => {
      const row = getTicket(ctx.tx, ticketId);
      if (row === undefined || !isQueued(row.state)) return;
      const selectors = ticketSelectors(ctx.tx, ticketId);
      const boards = loadBoards(ctx.tx);
      if (isSatisfiable(selectors, boards)) return;
      const error = noMatchingBoardError(selectors, boards).toBody().error;
      this.#endTicket(ctx, row, "unsatisfiable", "no_matching_board", null);
      ctx.emit({ type: "ticket.ended", ticketId, data: { ticketId, error } });
      if (row.state === "starving") this.#afterBoardsChanged(ctx);
    });
  }

  #cancel(ticketId: string, by: CancelledBy): Ticket {
    this.#scheduler.run("cancelTicket", (ctx) => {
      const row = getTicket(ctx.tx, ticketId);
      if (row === undefined) throw new BoardyardError("not_found", { message: `No ticket ${ticketId}.` });
      if (row.state === "granted") return;
      if (!isQueued(row.state)) throw ticketEndedError(row);
      this.#endTicket(ctx, row, "cancelled", "ticket_cancelled", by);
      ctx.emit({ type: "ticket.cancelled", ticketId, data: { ticketId, by } });
      if (row.state === "starving") this.#afterBoardsChanged(ctx);
    });
    return this.#ticketView(ticketId);
  }

  /** Ends a queued ticket without a lease; the boards reserved for it (plan U32) are released. */
  #endTicket(ctx: CommandContext, row: TicketRow, state: TicketState, code: ErrorCode, reason: string | null): void {
    ctx.tx
      .update(ticket)
      .set({ state, endedAt: ctx.now, endErrorCode: code, endReason: reason })
      .where(eq(ticket.id, row.id))
      .run();
    ctx.tx
      .update(ticketItem)
      .set({ reservedBoardId: null, reservedAt: null })
      .where(eq(ticketItem.ticketId, row.id))
      .run();
    ctx.commit(() => this.#dropTicketRuntime(row.id));
  }

  #checkTicket(owner: Owner, ticketId: string): TicketRow {
    const row = getTicket(this.#repo.db, ticketId);
    if (row === undefined) throw new BoardyardError("not_found", { message: `No ticket ${ticketId}.` });
    if (!sameOwner(ownerOf(row), owner)) throw new BoardyardError("ticket_not_owned");
    return row;
  }

  // --- Views and maintenance ----------------------------------------------------------------------------------

  /** UTC time of a monotonic instant. */
  #wall(mono: number): string {
    return new Date(this.#clock.now().getTime() + (mono - this.#clock.monotonic())).toISOString();
  }

  #leaseView(leaseId: string): LeaseView {
    const row = getLease(this.#repo.db, leaseId);
    if (row === undefined) throw new Error(`no lease ${leaseId}`);
    const runtime = row.endedAt === null ? this.#leases.get(leaseId) : undefined;
    return {
      id: row.id,
      state: row.endedAt !== null ? "ended" : (runtime?.state ?? "active"),
      mode: row.mode,
      owner: ownerOf(row),
      label: row.label,
      ticketId: row.ticketId,
      createdAt: row.createdAt.toISOString(),
      claimedAt: iso(row.claimedAt),
      idleTimeout: row.idleTimeout,
      idleExpiresAt:
        runtime === undefined
          ? iso(row.idleExpiresAt)
          : runtime.idleDeadline === null
            ? null
            : this.#wall(runtime.idleDeadline),
      hardExpiresAt:
        runtime === undefined || runtime.hardDeadline === null
          ? iso(row.hardExpiresAt)
          : this.#wall(runtime.hardDeadline),
      until: iso(row.until),
      items: leaseItems(this.#repo.db, leaseId).map((item) => ({
        ...item,
        tunnelConnected: this.activity.isConnected(leaseId, item.boardId),
      })),
      ended: leaseEnd(row),
    };
  }

  #ticketView(ticketId: string): Ticket {
    const db = this.#repo.db;
    const row = getTicket(db, ticketId);
    if (row === undefined) throw new Error(`no ticket ${ticketId}`);
    const deadline = isQueued(row.state) ? this.#tickets.get(ticketId)?.heartbeatDeadline : null;
    return {
      id: row.id,
      state: row.state,
      owner: ownerOf(row),
      items: ticketSelectors(db, ticketId),
      mode: row.mode,
      idleTimeout: row.idleTimeout,
      until: iso(row.until),
      label: row.label,
      createdAt: row.createdAt.toISOString(),
      position: queuePosition(db, row),
      heartbeatExpiresAt: deadline === null || deadline === undefined ? null : this.#wall(deadline),
      leaseId: row.leaseId,
      ended:
        row.endedAt === null
          ? null
          : {
              at: row.endedAt.toISOString(),
              error:
                row.endErrorCode === null
                  ? null
                  : errorBody(row.endErrorCode, row.endReason === null ? {} : { reason: row.endReason }).error,
            },
    };
  }

  #armMaintenance(): void {
    this.#timers.set("maintenance", this.#clock.monotonic() + MAINTENANCE_INTERVAL_MS, () => {
      this.#scheduler.run("maintenance", (ctx) => {
        this.#repo.pruneEvents(ctx.now, ctx.tx);
        this.#repo.pruneIdempotencyKeys(ctx.now, ctx.tx);
      });
      this.#armMaintenance();
    });
  }
}

/** SHA-256 of the request with its defaults applied, as JSON with sorted keys, so field order never matters. */
function requestHash(request: LeaseRequest): string {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([, field]) => field !== undefined)
              .sort(([a], [b]) => compareCodeUnits(a, b))
              .map(([name, field]) => [name, canonical(field)]),
          )
        : value;
  return createHash("sha256")
    .update(JSON.stringify(canonical(request)))
    .digest("hex");
}

function parseRequest(input: LeaseRequestInput): LeaseRequest {
  const parsed = LeaseRequestSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new BoardyardError("invalid_request", {
    message: parsed.error.issues.map((issue) => issue.message).join(" "),
    details: { issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })) },
  });
}

function isQueued(state: TicketState): boolean {
  return (QUEUED_STATES as readonly TicketState[]).includes(state);
}

function leaseEnd(row: LeaseRow): LeaseEnd | null {
  if (row.endedAt === null || row.endReason === null) return null;
  return { reason: row.endReason, detail: row.endDetail, boardId: row.endBoardId, at: row.endedAt.toISOString() };
}

/** The answer to a request on a ticket that left the queue without a lease. */
function ticketEndedError(row: TicketRow): BoardyardError {
  if (row.state === "cancelled") {
    return new BoardyardError("ticket_cancelled", row.endReason === null ? {} : { reason: row.endReason });
  }
  if (row.state === "unsatisfiable") {
    return new BoardyardError("no_matching_board", {
      message: "The ticket ended: no board could serve it for 60 s.",
    });
  }
  return new BoardyardError("ticket_expired");
}
