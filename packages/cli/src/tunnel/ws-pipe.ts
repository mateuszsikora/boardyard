// One tunnel connection of `by` (plan U18, KTD8): the RFC2217 stream of one local client, piped to the lease's
// `WS /leases/:id/tunnel` as binary messages. The WebSocket is reopened with growing pauses whenever it drops, while
// the local side stays connected; meanwhile the pipe answers the client's requests itself (LocalResponder), drops
// its data, and replays the latest baud rate and line levels when the WebSocket is back. Commands are forwarded
// whole only (TelnetSplitter), so a drop never cuts one in half. A `lease.ended` message ends the pipe.
// Documented in docs/features/cli-technical.md.

import { BoardyardError, LeaseEndSchema } from "@boardyard/shared";
import type { RawData, WebSocket } from "ws";
import { limitOpening } from "../client.ts";
import { comCommandOf, LocalResponder, TelnetSplitter, type TelnetUnit } from "./rfc2217.ts";

/** The pauses before reopening a dropped tunnel WebSocket: they grow to the last value and stay there. */
export const TUNNEL_RECONNECT_DELAYS_MS = [250, 1000, 2000, 5000] as const;

/**
 * How long a new local connection's requests wait for the first WebSocket before the pipe answers them itself:
 * under pySerial's 3 s, so a client that connects while the server is down still opens.
 */
export const FIRST_CONNECT_MS = 1500;

/** Bytes of data held for the first WebSocket; data beyond it is dropped as in a gap. */
const MAX_HELD_BYTES = 64 * 1024;

export type PipeOptions = {
  /** Opens the tunnel WebSocket (Client.webSocket("openTunnel", …)). */
  open: () => WebSocket;
  /** The lease, for the `lease_ended` error. */
  leaseId: string;
  /** Names the tunnel in notes, e.g. the board ID. */
  label: string;
  /** Bytes for the local client: the server's RFC2217 stream, or the pipe's own answers during a gap. */
  deliver: (bytes: Uint8Array) => void;
  /** A line for stderr: a drop, a reconnect, a board event. */
  onNotice: (text: string) => void;
  /** The pipe has ended for good: the lease ended (`lease_ended`), or the server refused the tunnel for good. */
  onEnd: (error: BoardyardError) => void;
  /** Called on every open WebSocket before anything else is sent, with a way to send on it. */
  onOpen?: (send: (bytes: Uint8Array) => void) => void;
  /**
   * After the server refused the token of the last `open()` (Client.refreshToken with the generation noted then):
   * true when the client has another token, and the pipe then reconnects with it instead of ending. Only `by mcp`
   * finds one (docs/decisions/cli.md).
   */
  refreshToken?: () => Promise<boolean>;
  /** Answer the local client while disconnected (true for a TCP client; `by monitor` has no client to answer). */
  answerLocally?: boolean;
  delays?: readonly number[];
  firstConnectMs?: number;
  /** How long each WebSocket may take to open before the next try; CONNECT_TIMEOUT_MS (src/http.ts) by default. */
  connectTimeoutMs?: number;
};

type State = "connecting" | "open" | "gap" | "closed";

/** The `lease_ended` error of a lease the server says has ended, with its end (or only its reason) when known. */
export function leaseEnded(leaseId: string, end?: unknown, reason?: string): BoardyardError {
  const parsed = LeaseEndSchema.safeParse(end);
  // A reason this version does not know is still worth showing.
  const sent = (end as { reason?: unknown } | undefined)?.reason;
  const why = parsed.success ? parsed.data.reason : typeof sent === "string" ? sent : reason;
  return new BoardyardError("lease_ended", {
    message: `Lease ${leaseId} has ended.`,
    ...(why === undefined ? {} : { reason: why }),
    ...(parsed.success ? { details: { end: parsed.data } } : {}),
  });
}

/** A line about a board event the tunnel passes on as a text message. */
export function describeTunnelEvent(message: unknown): string | null {
  if (typeof message !== "object" || message === null) return null;
  const { type, data } = message as { type?: unknown; data?: Record<string, unknown> };
  if (data === undefined) return null;
  switch (type) {
    case "board.interface_changed":
      return data.interface === null || data.interface === undefined
        ? `Board ${String(data.boardId)} has no interface present for the tunnel now.`
        : `Board ${String(data.boardId)} now uses its ${String(data.interface)} interface for the tunnel.`;
    case "lease.power":
      return `Board ${String(data.boardId)}: power ${String(data.action)}${data.emulated === true ? " (emulated)" : ""}, now ${String(data.state)}.`;
    case "lease.power_restored":
      return `Board ${String(data.boardId)}: power restored.`;
    default:
      return null;
  }
}

export class WsPipe {
  readonly #options: PipeOptions;
  readonly #delays: readonly number[];
  #state: State = "connecting";
  #socket: WebSocket | undefined;
  #timer: NodeJS.Timeout | undefined;
  #firstTimer: NodeJS.Timeout | undefined;
  #failures = 0;
  #lastProblem = "not connected yet";
  /** Units of the local client held for the first WebSocket. */
  #held: TelnetUnit[] = [];
  #heldBytes = 0;
  /** True once held data passed MAX_HELD_BYTES: all later data is dropped until the WebSocket opens, not just some. */
  #overflowed = false;
  /** Data bytes of the local client dropped since the WebSocket was last open. */
  #dropped = 0;
  readonly #fromLocal = new TelnetSplitter();
  #fromServer = new TelnetSplitter();
  readonly #responder = new LocalResponder();
  /** Answer commands of replayed requests, which the local client must not see. */
  #swallow: number[] = [];

  constructor(options: PipeOptions) {
    this.#options = options;
    this.#delays = options.delays ?? TUNNEL_RECONNECT_DELAYS_MS;
    this.#firstTimer = setTimeout(() => {
      if (this.#state !== "connecting") return;
      this.#options.onNotice(
        `The tunnel to ${options.label} is not open yet (${this.#lastProblem})${this.#meanwhile("until it is")}.`,
      );
      this.#enterGap();
    }, options.firstConnectMs ?? FIRST_CONNECT_MS);
    this.#connect();
  }

  get state(): State {
    return this.#state;
  }

  /** Bytes from the local client. */
  send(bytes: Uint8Array): void {
    if (this.#state === "closed") return;
    for (const unit of this.#fromLocal.push(bytes)) this.#fromClient(unit);
  }

  /** Closes the WebSocket and stops reconnecting. */
  close(): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    clearTimeout(this.#timer);
    clearTimeout(this.#firstTimer);
    this.#drop(this.#socket);
    this.#socket = undefined;
  }

  #fromClient(unit: TelnetUnit): void {
    switch (this.#state) {
      case "open":
        this.#responder.observe(unit);
        this.#socket?.send(unit.raw);
        return;
      case "connecting":
        if (unit.kind === "data" && (this.#overflowed || this.#heldBytes + unit.raw.length > MAX_HELD_BYTES)) {
          this.#overflowed = true;
          this.#dropped += unit.data.length;
          return;
        }
        this.#held.push(unit);
        this.#heldBytes += unit.raw.length;
        return;
      case "gap":
        this.#answer(unit);
        return;
      case "closed":
        return;
    }
  }

  #answer(unit: TelnetUnit): void {
    if (unit.kind === "data") {
      this.#dropped += unit.data.length;
      return;
    }
    if (this.#options.answerLocally === false) return;
    for (const reply of this.#responder.answer(unit)) this.#options.deliver(reply);
  }

  #enterGap(): void {
    this.#state = "gap";
    const held = this.#held;
    this.#held = [];
    this.#heldBytes = 0;
    this.#overflowed = false;
    for (const unit of held) this.#answer(unit);
  }

  #connect(): void {
    if (this.#state === "closed") return;
    let socket: WebSocket;
    try {
      socket = this.#options.open();
    } catch (error) {
      this.#lost((error as Error).message);
      return;
    }
    this.#socket = socket;
    limitOpening(socket, this.#options.connectTimeoutMs);
    let settled = false;
    const current = () => this.#socket === socket && this.#state !== "closed";
    socket.binaryType = "nodebuffer";
    socket.on("error", () => {});
    socket.on("unexpected-response", (request, response) => {
      settled = true;
      const code = header(response.headers["x-boardyard-error"]);
      const reason = header(response.headers["x-boardyard-reason"]);
      response.resume();
      request.destroy();
      if (!current()) return;
      this.#socket = undefined;
      const status = response.statusCode ?? 0;
      if (code === "lease_ended") return this.#end(leaseEnded(this.#options.leaseId, undefined, reason));
      const error =
        code === undefined
          ? new BoardyardError("internal_error", {
              message: `The server refused the tunnel with HTTP ${status} and no boardyard error.`,
              retryable: status >= 500,
              status,
            })
          : new BoardyardError(code, { status, ...(reason === undefined ? {} : { reason }) });
      if (error.retryable || status >= 500) this.#lost(`refused: ${code ?? `HTTP ${status}`}`);
      else if (code === "unauthorized" && this.#options.refreshToken !== undefined) this.#reauthorize(error);
      else this.#end(error);
    });
    socket.on("open", () => {
      settled = true;
      if (!current()) return;
      this.#opened(socket);
    });
    socket.on("message", (data, isBinary) => {
      if (!current()) return;
      if (isBinary) this.#fromServerBytes(bytesOf(data));
      else this.#text(bytesOf(data).toString());
    });
    socket.on("close", (code, reasonBytes) => {
      if (!current()) return;
      const reason = reasonBytes.toString();
      this.#socket = undefined;
      if (code === 1008 && reason === "lease_ended") return this.#end(leaseEnded(this.#options.leaseId));
      this.#lost(settled ? `closed (${code}${reason === "" ? "" : `: ${reason}`})` : "could not connect");
    });
  }

  #opened(socket: WebSocket): void {
    clearTimeout(this.#firstTimer);
    const wasGap = this.#state === "gap";
    this.#state = "open";
    this.#failures = 0;
    this.#fromServer = new TelnetSplitter();
    const send = (bytes: Uint8Array) => socket.send(bytes);
    const replay = this.#responder.takeReplay();
    for (const request of replay.requests) send(request);
    this.#swallow = [...replay.answers];
    this.#options.onOpen?.(send);
    const held = this.#held;
    this.#held = [];
    this.#heldBytes = 0;
    this.#overflowed = false;
    for (const unit of held) this.#fromClient(unit);
    if (!wasGap && this.#dropped > 0) {
      this.#options.onNotice(
        `The tunnel to ${this.#options.label} is open; ${this.#dropped} bytes the client sent before it opened were dropped, past the first ${MAX_HELD_BYTES} held for it.`,
      );
    } else if (wasGap) {
      const parts = [`The tunnel to ${this.#options.label} is open again`];
      if (replay.requests.length > 0) parts.push("the latest baud rate and line levels were sent on");
      if (this.#dropped > 0) parts.push(`${this.#dropped} bytes the client sent meanwhile were dropped`);
      this.#options.onNotice(`${parts.join("; ")}.`);
    }
    this.#dropped = 0;
  }

  #fromServerBytes(bytes: Buffer): void {
    if (this.#swallow.length === 0 && !this.#fromServer.partial && !bytes.includes(255)) {
      this.#options.deliver(bytes);
      return;
    }
    const kept: Uint8Array[] = [];
    for (const unit of this.#fromServer.push(bytes)) {
      const com = comCommandOf(unit);
      const index = com === null ? -1 : this.#swallow.indexOf(com.command);
      if (index >= 0) this.#swallow.splice(index, 1);
      else kept.push(unit.raw);
    }
    if (kept.length > 0) this.#options.deliver(Buffer.concat(kept));
  }

  #text(text: string): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    const { type, end } = message as { type?: unknown; end?: unknown };
    if (type === "lease.ended") {
      this.#end(leaseEnded(this.#options.leaseId, end));
      return;
    }
    const note = describeTunnelEvent(message);
    if (note !== null) this.#options.onNotice(note);
  }

  #lost(problem: string): void {
    if (this.#state === "closed") return;
    this.#lastProblem = problem;
    if (this.#state === "open") {
      this.#options.onNotice(
        `The tunnel to ${this.#options.label} ${problem}; reconnecting${this.#meanwhile("meanwhile")}.`,
      );
      this.#state = "gap";
    }
    const delay = this.#delays[Math.min(this.#failures, this.#delays.length - 1)] ?? 1000;
    this.#failures++;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#connect(), delay);
  }

  /** After the server refused the token: reconnects when another token is found, else ends with `error`. */
  #reauthorize(error: BoardyardError): void {
    const refresh = this.#options.refreshToken ?? (() => Promise.resolve(false));
    void refresh().then((found) => {
      if (this.#state === "closed") return;
      if (found) this.#lost("refused: the token was replaced");
      else this.#end(error);
    });
  }

  /** The end of a gap notice: what happens to the local client's bytes until the tunnel is open. */
  #meanwhile(when: string): string {
    return this.#options.answerLocally === false
      ? ""
      : `; ${when}, by answers the client's settings itself and drops its data`;
  }

  #end(error: BoardyardError): void {
    if (this.#state === "closed") return;
    this.close();
    this.#options.onEnd(error);
  }

  #drop(socket: WebSocket | undefined): void {
    if (socket === undefined) return;
    socket.removeAllListeners("open");
    socket.removeAllListeners("message");
    socket.removeAllListeners("close");
    socket.removeAllListeners("unexpected-response");
    if (socket.readyState === socket.OPEN) socket.close(1000);
    else socket.terminate();
  }
}

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function bytesOf(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
