// The serialized domain core (plan KTD2): every lease, ticket and board transition is a synchronous command that
// runs in one SQLite transaction; only after the commit do its effects run and its events reach subscribers.
// Documented in docs/features/leases-technical.md.

import type { EventLevel, EventOf, EventType, FarmEvent } from "@boardyard/shared";
import type { Clock } from "../clock.ts";
import type { Repository, Transaction } from "../db/repository.ts";
import { event as eventTable } from "../db/schema.ts";

/** An event as a command emits it; the scheduler gives it its ID and time. */
export type EventInput<T extends EventType = EventType> = {
  type: T;
  data: EventOf<T>["data"];
  level?: EventLevel;
  /** Columns of the event row that `GET /events` and the UI filter on; they do not reach the event itself. */
  boardId?: string | null;
  leaseId?: string | null;
  ticketId?: string | null;
};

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

type Job = { kind: "event"; event: FarmEvent } | { kind: "effect"; run: () => void };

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
  readonly #subscribers = new Set<(event: FarmEvent) => void>();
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

  /** Adds a subscriber for every event after its commit; returns the function that removes it. */
  subscribe(listener: (event: FarmEvent) => void): () => void {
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
          emit: (input) => jobs.push({ kind: "event", event: insertEvent(tx, now, input) }),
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
          else for (const listener of this.#subscribers) listener(job.event);
        } catch (error) {
          this.#onError(error);
        }
      }
    } finally {
      this.#draining = false;
    }
  }
}

/** Writes the event row and returns the event as subscribers and `GET /events` see it. */
function insertEvent(tx: Transaction, now: Date, input: Omit<EventInput, "data"> & { data: unknown }): FarmEvent {
  const level = input.level ?? "info";
  const row = tx
    .insert(eventTable)
    .values({
      type: input.type,
      level,
      at: now,
      boardId: input.boardId ?? null,
      leaseId: input.leaseId ?? null,
      ticketId: input.ticketId ?? null,
      data: input.data as Record<string, unknown>,
    })
    .returning({ id: eventTable.id })
    .get();
  return { id: String(row.id), type: input.type, at: now.toISOString(), level, data: input.data } as FarmEvent;
}
