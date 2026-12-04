// The serialized domain core (plan KTD2): every lease, ticket and board transition is a synchronous command that
// runs in one SQLite transaction; only after the commit do its effects run and its events reach subscribers.
// Documented in docs/features/leases-technical.md.

import type { EventLevel, EventOf, EventType, FarmEvent } from "@boardyard/shared";
import type { Clock } from "../clock.ts";
import type { Repository, Transaction } from "../db/repository.ts";
import { event as eventTable } from "../db/schema.ts";
import { recordNotification } from "../events/notifications.ts";

/** An event as a command emits it; the scheduler gives it its ID and time. */
export type EventInput<T extends EventType = EventType> = {
  type: T;
  data: EventOf<T>["data"];
  level?: EventLevel;
  /**
   * Columns of the event row that `GET /events` and the UI filter on; they do not reach the event itself. An event
   * about a lease or a ticket must set `leaseId` or `ticketId`: who may see an event is decided from these columns
   * alone (events/store.ts), so one that names its lease only in `data` reaches every token.
   */
  boardId?: string | null;
  leaseId?: string | null;
  ticketId?: string | null;
  /**
   * Stores the event as a notification for the owner (the `notification` column, plan U28's list with a read flag):
   * a board taken out of the pool, flash health warnings, a lease its board ended. A repeat within an hour of an
   * unread notification with the same key adds to that one's count instead (events/notifications.ts). Does not
   * reach the event itself.
   */
  notification?: boolean;
};

/** The columns of a stored event that `GET /events` filters on, as subscribers get them beside the event. */
export type EventColumns = { boardId: string | null; leaseId: string | null; ticketId: string | null };

/** What a subscriber is called with for each event after its commit. */
export type EventListener = (event: FarmEvent, columns: EventColumns) => void;

export interface CommandContext {
  readonly tx: Transaction;
  /** Wall time of the command, the same for everything it writes. */
  readonly now: Date;
  /** Monotonic time of the command. */
  readonly mono: number;
  /** Stores the event in this transaction; subscribers get it after the commit, in the order of emit and effect. */
  emit<T extends EventType>(event: EventInput<T>): void;
  /** Updates in-memory state once the transaction has committed, before `run` returns. Never runs on rollback. */
  commit(update: () => void): void;
  /** Runs after the commit, in order with the events: closing tunnels, starting a cleanup, other hooks. */
  effect(effect: () => void): void;
}

type Job = { kind: "event"; event: FarmEvent; columns: EventColumns } | { kind: "effect"; run: () => void };

/**
 * Applies one command at a time. `run` refuses to start a command while another one's transaction is open, so a
 * command can never interleave with another. After the commit, the command's `commit` updates run, then `run`
 * returns, then its events and effects run from one queue in the order the command produced them. An update that
 * throws is reported to `onError` and the rest still run. When an effect
 * or a subscriber runs a command of its own, that command's events and effects join the end of the same queue, so
 * subscribers see all events in commit order. A command that throws rolls back and runs nothing.
 */
export class Scheduler {
  readonly #repo: Repository;
  readonly #clock: Clock;
  readonly #onError: (error: unknown) => void;
  readonly #subscribers = new Set<EventListener>();
  readonly #queue: Job[] = [];
  #inCommand: string | undefined;
  #draining = false;

  constructor(repo: Repository, clock: Clock, onError: (error: unknown) => void) {
    this.#repo = repo;
    this.#clock = clock;
    this.#onError = onError;
  }

  get repo(): Repository {
    return this.#repo;
  }

  get clock(): Clock {
    return this.#clock;
  }

  /**
   * Adds a subscriber for every event after its commit, called with the event and its row's columns; returns the
   * function that removes it.
   */
  subscribe(listener: EventListener): () => void {
    this.#subscribers.add(listener);
    return () => this.#subscribers.delete(listener);
  }

  /** Runs `command` as one transition. `name` appears in the error when a command is started inside another. */
  run<T>(name: string, command: (ctx: CommandContext) => T extends PromiseLike<unknown> ? never : T): T {
    if (this.#inCommand !== undefined) {
      throw new Error(`Scheduler: command ${name} started inside command ${this.#inCommand}.`);
    }
    const updates: (() => void)[] = [];
    const jobs: Job[] = [];
    const now = this.#clock.now();
    const mono = this.#clock.monotonic();
    this.#inCommand = name;
    let result: T;
    try {
      result = this.#repo.transaction((tx) => {
        const ctx: CommandContext = {
          tx,
          now,
          mono,
          emit: (input) => jobs.push({ kind: "event", ...insertEvent(tx, now, input) }),
          commit: (update) => updates.push(update),
          effect: (run) => jobs.push({ kind: "effect", run }),
        };
        return command(ctx);
      }) as T;
    } finally {
      this.#inCommand = undefined;
    }
    // The transaction is committed: an update that throws is reported, and the others, the events and the effects
    // still run, so subscribers never miss an event that is in the event table.
    for (const update of updates) {
      try {
        update();
      } catch (error) {
        this.#onError(error);
      }
    }
    this.#queue.push(...jobs);
    // A command run by an effect or a subscriber leaves its jobs to the drain already running, which keeps order.
    if (!this.#draining) this.#drain();
    return result;
  }

  /** True while a command's transaction is open. */
  get busy(): boolean {
    return this.#inCommand !== undefined;
  }

  #drain(): void {
    this.#draining = true;
    try {
      for (let job = this.#queue.shift(); job !== undefined; job = this.#queue.shift()) {
        try {
          if (job.kind === "effect") job.run();
          else for (const listener of this.#subscribers) listener(job.event, job.columns);
        } catch (error) {
          this.#onError(error);
        }
      }
    } finally {
      this.#draining = false;
    }
  }
}

/** Writes the event row and returns the event as subscribers and `GET /events` see it, with the row's columns. */
function insertEvent(
  tx: Transaction,
  now: Date,
  input: Omit<EventInput, "data"> & { data: unknown },
): { event: FarmEvent; columns: EventColumns } {
  const level = input.level ?? "info";
  const columns: EventColumns = {
    boardId: input.boardId ?? null,
    leaseId: input.leaseId ?? null,
    ticketId: input.ticketId ?? null,
  };
  const notificationKey =
    input.notification === true
      ? recordNotification(tx, now, { type: input.type, data: input.data, boardId: columns.boardId })
      : null;
  const row = tx
    .insert(eventTable)
    .values({
      type: input.type,
      level,
      at: now,
      ...columns,
      data: input.data as Record<string, unknown>,
      notification: notificationKey !== null,
      notificationKey,
    })
    .returning({ id: eventTable.id })
    .get();
  const event = { id: String(row.id), type: input.type, at: now.toISOString(), level, data: input.data } as FarmEvent;
  return { event, columns };
}
