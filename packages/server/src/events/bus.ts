// The live side of the event store (plan U11): every event the scheduler publishes after its commit, passed to the
// `WS /events` subscribers allowed to see it, by the rule of `GET /events` (store.ts). Documented in
// docs/features/api-technical.md.

import type { FarmEvent } from "@boardyard/shared";
import type { Queryable } from "../db/repository.ts";
import type { Scheduler } from "../leases/scheduler.ts";
import { canSee, type EventAudience, type EventViewer, eventAudience } from "./store.ts";

type Subscription = { viewer: EventViewer; send: (event: FarmEvent) => void; close: () => void };

/**
 * Fans the scheduler's events out to subscribers. One scheduler subscription serves them all: an event's audience
 * is looked up once, and only when a subscriber that does not see everything is attached, and a subscriber that
 * throws is reported to `onError` without keeping the event from the others. Subscribers get events in commit
 * order, the order of their IDs.
 */
export class EventBus {
  readonly #subscriptions = new Set<Subscription>();
  readonly #q: Queryable;
  readonly #onError: (error: unknown) => void;
  readonly #unsubscribe: () => void;
  #closed = false;

  constructor(scheduler: Scheduler, q: Queryable, onError: (error: unknown) => void) {
    this.#q = q;
    this.#onError = onError;
    this.#unsubscribe = scheduler.subscribe((event, columns) => {
      if (this.#subscriptions.size === 0) return;
      let audience: EventAudience | undefined;
      for (const subscription of [...this.#subscriptions]) {
        if (!subscription.viewer.everything) {
          audience ??= eventAudience(this.#q, columns);
          if (!canSee(subscription.viewer, audience)) continue;
        }
        try {
          subscription.send(event);
        } catch (error) {
          this.#onError(error);
        }
      }
    });
  }

  /** How many subscribers are attached. */
  get size(): number {
    return this.#subscriptions.size;
  }

  /**
   * Sends `viewer`'s events to `send` from now on. `close` is called once if the bus closes first, and at once
   * when it has closed already (a WebSocket that opened during the shutdown). Returns the function that ends the
   * subscription.
   */
  subscribe(viewer: EventViewer, send: (event: FarmEvent) => void, close: () => void = () => {}): () => void {
    if (this.#closed) {
      close();
      return () => {};
    }
    const subscription: Subscription = { viewer, send, close };
    this.#subscriptions.add(subscription);
    return () => {
      this.#subscriptions.delete(subscription);
    };
  }

  /**
   * Ends every subscription, calling its `close`, stops listening to the scheduler, and refuses later subscriptions
   * (server shutdown). A second call does nothing.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe();
    const subscriptions = [...this.#subscriptions];
    this.#subscriptions.clear();
    for (const subscription of subscriptions) {
      try {
        subscription.close();
      } catch (error) {
        this.#onError(error);
      }
    }
  }
}
