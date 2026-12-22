import { randomUUID } from "node:crypto";
import type { LogCursor } from "@boardyard/shared";
import { and, eq } from "drizzle-orm";
import type { Clock, TimeoutHandle } from "../clock.ts";
import type { Repository } from "../db/repository.ts";
import { lease, leaseItem } from "../db/schema.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import type { Logger } from "../log.ts";
import { DiskGuard } from "./disk-guard.ts";
import { encodeCursor, segmentEndOffset } from "./log-format.ts";
import { type ReadLogOptions, readLog } from "./log-reader.ts";
import { openSessionLog, type SessionLogWriter } from "./log-writer.ts";
import { LogicalPort, type PortDevice } from "./logical-port.ts";
import { LogRetention, retentionLimits } from "./retention.ts";
import { SqliteSegmentIndex } from "./segment-index.ts";
import type { LineState, TransportOpener } from "./transport.ts";

const INIT_RETRY_MS = 1000;

type Recording = {
  lifetime: AbortController;
  leaseId: string;
  boardId: string;
  retry?: TimeoutHandle;
  writer?: SessionLogWriter;
  port?: LogicalPort;
  unguard?: () => void;
};

type Options = {
  dataDir: string;
  repo: Repository;
  clock: Clock;
  engine: LeaseEngine;
  logger: Logger;
  open: TransportOpener;
  preferredInterface: (boardId: string) => PortDevice | undefined;
  /** The lines a board's port sets after opening `device` while the lease has set none (the driver's `openLines`). */
  openLines?: (boardId: string, device: PortDevice) => LineState | null;
  /**
   * Resets a board's USB-Serial/JTAG device from the host when it stopped answering (`LogicalPortOptions.usbReset`).
   * `signal` aborts when the lease or the server ends, so closing the port does not wait for the reset.
   */
  usbReset?: (boardId: string, device: PortDevice, signal: AbortSignal) => Promise<boolean>;
  /**
   * Resolves once nothing else holds the board's port (the healthcheck's console: a check, identify or the owner's
   * serial preview), so the lease's port never meets a tty that is still locked by its previous user.
   */
  released?: (boardId: string) => Promise<void>;
};

/**
 * The cap of a board's log in the lease `leaseId`: for a long lease (plan U27), the setting `logs.longLeaseMaxBytes`,
 * read again whenever a segment closes, so a change applies to running long leases; undefined (no cap) for any other.
 */
export function logCapOf(repo: Repository, leaseId: string): (() => number) | undefined {
  const mode = repo.db.select({ mode: lease.mode }).from(lease).where(eq(lease.id, leaseId)).get()?.mode;
  return mode === "long" ? () => retentionLimits(repo).longLeaseMaxBytes : undefined;
}

/** Serializes port ownership changes per board, including release followed immediately by another grant. */
export class LeaseRecordings {
  readonly #active = new Map<string, Recording>();
  readonly #writers = new Map<string, SessionLogWriter>();
  readonly #index: SqliteSegmentIndex;
  readonly #pending = new Map<string, Promise<void>>();
  readonly #runId = randomUUID();
  readonly #guard: DiskGuard;
  readonly #unsubscribe: (() => void)[];
  readonly #options: Options;

  readonly retention: LogRetention;
  #sweep: Promise<void> | undefined;

  constructor(options: Options) {
    this.#options = options;
    this.#index = new SqliteSegmentIndex(options.repo.db);
    this.retention = new LogRetention(options.repo, options.dataDir, options.logger);
    let nextSweep = 0;
    this.#guard = new DiskGuard({
      path: options.dataDir,
      clock: options.clock,
      logger: options.logger,
      onChecked: (underPressure) => {
        if (this.#sweep || (!underPressure && options.clock.monotonic() < nextSweep)) return;
        nextSweep = options.clock.monotonic() + 60_000;
        this.#sweep = this.retention
          .sweep(options.clock.now(), underPressure, (board) => this.#pending.has(board))
          .catch((error: unknown) => options.logger.error("log retention:", error))
          .finally(() => {
            this.#sweep = undefined;
          });
      },
    });
    this.#guard.start();
    this.#unsubscribe = [
      options.engine.onLeaseStarted(({ leaseId, boardIds }) => {
        for (const boardId of boardIds) this.#start({ leaseId, boardId, lifetime: new AbortController() });
      }),
      options.engine.onLeaseEnded(({ boardIds }) => {
        for (const boardId of boardIds) this.#end(boardId);
      }),
    ];
  }

  #queue(boardId: string, work: () => Promise<void>) {
    const next = (this.#pending.get(boardId) ?? Promise.resolve()).then(work).catch((error: unknown) => {
      this.#options.logger.error(`serial recording for ${boardId}:`, error);
    });
    this.#pending.set(boardId, next);
    void next.then(() => {
      if (this.#pending.get(boardId) === next) this.#pending.delete(boardId);
    });
  }

  #start(session: Recording) {
    this.#active.set(session.boardId, session);
    this.#queue(session.boardId, () => this.#attach(session));
  }

  #cancelRetry(session: Recording) {
    if (session.retry === undefined) return;
    this.#options.clock.clearTimeout(session.retry);
    delete session.retry;
  }

  async #attach(session: Recording, device?: PortDevice, previous?: PortDevice) {
    const { boardId, leaseId } = session;
    if (this.#active.get(boardId) !== session) return;
    if (session.port) {
      if (device) await session.port.deviceAdded(device, previous);
      return;
    }

    const { dataDir, clock, logger } = this.#options;
    this.#cancelRetry(session);
    try {
      if (!session.writer) {
        const maxBytes = logCapOf(this.#options.repo, leaseId);
        session.writer = await openSessionLog({
          dataDir,
          index: this.#index,
          clock,
          boardId,
          leaseId,
          runId: this.#runId,
          ...(maxBytes !== undefined && { maxBytes }),
          onError: (error) => logger.error(`serial log for ${boardId}:`, error),
        });
        this.#writers.set(boardId, session.writer);
        session.unguard = this.#guard.add(session.writer);
        // Lease end queues the close behind this attempt.
        if (this.#active.get(boardId) !== session) return;
      }
      device ??= this.#options.preferredInterface(boardId);
      if (!device) return;
      await this.#options.released?.(boardId);
      if (this.#active.get(boardId) !== session) return;
      session.port = await this.#openPort(session.writer, device, session.lifetime.signal);
    } catch (error) {
      if (this.#active.get(boardId) === session) {
        session.retry = clock.setTimeout(() => {
          delete session.retry;
          this.#queue(boardId, () => this.#attach(session));
        }, INIT_RETRY_MS);
      }
      throw error;
    }
  }

  #openPort(writer: SessionLogWriter, device: PortDevice, lifetime: AbortSignal) {
    const db = this.#options.repo.db;
    const item = and(eq(leaseItem.leaseId, writer.leaseId), eq(leaseItem.boardId, writer.boardId));
    const saved = db
      .select({ baud: leaseItem.baud, dtr: leaseItem.dtr, rts: leaseItem.rts })
      .from(leaseItem)
      .where(item)
      .get();
    return LogicalPort.open(
      {
        boardId: writer.boardId,
        open: this.#options.open,
        ...(saved?.baud != null && { baud: saved.baud }),
        ...(saved?.dtr != null && saved.rts != null && { lines: { dtr: saved.dtr, rts: saved.rts } }),
        openLines: (device) => this.#options.openLines?.(writer.boardId, device) ?? null,
        usbReset: async (device) => (await this.#options.usbReset?.(writer.boardId, device, lifetime)) ?? false,
        onSettings: (settings) => db.update(leaseItem).set(settings).where(item).run(),
        logger: this.#options.logger,
        recorder: writer,
        wait: (ms) => new Promise((resolve) => this.#options.clock.setTimeout(resolve, ms)),
        now: () => this.#options.clock.monotonic(),
      },
      device,
    );
  }

  interfaceChanged(boardId: string, device: PortDevice, present: boolean, previous?: PortDevice) {
    const session = this.#active.get(boardId);
    if (!session) return;
    this.#queue(boardId, async () => {
      if (this.#active.get(boardId) !== session) return;
      if (present) await this.#attach(session, device, previous);
      else session.port?.deviceRemoved(device);
    });
  }

  #end(boardId: string) {
    const session = this.#active.get(boardId);
    if (!session) return;
    this.#active.delete(boardId);
    session.lifetime.abort();
    this.#cancelRetry(session);
    session.port?.record(null);
    this.#queue(boardId, async () => {
      session.unguard?.();
      try {
        await Promise.all([session.port?.close(), session.writer?.close()]);
      } finally {
        this.#writers.delete(boardId);
      }
    });
  }

  /** Resolves once the board's port is closed or handed on: cleanup (plan U15) waits for it before its first step. */
  async released(boardId: string): Promise<void> {
    while (this.#pending.has(boardId)) await this.#pending.get(boardId);
  }

  /** Flush the live writer before resolving a cursor, which can include bytes queued in memory. */
  async read(options: Omit<ReadLogOptions, "dataDir" | "index" | "ended">) {
    const { leaseId, boardId } = options;
    await this.#pending.get(boardId);
    const writer = this.#writers.get(boardId);
    if (writer?.leaseId === leaseId) await writer.flush();
    return readLog({
      ...options,
      dataDir: this.#options.dataDir,
      index: this.#index,
      ended: this.#active.get(boardId)?.leaseId !== leaseId,
    });
  }

  leaseSignal(leaseId: string, boardId: string) {
    const session = this.#active.get(boardId);
    return session?.leaseId === leaseId ? session.lifetime.signal : undefined;
  }

  async readyPort(leaseId: string, boardId: string) {
    await this.#pending.get(boardId);
    return this.port(leaseId, boardId);
  }

  port(leaseId: string, boardId: string) {
    const session = this.#active.get(boardId);
    return session?.leaseId === leaseId ? session.port : undefined;
  }

  cursor(leaseId: string, boardId: string): LogCursor {
    const writer = this.#writers.get(boardId);
    if (writer?.leaseId === leaseId) return writer.cursor();
    const segment = this.#index.list(leaseId, boardId).at(-1);
    return segment
      ? encodeCursor({
          seq: segment.seq,
          offset: segmentEndOffset(segment.sizeBytes, segment.loss?.bytes),
          skip: 0,
        })
      : "c_0";
  }

  async close() {
    for (const unsubscribe of this.#unsubscribe) unsubscribe();
    this.#guard.stop();
    for (const boardId of this.#active.keys()) this.#end(boardId);
    await Promise.all([this.#sweep, ...this.#pending.values()]);
  }
}
