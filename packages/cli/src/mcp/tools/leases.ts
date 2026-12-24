// The lease tools of `by mcp` (plan U33, KTD19): acquire, wait_ticket, get_lease, list_my_leases, renew and release.
// `acquire` waits a bounded time and returns a lease or a ticket; the session heartbeats a ticket it created while
// the agent keeps calling tools, and nothing renews a lease but the agent's own calls and its tunnel traffic. Documented in
// docs/features/mcp-user.md.

import { randomUUID } from "node:crypto";
import {
  BoardyardError,
  DEFAULT_LEASE_LIST,
  IDEMPOTENCY_KEY_HEADER,
  IDLE_TIMEOUT,
  type Lease,
  LeaseIdSchema,
  LeaseListSchema,
  type LeaseRequest,
  type LeaseRequestResult,
  LeaseRequestResultSchema,
  LeaseRequestSchema,
  LeaseSchema,
  MAX_LEASE_LIST,
  type Ticket,
  TicketIdSchema,
  TicketSchema,
} from "@boardyard/shared";
import { z } from "zod";
import { parseUntil, UNTIL_FORMS, untilTime } from "../../args.ts";
import { abandonRequest, endedTicket, giveUp, isRefusal, releasedLease, waitingStates } from "../../lease.ts";
import type { McpSession } from "../session.ts";
import { CHANGES, defineTool, READ_ONLY, type Tool } from "./tool.ts";

/** The longest `wait` of acquire and wait_ticket, in seconds: one tool call should not hold the agent longer. */
export const MAX_WAIT_SECONDS = 300;

/** The `wait` of acquire and wait_ticket when the agent gives none, in seconds. */
export const DEFAULT_WAIT_SECONDS = 30;

/** The longest pause between two looks at a ticket while a call waits for its grant. */
const POLL_MS = 1000;

const WaitSchema = z
  .int()
  .min(0)
  .max(MAX_WAIT_SECONDS)
  .default(DEFAULT_WAIT_SECONDS)
  .describe(
    `Seconds this call waits for a board when every matching one is busy, 0 to ${MAX_WAIT_SECONDS}; ${DEFAULT_WAIT_SECONDS} by default. The ticket stays in the queue after it.`,
  );

/** The answer of acquire and wait_ticket: the lease once granted, else the ticket still in the queue. */
export const AcquireResultSchema = z.object({
  lease: LeaseSchema.nullable().describe("The lease, claimed; null while the request waits in the queue."),
  ticket: TicketSchema.nullable().describe(
    "The ticket while no board was granted; call wait_ticket with its id. Null once there is a lease.",
  ),
});
type AcquireResult = z.input<typeof AcquireResultSchema>;

const LeaseArgsSchema = z.strictObject({ leaseId: LeaseIdSchema });

/**
 * The answer of list_my_leases: every lease of the token, each marked whether this agent session requested it,
 * since every session of a machine shares the token of `by login` (docs/decisions/leases.md).
 */
export const MyLeasesSchema = z.object({
  session: z
    .string()
    .nullable()
    .describe(
      "This MCP server's agent session, which it sends with every request: BOARDYARD_SESSION, the agent harness's session ID, or one made at its start.",
    ),
  leases: z.array(
    LeaseSchema.extend({
      thisSession: z
        .boolean()
        .describe(
          "True when this agent session requested the lease (its session is this server's), which subagents of the session share. False for a lease of another agent session that shares your token, or possibly one you requested before this server restarted.",
        ),
    }),
  ),
});

const ACQUIRE = `Lease a board of the farm that matches \`selector\`, or one board per entry of \`items\`, all at once (address them with \`board\` in the per-board tools then; a lease runs one flash, reset or power action at a time, so take boards that need them in parallel in separate leases).

Build your firmware BEFORE you acquire: a lease ends after \`idleTimeout\` seconds without activity, that is a call that names it or bytes through its tunnel while a tool is connected (${IDLE_TIMEOUT.default} by default, ${IDLE_TIMEOUT.min} to ${IDLE_TIMEOUT.max}, i.e. up to 30 minutes), and this MCP server never renews a lease in the background. Request an idleTimeout that fits your edit-build-flash loop, and call \`renew\` before a long build.

For work that outlasts that, or the farm's maxDuration (2 hours by default), such as a soak test or hours of debugging with long pauses, pass \`until\` for a long lease: it has no idle end and no maxDuration, and ends at \`until\` whatever its activity, so \`release\` it as soon as you are done. \`until\` may be at most 7 days ahead (the farm's default) and not after your token expires; the farm answers invalid_request otherwise, and long_lease_limit when the owner's cap on long leases of a chip is reached. With \`until\`, idleTimeout only bounds how long a lease granted from the queue may wait to be claimed.

When every matching board is busy, the call waits up to \`wait\` seconds, then returns a \`ticket\` instead of a lease: the server keeps your place in the queue while you keep calling tools, and \`wait_ticket\` returns the lease once it is granted. A granted lease you do not claim within idleTimeout is lost. When your token, which other agent sessions may share, is at its limit of active leases and waiting tickets, the call does not wait but fails at once with lease_limit, also when a matching board is free: release only leases you took, or try again when one ends. Always \`release\` the lease when you are done. \`no_matching_board\` lists the chips, families, tags and interfaces of the boards that can be leased and the closest boards, and in \`details.unavailable\` the matching boards that cannot be leased now (unplugged, in error, tainted …), at most 3, with \`details.unavailableMore\` counting the rest, which list_boards shows: no request waits for those, so tell the user instead of retrying.

Each item's \`board\` carries \`hardware\` (chip model, package, silicon revision, features, MAC and flash, as the farm's last probe read them): record it with the board ID in your results, so they say which board you tested on.`;

export const leaseTools: Tool[] = [
  defineTool({
    name: "acquire",
    description: ACQUIRE,
    input: z.strictObject({
      selector: LeaseRequestSchema.shape.selector,
      items: LeaseRequestSchema.shape.items.describe(
        "Several boards in one lease, allocated all or nothing; instead of selector.",
      ),
      idleTimeout: LeaseRequestSchema.shape.idleTimeout,
      label: LeaseRequestSchema.shape.label,
      until: z
        .string()
        .optional()
        .describe(
          "Take a long lease that ends at this time: an ISO 8601 time with its zone, e.g. 2026-12-21T08:00:00Z, or a duration from now, e.g. 4h or 2d.",
        ),
      wait: WaitSchema,
    }),
    output: AcquireResultSchema,
    annotations: CHANGES,
    run: async (args, { session, signal }) => {
      const body: Partial<LeaseRequest> = { idleTimeout: args.idleTimeout };
      if (args.selector !== undefined) body.selector = args.selector;
      if (args.items !== undefined) body.items = args.items;
      if (args.label !== undefined) body.label = args.label;
      if (args.until !== undefined) {
        const until = parseUntil(args.until);
        if (until === null) {
          throw new BoardyardError("invalid_request", {
            message: `until takes ${UNTIL_FORMS}, not ${JSON.stringify(args.until)}.`,
            details: { field: "until" },
          });
        }
        body.mode = "long";
        body.until = untilTime(until, session.now());
      }
      const ctx = session.ctx;
      // Not cut short by the call's signal: whatever the request created is then given back below.
      const headers = { [IDEMPOTENCY_KEY_HEADER]: randomUUID() };
      let answer: LeaseRequestResult;
      try {
        answer = await ctx.client.call("createLease", LeaseRequestResultSchema, { json: body, headers });
      } catch (error) {
        // The answer may be lost after the server created a lease or ticket: give back what the same key gets.
        if (!isRefusal(error)) await abandonRequest(ctx, body, headers);
        throw error;
      }
      if (answer.kind === "lease") {
        if (signal.aborted) {
          await releasedLease(ctx, answer.lease.id).catch(() => {});
          throw signal.reason;
        }
        return { lease: answer.lease, ticket: null };
      }
      session.track(answer.ticket);
      try {
        return await waitForLease(session, answer.ticket, args.wait, signal);
      } catch (error) {
        if (signal.aborted) {
          session.forget(answer.ticket.id);
          await giveUp(ctx, answer.ticket.id);
        }
        throw error;
      }
    },
  }),
  defineTool({
    name: "wait_ticket",
    description:
      "Wait up to `wait` seconds for the lease of a ticket that `acquire` returned. Returns the lease (claimed) once granted, or the ticket while it still waits, with its queue position and, in waitingFor, what each board it may get is busy with. A ticket that left the queue without a lease returns its error (ticket_expired, ticket_cancelled, no_matching_board).",
    input: z.strictObject({ ticketId: TicketIdSchema, wait: WaitSchema }),
    output: AcquireResultSchema,
    annotations: CHANGES,
    run: async (args, { session, signal }) => {
      const ticket = await session.ctx.client.call("getTicket", TicketSchema, { params: { id: args.ticketId } });
      return waitForLease(session, ticket, args.wait, signal);
    },
  }),
  defineTool({
    name: "get_lease",
    description:
      "The lease's state, absolute expiry times (idleExpiresAt, hardExpiresAt), boards, and each board's current log cursor. Names the lease, so it counts as activity and claims a granted lease. An ended lease answers lease_ended with the end reason.",
    input: LeaseArgsSchema,
    output: LeaseSchema,
    // Not read-only: it claims a granted lease and moves its idle deadline.
    annotations: { ...CHANGES, idempotentHint: true },
    run: async ({ leaseId }, { session }) =>
      session.ctx.client.call("getLease", LeaseSchema, { params: { id: leaseId } }),
  }),
  defineTool({
    name: "list_my_leases",
    description:
      "Your token's leases, newest last: the active ones by default, or the ended ones with active false. Use it to find a lease again after losing its ID, e.g. after the MCP server restarted. Every agent session on this machine may share your token, so the list can hold leases of other sessions: each lease has thisSession, true only for the leases this session requested. Subagents of one session share it, and after a restart your earlier leases may have thisSession false, so use or release only a lease whose ID you kept or whose label you set; leave any other alone: it is another agent's board. Listing is not activity: it keeps no lease alive.",
    input: z.strictObject({
      active: z.boolean().default(true).describe("true (the default): leases that have not ended; false: ended ones."),
      limit: z
        .int()
        .positive()
        .max(MAX_LEASE_LIST)
        .default(DEFAULT_LEASE_LIST)
        .describe(`Most leases to return, the newest ones, 1 to ${MAX_LEASE_LIST}; ${DEFAULT_LEASE_LIST} by default.`),
    }),
    output: MyLeasesSchema,
    annotations: READ_ONLY,
    run: async (args, { session }) => {
      const { client } = session.ctx;
      const { leases } = await client.call("listLeases", LeaseListSchema, {
        query: { owner: "me", active: String(args.active), limit: String(args.limit) },
      });
      const own = client.agentSession;
      return {
        session: own,
        leases: leases.map((lease) => ({ ...lease, thisSession: own !== null && lease.session === own })),
      };
    },
  }),
  defineTool({
    name: "renew",
    description:
      "Renew the lease: its idle deadline moves to now plus its idleTimeout. Call it before a long build, since this MCP server never renews leases on its own. Returns the lease with its new idleExpiresAt. A long lease (acquire with until) has no idle deadline, and renew does not move its until.",
    input: LeaseArgsSchema,
    output: LeaseSchema,
    annotations: CHANGES,
    run: async ({ leaseId }, { session }) =>
      session.ctx.client.call("renewLease", LeaseSchema, { params: { id: leaseId }, json: {} }),
  }),
  defineTool({
    name: "release",
    description:
      "Release the lease: its boards are cleaned and go back to the pool, and the local tunnels this server opened for it close. Always release a lease when you are done. Releasing a lease that was already released returns it too.",
    input: LeaseArgsSchema,
    output: LeaseSchema,
    annotations: { ...CHANGES, destructiveHint: true, idempotentHint: true },
    run: async ({ leaseId }, { session }) => {
      const { lease } = await releasedLease(session.ctx, leaseId);
      await Promise.all(session.tunnelsOf(leaseId).map((open) => session.closeTunnel(open)));
      return lease;
    },
  }),
];

/**
 * Waits up to `waitSeconds` for the ticket's lease, waking on its events and looking at the ticket at least every
 * POLL_MS. Looking is not a heartbeat (the session heartbeats only its own tickets). Returns the lease, claimed, once
 * granted, or the ticket as it is when the time is up; throws the error of a ticket that left the queue without a
 * lease, and the signal's reason when the call is cancelled.
 */
export async function waitForLease(
  session: McpSession,
  first: Ticket,
  waitSeconds: number,
  signal: AbortSignal,
): Promise<AcquireResult> {
  const { client } = session.ctx;
  const deadline = Date.now() + waitSeconds * 1000;
  let wake: () => void = () => {};
  const events =
    waitSeconds > 0
      ? client.subscribe({
          onEvent: (event) => {
            if ("ticketId" in event.data && event.data.ticketId === first.id) wake();
          },
        })
      : undefined;
  let ticket = first;
  try {
    for (;;) {
      if (ticket.state === "granted" && ticket.leaseId !== null) {
        const lease: Lease = await client.call("getLease", LeaseSchema, { params: { id: ticket.leaseId } });
        session.forget(ticket.id);
        return { lease, ticket: null };
      }
      if (!waitingStates.has(ticket.state)) {
        session.forget(ticket.id);
        endedTicket(ticket);
      }
      const left = deadline - Date.now();
      if (left <= 0) return { lease: null, ticket };
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(done, Math.min(left, POLL_MS, Math.max(session.ctx.heartbeatCapMs, 50)));
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve();
        }
        function onAbort() {
          clearTimeout(timer);
          reject(signal.reason);
        }
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        wake = done;
      });
      ticket = await client.call("getTicket", TicketSchema, { params: { id: ticket.id } });
    }
  } finally {
    events?.close();
  }
}
