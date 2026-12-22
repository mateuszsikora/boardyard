// Getting and giving back a lease (plan U17, KTD11), for `by acquire` and `by run`: the request carries an
// Idempotency-Key, a ticket is heartbeated while `ticket.granted` is awaited on `WS /events`, and a client that gives
// up cancels its ticket and releases the lease the cancel answer names when it was granted in the meantime.
// Documented in docs/features/cli-technical.md.

import { randomUUID } from "node:crypto";
import {
  BoardyardError,
  getOperation,
  IDEMPOTENCY_KEY_HEADER,
  isDoneAnswer,
  type Lease,
  LeaseListSchema,
  type LeaseRequest,
  type LeaseRequestResult,
  LeaseRequestResultSchema,
  LeaseSchema,
  MAX_LEASE_LIST,
  type Ticket,
  TicketSchema,
} from "@boardyard/shared";
import { type LeaseWish, untilTime } from "./args.ts";
import type { Context } from "./context.ts";
import { chipOf, describeWaiting } from "./output.ts";

/** The shortest pause between two ticket heartbeats. */
const MIN_HEARTBEAT_MS = 1000;

/** The lease's board IDs, for notes. */
export const boardsOf = (lease: Lease) => lease.items.map((item) => item.board.id).join(", ");

/**
 * A note about a new lease: its boards, its chip, and when it ends without activity; for a long lease, when it
 * ends whatever its activity.
 */
export function describeLease(lease: Lease): string {
  const boards = lease.items.map((item) => `${item.board.id} (${chipOf(item.board)})`).join(", ");
  const idle = lease.idleTimeout === null ? "" : `; ends after ${lease.idleTimeout} s without activity`;
  const hard = lease.hardExpiresAt === null ? "" : `, at ${lease.hardExpiresAt} at the latest`;
  const until = lease.until === null ? "" : `; a long lease, ends at ${lease.until} unless released before`;
  return `Leased ${boards} as ${lease.id}${idle}${hard}${until}.`;
}

/** A duration as the last note of `by run` and `by exec` gives it: `14s`, `2m14s`, `1h2m14s`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h${minutes}m${seconds}s`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

/**
 * The last note of `by run` and `by exec` after a release: the lease, its board, how long it was held and how the
 * command ended, so that the stderr of parallel sessions interleaved in one log can be read line by line, e.g.
 * `Released lease l-… (c6-a1b2c3) after 2m14s; esptool exited 0.` The outcome comes without its full stop.
 */
export function releasedNote(leaseId: string, boardId: string, heldMs: number, outcome: string): string {
  return `Released lease ${leaseId} (${boardId}) after ${formatElapsed(heldMs)}; ${outcome}.`;
}

/**
 * Releases a lease, also after Ctrl+C (its own signal, CLEANUP_TIMEOUT_MS). A lease that already ended `released`
 * counts as released; any other end is thrown (`lease_ended`, exit 5).
 */
export async function releaseLease(ctx: Context, leaseId: string): Promise<Lease | null> {
  try {
    return await ctx.client.call("releaseLease", LeaseSchema, {
      params: { id: leaseId },
      signal: AbortSignal.timeout(ctx.cleanupTimeoutMs),
    });
  } catch (error) {
    if (error instanceof BoardyardError && isDoneAnswer(getOperation("releaseLease"), error)) return null;
    throw error;
  }
}

/**
 * Releases a lease and returns it ended. A lease that was already released is looked up among the caller's ended
 * leases (listing leases is not activity on them), with `already` set; when it is not among the newest
 * MAX_LEASE_LIST, this throws `lease_ended` (exit 5) without reason `released`, which would read as success.
 */
export async function releasedLease(ctx: Context, leaseId: string): Promise<{ lease: Lease; already: boolean }> {
  const lease = await releaseLease(ctx, leaseId);
  if (lease !== null) return { lease, already: false };
  const list = await ctx.client.call("listLeases", LeaseListSchema, {
    query: { owner: "me", active: "false", limit: String(MAX_LEASE_LIST) },
  });
  const ended = list.leases.find((each) => each.id === leaseId);
  if (ended === undefined) {
    throw new BoardyardError("lease_ended", {
      message: `Lease ${leaseId} was released long ago; it is not among your newest ${MAX_LEASE_LIST} leases.`,
      details: { endReason: "released" },
    });
  }
  return { lease: ended, already: true };
}

/**
 * Leaves the queue: cancels the ticket and, when the answer says it was granted meanwhile, releases that lease
 * (plan KTD11). Never throws; what went wrong is noted on stderr.
 */
export async function giveUp(ctx: Context, ticketId: string): Promise<void> {
  let ticket: Ticket;
  try {
    ticket = await ctx.client.call("cancelTicket", TicketSchema, {
      params: { id: ticketId },
      signal: AbortSignal.timeout(ctx.cleanupTimeoutMs),
    });
  } catch (error) {
    if (error instanceof BoardyardError && isDoneAnswer(getOperation("cancelTicket"), error)) return;
    ctx.out.note(`Could not cancel ticket ${ticketId}: ${(error as Error).message}`);
    return;
  }
  if (ticket.state !== "granted" || ticket.leaseId === null) return;
  try {
    await releaseLease(ctx, ticket.leaseId);
    ctx.out.note(`Released lease ${ticket.leaseId}, granted while the ticket was being cancelled.`);
  } catch (error) {
    ctx.out.note(`Could not release lease ${ticket.leaseId}: ${(error as Error).message}`);
  }
}

/**
 * Gives back what a lease request interrupted by Ctrl+C may have created on the server before its answer was lost:
 * the same request with the same Idempotency-Key gets that lease or ticket again (plan KTD11), which is then
 * released or cancelled. When the first request never arrived, this creates the lease only to release it. Never
 * throws; what went wrong is noted on stderr.
 */
export async function abandonRequest(ctx: Context, body: Partial<LeaseRequest>, headers: Record<string, string>) {
  let answer: LeaseRequestResult;
  try {
    answer = await ctx.client.call("createLease", LeaseRequestResultSchema, {
      json: body,
      headers,
      signal: AbortSignal.timeout(ctx.cleanupTimeoutMs),
    });
  } catch (error) {
    if (!isRefusal(error)) {
      ctx.out.note(
        `Could not check whether the interrupted lease request created a lease: ${(error as Error).message}`,
      );
    }
    return;
  }
  if (answer.kind === "ticket") return giveUp(ctx, answer.ticket.id);
  await releaseInterrupted(ctx, answer.lease.id);
}

/**
 * Releases a lease whose request was interrupted before the caller got its ID. Never throws; what went wrong is
 * noted on stderr.
 */
export async function releaseInterrupted(ctx: Context, leaseId: string): Promise<void> {
  try {
    await releaseLease(ctx, leaseId);
    ctx.out.note(`Released lease ${leaseId}, granted to the interrupted request.`);
  } catch (error) {
    ctx.out.note(`Could not release lease ${leaseId}: ${(error as Error).message}`);
  }
}

/** True for a server's answer that refused a request for good (a non-retryable 4xx), so it created nothing. */
export function isRefusal(error: unknown): boolean {
  return error instanceof BoardyardError && !error.retryable && error.status !== null && error.status < 500;
}

/** Throws the error a ticket that left the queue without a lease ended with. */
export function endedTicket(ticket: Ticket): never {
  if (ticket.state === "expired") throw new BoardyardError("ticket_expired");
  const error = ticket.ended?.error;
  if (error) throw BoardyardError.fromBody({ error });
  if (ticket.state === "cancelled") throw new BoardyardError("ticket_cancelled");
  throw new BoardyardError("no_matching_board", { message: `The ticket ended ${ticket.state}.` });
}

/** The states of a ticket still in the queue. */
export const waitingStates: ReadonlySet<Ticket["state"]> = new Set<Ticket["state"]>([
  "waiting",
  "starving",
  "allocating",
]);

/** The errors of a heartbeat on a ticket that left the queue. */
const TICKET_GONE = new Set(["ticket_expired", "ticket_cancelled", "not_found"]);

/** How long the wait gives the event stream to open before the first heartbeat. */
const EVENTS_READY_MS = 2000;

/**
 * Requests a lease for `wish`: returns it when a board is free; otherwise waits in the queue up to `wish.waitSeconds`
 * (not at all when 0), heartbeating the ticket and noting on stderr its position and what the boards it waits for are
 * doing, whenever either changes, and returns the granted lease once claimed. On a timeout it gives up and throws
 * `queue_timeout` (exit 4); when the ticket ends without a lease it throws the error it ended with
 * (`no_matching_board`, exit 3, for an unsatisfiable one); on Ctrl+C it gives up and throws the signal's reason. With
 * `wish.until` it requests a long lease, a duration counted from `ctx.now` (Date.now by default).
 */
export async function acquire(ctx: Context, wish: LeaseWish): Promise<Lease> {
  const [only] = wish.items;
  const body: Partial<LeaseRequest> =
    wish.items.length === 1 && only !== undefined ? { selector: only } : { items: wish.items };
  if (wish.idleTimeout !== undefined) body.idleTimeout = wish.idleTimeout;
  if (wish.label !== undefined) body.label = wish.label;
  if (wish.until !== undefined) {
    body.mode = "long";
    body.until = untilTime(wish.until, (ctx.now ?? Date.now)());
  }
  const headers = { [IDEMPOTENCY_KEY_HEADER]: randomUUID() };
  let answer: LeaseRequestResult;
  try {
    answer = await ctx.client.call("createLease", LeaseRequestResultSchema, { json: body, headers });
  } catch (error) {
    if (ctx.signal.aborted) await abandonRequest(ctx, body, headers);
    throw error;
  }
  if (answer.kind === "lease") return answer.lease;
  const ticket = answer.ticket;
  if (wish.waitSeconds <= 0) {
    await giveUp(ctx, ticket.id);
    throw new BoardyardError("queue_timeout", {
      message: `Every matching board is busy (the request would be number ${ticket.position ?? "?"} in the queue).`,
      hint: "Leave out --wait 0 to wait up to 10 minutes, give a --wait DURATION, or relax the selector.",
      details: { ticket },
    });
  }
  return waitForGrant(ctx, ticket, wish.waitSeconds);
}

async function waitForGrant(ctx: Context, first: Ticket, waitSeconds: number): Promise<Lease> {
  const deadline = Date.now() + waitSeconds * 1000;
  let wake: () => void = () => {};
  let dropped = false;
  const events = ctx.client.subscribe({
    onEvent: (event) => {
      if ("ticketId" in event.data && event.data.ticketId === first.id) wake();
    },
    onDrop: (reason) => {
      if (!dropped) ctx.out.note(`Event stream ${reason}; reconnecting, and heartbeats keep the ticket meanwhile.`);
      dropped = true;
    },
    onOpen: () => {
      if (dropped) ctx.out.note("Event stream reconnected.");
      dropped = false;
      wake();
    },
  });
  let noted = "";
  let ticket = first;
  /** False once the server says the ticket left the queue, when there is nothing to cancel. */
  let queued = true;
  try {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([events.ready, new Promise((resolve) => (timer = setTimeout(resolve, EVENTS_READY_MS)))]);
    clearTimeout(timer);
    for (;;) {
      try {
        ticket = await ctx.client.call("heartbeatTicket", TicketSchema, { params: { id: ticket.id } });
      } catch (error) {
        if (error instanceof BoardyardError && TICKET_GONE.has(error.code)) queued = false;
        throw error;
      }
      if (ticket.state === "granted" && ticket.leaseId !== null) {
        return await ctx.client.call("getLease", LeaseSchema, { params: { id: ticket.leaseId } });
      }
      if (!waitingStates.has(ticket.state)) {
        queued = false;
        endedTicket(ticket);
      }
      const waiting = describeWaiting(ticket);
      const note = `Waiting in the queue: position ${ticket.position ?? "?"} (ticket ${ticket.id}).${waiting && ` ${waiting}`}`;
      if (note !== noted) ctx.out.note(note);
      noted = note;
      const now = Date.now();
      if (now >= deadline) {
        throw new BoardyardError("queue_timeout", {
          message: `No board was granted within ${formatSeconds(waitSeconds)}; the ticket was cancelled.`,
        });
      }
      const expires = ticket.heartbeatExpiresAt === null ? Infinity : Date.parse(ticket.heartbeatExpiresAt) - now;
      const pause = Math.max(MIN_HEARTBEAT_MS, Math.min(ctx.heartbeatCapMs, expires / 3));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(done, Math.min(pause, deadline - now));
        function done() {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
          resolve();
        }
        function onAbort() {
          clearTimeout(timer);
          reject(ctx.signal.reason);
        }
        if (ctx.signal.aborted) return onAbort();
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        wake = done;
      });
    }
  } catch (error) {
    if (queued) await giveUp(ctx, ticket.id);
    throw error;
  } finally {
    events.close();
  }
}

export function formatSeconds(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}
