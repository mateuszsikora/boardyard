// What one `by mcp` process keeps between tool calls (plan U33, KTD19): when the agent last called a tool, the
// tickets this process created and heartbeats, and the local tunnels it opened. It heartbeats a ticket only while
// the agent has called some tool within that request's idleTimeout, and stops once the granted lease is claimed, so
// an abandoned ticket or granted lease expires although the process lives on. It never renews a lease. On close it
// cancels its tickets and closes its tunnels; leases are left to their idleTimeout. Documented in
// docs/features/mcp-technical.md.

import { BoardyardError, type Ticket, TicketSchema } from "@boardyard/shared";
import { answerSeen } from "../client.ts";
import type { Context } from "../context.ts";
import { waitingStates } from "../lease.ts";
import type { Tunnel } from "../tunnel/local-listener.ts";

/** The shortest pause between two heartbeat rounds. */
const MIN_HEARTBEAT_MS = 1000;

/** The errors of a heartbeat on a ticket that left the queue: nothing left to heartbeat or cancel. */
const TICKET_GONE = new Set(["ticket_expired", "ticket_cancelled", "not_found", "no_matching_board"]);

type OwnTicket = {
  id: string;
  /** The request's idleTimeout in seconds: how long after the agent's last tool call the ticket is still kept. */
  idleTimeout: number;
  /** The granted lease, once the ticket was granted; heartbeats then keep it until it is claimed. */
  leaseId: string | null;
  /** When the server expires the ticket without a heartbeat, in the session's clock; null when unknown. */
  expiresAt: number | null;
};

/** A local tunnel this process opened, one per lease and board (plan KTD22). */
export type OpenTunnel = { leaseId: string; boardId: string; tunnel: Tunnel };

export type SessionOptions = {
  /** The clock activity and ticket expiry are measured with; Date.now unless given (tests use the server's). */
  now?: () => number;
};

export class McpSession {
  readonly ctx: Context;
  readonly #now: () => number;
  #lastCall: number;
  #running = 0;
  readonly #tickets = new Map<string, OwnTicket>();
  readonly #tunnels = new Map<string, OpenTunnel>();
  /** Tunnels being opened, so two calls at once for one board open one tunnel. */
  readonly #opening = new Map<string, Promise<OpenTunnel>>();
  #timer: NodeJS.Timeout | undefined;
  #beating = false;
  #closed = false;

  constructor(ctx: Context, options: SessionOptions = {}) {
    this.ctx = ctx;
    this.#now = options.now ?? Date.now;
    this.#lastCall = this.#now();
  }

  now(): number {
    return this.#now();
  }

  /** Marks the start of a tool call: the agent is active until its end, and for idleTimeout after it. */
  begin(): void {
    this.#running++;
    this.#lastCall = this.#now();
  }

  /** Marks the end of a tool call. */
  end(): void {
    this.#running = Math.max(0, this.#running - 1);
    this.#lastCall = this.#now();
  }

  /** True while a tool call runs, or when the last one ended less than `seconds` ago. */
  activeWithin(seconds: number): boolean {
    return this.#running > 0 || this.#now() - this.#lastCall < seconds * 1000;
  }

  /** Starts heartbeating a ticket this process created. */
  track(ticket: Ticket): void {
    if (this.#closed) return;
    this.#tickets.set(ticket.id, {
      id: ticket.id,
      idleTimeout: ticket.idleTimeout,
      leaseId: ticket.leaseId,
      expiresAt: ticket.heartbeatExpiresAt === null ? null : Date.parse(ticket.heartbeatExpiresAt),
    });
    this.#schedule(0);
  }

  /** True when this process created the ticket and still heartbeats it. */
  owns(ticketId: string): boolean {
    return this.#tickets.has(ticketId);
  }

  /** Stops heartbeating a ticket: it left the queue, or the caller gave it up. */
  forget(ticketId: string): void {
    this.#tickets.delete(ticketId);
  }

  /**
   * A tool call named the lease, which claims it (plan KTD11): the ticket it was granted to needs no more heartbeats,
   * which from now on would change nothing.
   */
  claimed(leaseId: string): void {
    for (const ticket of this.#tickets.values()) if (ticket.leaseId === leaseId) this.#tickets.delete(ticket.id);
  }

  /** The IDs of the tickets this process heartbeats, for tests. */
  ticketIds(): string[] {
    return [...this.#tickets.keys()];
  }

  tunnel(leaseId: string, boardId: string): OpenTunnel | undefined {
    return this.#tunnels.get(`${leaseId}/${boardId}`);
  }

  tunnelsOf(leaseId: string): OpenTunnel[] {
    return [...this.#tunnels.values()].filter((each) => each.leaseId === leaseId);
  }

  /**
   * The board's tunnel: the open one, the one another call is opening, or a new one from `open`, which is then
   * kept (`created` true). A tunnel that finishes opening after close() is closed at once.
   */
  async tunnelFor(
    leaseId: string,
    boardId: string,
    open: () => Promise<Tunnel>,
  ): Promise<{ open: OpenTunnel; created: boolean }> {
    const key = `${leaseId}/${boardId}`;
    const existing = this.#tunnels.get(key);
    if (existing !== undefined) return { open: existing, created: false };
    const pending = this.#opening.get(key);
    if (pending !== undefined) return { open: await pending, created: false };
    // The tunnel's own requests (its lease watch) are not the calling tool's.
    const opening = answerSeen.exit(open).then(async (tunnel) => {
      const opened = { leaseId, boardId, tunnel };
      if (this.#closed) await tunnel.close();
      else this.addTunnel(opened);
      return opened;
    });
    this.#opening.set(key, opening);
    try {
      return { open: await opening, created: true };
    } finally {
      this.#opening.delete(key);
    }
  }

  /** Keeps a tunnel until it is closed or ends on its own (the lease ended). */
  addTunnel(open: OpenTunnel): void {
    const key = `${open.leaseId}/${open.boardId}`;
    this.#tunnels.set(key, open);
    void open.tunnel.ended.then(async (error) => {
      if (this.#tunnels.get(key) !== open) return;
      this.#tunnels.delete(key);
      this.ctx.out.note(`Tunnel ${open.tunnel.url} to ${open.boardId} closed: ${error.message}`);
      await open.tunnel.close();
    });
  }

  async closeTunnel(open: OpenTunnel): Promise<void> {
    const key = `${open.leaseId}/${open.boardId}`;
    if (this.#tunnels.get(key) === open) this.#tunnels.delete(key);
    await open.tunnel.close();
  }

  /**
   * Ends the session as KTD19 says: stops heartbeating, cancels the tickets still in the queue (a ticket granted
   * meanwhile keeps its lease, which ends after its idleTimeout), and closes every tunnel. Never throws.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#timer);
    const tickets = [...this.#tickets.values()].filter((ticket) => ticket.leaseId === null);
    this.#tickets.clear();
    const tunnels = [...this.#tunnels.values()];
    this.#tunnels.clear();
    await Promise.all([
      ...tickets.map(async (ticket) => {
        try {
          await this.ctx.client.call("cancelTicket", TicketSchema, {
            params: { id: ticket.id },
            signal: AbortSignal.timeout(this.ctx.cleanupTimeoutMs),
          });
        } catch (error) {
          if (!(error instanceof BoardyardError && TICKET_GONE.has(error.code))) {
            this.ctx.out.note(`Could not cancel ticket ${ticket.id}: ${(error as Error).message}`);
          }
        }
      }),
      ...tunnels.map((open) => open.tunnel.close()),
    ]);
  }

  /** Stops every timer and tunnel without telling the server anything, as a killed process would; for tests. */
  async kill(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#tickets.clear();
    const tunnels = [...this.#tunnels.values()];
    this.#tunnels.clear();
    await Promise.all(tunnels.map((open) => open.tunnel.close()));
  }

  #schedule(ms: number): void {
    if (this.#closed || this.#beating) return;
    clearTimeout(this.#timer);
    if (this.#tickets.size === 0) return;
    // Outside the context of the tool call that scheduled it, so its answers are not counted as that call's.
    this.#timer = setTimeout(() => answerSeen.exit(() => void this.#beat()), ms);
  }

  /** One heartbeat round over the tickets whose agent is still active, then the next round. */
  async #beat(): Promise<void> {
    this.#beating = true;
    try {
      for (const ticket of [...this.#tickets.values()]) {
        if (this.#closed) return;
        // Left to expire while the agent is quiet; when it comes back, the next heartbeat says whether it has.
        if (!this.activeWithin(ticket.idleTimeout)) continue;
        try {
          const answer = await this.ctx.client.call("heartbeatTicket", TicketSchema, {
            params: { id: ticket.id },
            quiet: true,
            signal: AbortSignal.timeout(this.ctx.cleanupTimeoutMs),
          });
          if (answer.state === "granted") ticket.leaseId = answer.leaseId;
          else if (!waitingStates.has(answer.state)) this.#tickets.delete(ticket.id);
          ticket.expiresAt = answer.heartbeatExpiresAt === null ? null : Date.parse(answer.heartbeatExpiresAt);
        } catch (error) {
          if (error instanceof BoardyardError && TICKET_GONE.has(error.code)) this.#tickets.delete(ticket.id);
          // Anything else (the server unreachable for a moment) is tried again in the next round.
        }
      }
    } finally {
      this.#beating = false;
    }
    this.#schedule(this.#pause());
  }

  /**
   * A third of the shortest time a heartbeated ticket has left, between MIN_HEARTBEAT_MS and the context's cap.
   * Tickets the agent left are not heartbeated, so they do not shorten it.
   */
  #pause(): number {
    const now = this.#now();
    let pause = this.ctx.heartbeatCapMs;
    for (const ticket of this.#tickets.values()) {
      if (ticket.expiresAt === null || !this.activeWithin(ticket.idleTimeout)) continue;
      pause = Math.min(pause, (ticket.expiresAt - now) / 3);
    }
    return Math.max(Math.min(MIN_HEARTBEAT_MS, this.ctx.heartbeatCapMs), pause);
  }
}
