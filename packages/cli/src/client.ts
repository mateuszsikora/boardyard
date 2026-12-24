// The HTTP and WebSocket client of `by` (plan U17, KTD17, KTD18): routes come from the operation registry of
// @boardyard/shared, answers are parsed with its schemas, error bodies become BoardyardErrors with their exit codes,
// and a request is sent again on its own only when the registry's `resend` allows it. `WS /events` uses the `ws`
// package, which sends the bearer header on Node and Bun alike. Documented in docs/features/cli-technical.md.

import { AsyncLocalStorage } from "node:async_hooks";
import {
  API_BASE_PATH,
  BoardyardError,
  ErrorBodySchema,
  type FarmEvent,
  getOperation,
  IDEMPOTENCY_KEY_HEADER,
  isServerCompatible,
  OPERATIONS,
  type RouteId,
  SESSION_HEADER,
  safeParseEvent,
  type VersionResponse,
  VersionResponseSchema,
} from "@boardyard/shared";
import { WebSocket } from "ws";
import type { z } from "zod";
import { CONFIG_SHOWN, type TokenSource } from "./config.ts";
import { CONNECT_TIMEOUT_MS, formatMs, httpFetch } from "./http.ts";

/** What to do without a token: step 4 of docs/guides/getting-started.md. */
export const NO_TOKEN_HINT =
  "Run: by login (an agent asks its user to). In CI, set BOARDYARD_TOKEN to a token from the farm's web UI (Tokens).";

/** The hint of `unauthorized` when the token came from the configuration file. */
export const FILE_TOKEN_HINT =
  "The token in ~/.config/boardyard/config.toml was not accepted (revoked, expired or replaced). Run: by login";

/** How often a request that may be resent is tried in all, and the pause before each repeat. */
export const RESEND_DELAYS_MS = [250, 1000] as const;

/**
 * How long a request waits for its whole answer, from the moment it is sent: the 300 s that Node's and Bun's `fetch`
 * wait for an answer's headers. A call adds the time the server spends on purpose before answering
 * (`extraAnswerMs`): a flash or reset adds its capture's duration.
 */
export const ANSWER_TIMEOUT_MS = 300_000;

/** The close code of a WebSocket whose token or session ended (the server's AUTH_ENDED_CLOSE). */
export const AUTH_ENDED_CODE = 4401;

/** The pauses between reconnects of the event stream: they grow to the last value and stay there. */
export const EVENT_RECONNECT_DELAYS_MS = [250, 1000, 2000, 5000] as const;

/**
 * Set around work that wants to know whether the server answered any of its requests: `answered` becomes true when
 * an HTTP answer arrives, whatever its status. `by mcp` uses it to tell a call the server saw (and so claimed the
 * lease it named, plan KTD11) from one refused before anything was sent.
 */
export const answerSeen = new AsyncLocalStorage<{ answered: boolean }>();

export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

export type ClientOptions = {
  /** The server's base URL, ending in `/`. */
  server: URL;
  token: string | null;
  /** This client's version, sent as the user agent and checked against the server's range. */
  version: string;
  /**
   * The agent session sent in the Boardyard-Session header of every request that carries the token
   * (src/agent-session.ts); none when null or left out.
   */
  agentSession?: string | null;
  /** Aborts every request that does not pass a signal of its own (Ctrl+C). */
  signal: AbortSignal;
  /** The transport; `httpFetch` (src/http.ts), which limits only the making of a connection, by default. */
  fetch?: FetchLike;
  /** How long `httpFetch` and the event stream wait for a connection; CONNECT_TIMEOUT_MS by default (tests). */
  connectTimeoutMs?: number;
  /** Gets a line for stderr each time a request that failed is about to be sent again, unless the call is `quiet`. */
  onNote?: (text: string) => void;
  /** How long a request waits for its answer when the call does not say; ANSWER_TIMEOUT_MS by default (tests). */
  answerTimeoutMs?: number;
  /**
   * The address of the farm the configuration file's token belongs to, when `main` did not give the client that
   * token because the server is another one: a request that needs a token then says so instead of NO_TOKEN_HINT.
   */
  withheldFor?: string;
  /** Where the token came from: `config` gives a refused token the hint to run `by login`. */
  tokenSource?: TokenSource | null;
  /**
   * Reads the token again, for `by mcp` with a token from the configuration file (docs/decisions/cli.md): when the
   * server refuses the token and this gives another one, the client takes it and sends the refused request once
   * more, and a WebSocket closed for the token's end reconnects with it.
   */
  reloadToken?: () => Promise<string | null>;
};

export type CallOptions = {
  /** Values for the `:name` parameters of the route's path. */
  params?: Record<string, string>;
  query?: Record<string, string | undefined>;
  /** A JSON body. */
  json?: unknown;
  /** A multipart body. */
  form?: FormData;
  headers?: Record<string, string>;
  /** Replaces the client's signal, e.g. for a release that must run after Ctrl+C. */
  signal?: AbortSignal;
  /** Time the server spends on purpose before it answers, such as a capture, added to the answer's deadline. */
  extraAnswerMs?: number;
  /** Counts the times the request was sent, resends included, so a caller can tell an answer to a resend. */
  tries?: { count: number };
  /** Sends the request again without a line to `onNote`: for work in the background, which reports its failures itself. */
  quiet?: boolean;
};

/** True when `error` is the abort of `signal`, which callers rethrow as it is. */
function abortedBy(signal: AbortSignal, error: unknown): boolean {
  return signal.aborted && (error === signal.reason || (error as { name?: string })?.name === "AbortError");
}

/** Waits `ms`; rejects with the signal's reason when it aborts first. */
export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Ends the attempt to open `socket` after `ms`, so that its `close` handler reconnects: a WebSocket to an address that
 * drops packets otherwise waits as long as the operating system does. Not the `handshakeTimeout` of `ws`, which Bun's
 * own `ws` ignores. It covers the upgrade's answer too, since Bun does not say when the connection is made.
 */
export function limitOpening(socket: WebSocket, ms: number = CONNECT_TIMEOUT_MS): void {
  const timer = setTimeout(() => {
    if (socket.readyState === socket.CONNECTING) socket.terminate();
  }, ms);
  // A caller that gives up first removes its listeners, these too; the timer must not keep the process alive then.
  timer.unref();
  socket.on("open", () => clearTimeout(timer));
  socket.on("close", () => clearTimeout(timer));
}

export class Client {
  readonly server: URL;
  /** The agent session this client names in every request with its token; null when it names none. */
  readonly agentSession: string | null;
  #token: string | null;
  readonly #version: string;
  readonly #signal: AbortSignal;
  readonly #fetch: FetchLike;
  readonly #answerTimeoutMs: number;
  readonly #connectTimeoutMs: number;
  readonly #onNote: (text: string) => void;
  #tokenSource: ClientOptions["tokenSource"];
  #withheldFor: string | undefined;
  readonly #reloadToken: (() => Promise<string | null>) | undefined;
  #generation = 0;
  /** The read of `reloadToken` in flight, which refusals at the same time wait for together. */
  #reading: Promise<void> | undefined;

  constructor(options: ClientOptions) {
    this.server = options.server;
    this.agentSession = options.agentSession ?? null;
    this.#token = options.token;
    this.#version = options.version;
    this.#signal = options.signal;
    const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#fetch = options.fetch ?? ((input, init) => httpFetch(input, init, connectTimeoutMs));
    this.#onNote = options.onNote ?? (() => {});
    this.#answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
    this.#tokenSource = options.tokenSource ?? null;
    this.#withheldFor = options.withheldFor;
    this.#reloadToken = options.reloadToken;
  }

  /**
   * Counts the tokens this client has used: it goes up each time `refreshToken` takes another one. A request or a
   * WebSocket notes it when it is sent, so a refusal can tell whether the token changed since.
   */
  get tokenGeneration(): number {
    return this.#generation;
  }

  /**
   * After a refusal of what was sent at generation `sentAt` (the current one unless given): true when the client
   * now has another token, because an earlier refusal already took it or because reading the token again
   * (`reloadToken`) found one, which the client then uses. False without a way to read it, when the token is the
   * same, or when reading it failed. Refusals at the same time share one read.
   */
  async refreshToken(sentAt: number = this.#generation): Promise<boolean> {
    if (this.#reloadToken === undefined) return false;
    if (this.#generation !== sentAt) return true;
    const reload = this.#reloadToken;
    this.#reading ??= (async () => {
      try {
        const token = await reload();
        if (token !== null && token !== this.#token) {
          // Read from the configuration file: a refusal of it gets the hint to run `by login`.
          this.#token = token;
          this.#tokenSource = "config";
          this.#withheldFor = undefined;
          this.#generation++;
        }
      } catch {
        // Unreadable: the token stays, and the refusal stands.
      } finally {
        this.#reading = undefined;
      }
    })();
    await this.#reading;
    return this.#generation !== sentAt;
  }

  /** The URL of a registry path such as `/api/v1/leases/:id`, under the server's base URL. */
  url(path: string, params: Record<string, string> = {}): URL {
    const filled = path.replace(/:([A-Za-z]+)/g, (_, name: string) => {
      const value = params[name];
      if (value === undefined) throw new Error(`missing path parameter ${name} of ${path}`);
      return encodeURIComponent(value);
    });
    return new URL(filled.slice(1), this.server);
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "user-agent": `by/${this.#version}`,
      ...(this.#token === null ? {} : { authorization: `Bearer ${this.#token}` }),
      // Only beside the token: a server the file's token is withheld from gets no session ID either.
      ...(this.#token === null || this.agentSession === null ? {} : { [SESSION_HEADER]: this.agentSession }),
      ...extra,
    };
  }

  /**
   * `GET /api/version`, with `challenge` for the farm to sign when given (src/farm.ts), then the check every command
   * makes before anything else: throws `client_outdated` (exit 7)
   * when the server does not serve this client's API version or this client's version is outside its range.
   */
  async checkVersion(challenge?: string): Promise<VersionResponse> {
    const version = await this.call("getVersion", VersionResponseSchema, { query: { challenge } });
    if (!isServerCompatible(version, this.#version)) {
      const { min, below } = version.clients;
      throw new BoardyardError("client_outdated", {
        message: `This by is ${this.#version}; the server ${version.server} supports clients from ${min} up to, not including, ${below}, and the APIs ${version.apis.join(", ")} (by uses ${API_BASE_PATH}).`,
        hint: `Install the by of the server's version: npm install -g boardyard@${version.server} (on npm from 0.2.0), or the by binary of the boardyard ${version.server} release.`,
        details: { client: this.#version, server: version.server, clients: version.clients, apis: version.apis },
      });
    }
    return version;
  }

  /**
   * Sends the request of route `id` and parses a 2xx answer with `schema`. A non-2xx answer throws its
   * BoardyardError, an unreachable server `server_unreachable`, an answer that does not arrive within the client's
   * `answerTimeoutMs` (ANSWER_TIMEOUT_MS) plus `extraAnswerMs` `server_timeout`, and an abort the signal's reason. A
   * route whose `resend` is `safe`, or `with-idempotency-key` with that header set, is sent again after a network
   * failure or a retryable 5xx answer, RESEND_DELAYS_MS apart, each time after a line to `onNote` unless `quiet`. An
   * `unauthorized` answer is sent once more when `refreshToken` finds another token, whatever the route's `resend`: the
   * server refuses a token before the route does anything.
   */
  async call<S extends z.ZodType>(id: RouteId, schema: S, options: CallOptions = {}): Promise<z.output<S>> {
    const { body } = await this.request(id, schema, options);
    return body;
  }

  /** Like `call`, with the HTTP status of the answer, for routes whose status means something (201 or 202). */
  async request<S extends z.ZodType>(
    id: RouteId,
    schema: S,
    options: CallOptions = {},
  ): Promise<{ status: number; body: z.output<S> }> {
    const operation = getOperation(id);
    if (operation.scope !== "public") {
      // Without a token yet, `by mcp` looks in the file once more: a `by login` may have saved one since.
      if (this.#token === null) await this.refreshToken();
      this.#needToken();
    }
    const signal = options.signal ?? this.#signal;
    const answerTimeoutMs = this.#answerTimeoutMs + (options.extraAnswerMs ?? 0);
    const url = this.url(operation.path, options.params);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
    const resend =
      operation.resend === "safe" ||
      (operation.resend === "with-idempotency-key" && options.headers?.[IDEMPOTENCY_KEY_HEADER] !== undefined);
    const delays = resend ? RESEND_DELAYS_MS : [];
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const sentAt = this.#generation;
      if (options.tries !== undefined) options.tries.count++;
      // The client's own deadline for the answer: the transport limits only the connection (src/http.ts).
      const deadline = AbortSignal.timeout(answerTimeoutMs);
      const init: RequestInit = {
        method: operation.method,
        headers: this.#headers({
          ...(options.json === undefined ? {} : { "content-type": "application/json" }),
          ...options.headers,
        }),
        signal: AbortSignal.any([signal, deadline]),
      };
      if (options.json !== undefined) init.body = JSON.stringify(options.json);
      else if (options.form !== undefined) init.body = options.form;
      let error: BoardyardError;
      try {
        const response = await this.#fetch(url, init);
        const seen = answerSeen.getStore();
        if (seen !== undefined) seen.answered = true;
        const text = await response.text();
        if (response.ok) return { status: response.status, body: parseAnswer(schema, text, url) };
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location !== null) {
          throw this.#redirected(response.status, location, url);
        }
        error = errorOf(id, response.status, text, url);
        if (error.code === "unauthorized" && operation.scope !== "public") {
          if (!refreshed) {
            refreshed = true;
            if (await this.refreshToken(sentAt)) {
              attempt--;
              continue;
            }
          }
          throw this.#tokenRefused(error);
        }
        if (!(error.retryable && response.status >= 500)) throw error;
      } catch (caught) {
        if (abortedBy(signal, caught)) throw this.#aborted(signal, url);
        if (caught instanceof BoardyardError) throw caught;
        // The request went out and no answer came in time: not a server that cannot be reached, and not sent again.
        if (deadline.aborted) {
          throw new BoardyardError("server_timeout", {
            message: `The server at ${this.server.origin} did not answer ${url.pathname} within ${formatMs(answerTimeoutMs)}.`,
            cause: caught,
          });
        }
        const cause = caught as Error & { cause?: { code?: string; message?: string } };
        error = new BoardyardError("server_unreachable", {
          message: `The server at ${this.server.origin} could not be reached: ${cause.cause?.message ?? cause.message}.`,
          cause: caught,
        });
      }
      const delay = delays[attempt];
      if (delay === undefined) throw error;
      if (!options.quiet) {
        const next = `${attempt + 2} of ${delays.length + 1}`;
        this.#onNote(`${error.message.replace(/\.$/, "")}; trying again (${next}).`);
      }
      await sleep(delay, signal).catch(() => {
        throw this.#aborted(signal, url);
      });
    }
  }

  /** A refused token's error, with the hint to run `by login` when the token came from the configuration file. */
  #tokenRefused(error: BoardyardError): BoardyardError {
    if (this.#tokenSource !== "config") return error;
    return new BoardyardError(error.code, {
      message: error.message,
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.details === undefined ? {} : { details: error.details }),
      retryable: error.retryable,
      hint: FILE_TOKEN_HINT,
      ...(error.status === null ? {} : { status: error.status }),
    });
  }

  /**
   * A 3xx answer, which the transport does not follow (src/http.ts): `server_unreachable`, not sent again, naming the
   * address to use instead, since a farm behind a proxy that redirects (http to https) is reached at that address.
   */
  #redirected(status: number, location: string, url: URL): BoardyardError {
    const target = redirectedServer(this.server, url, location);
    return new BoardyardError("server_unreachable", {
      message: `The server at ${this.server.origin} answered ${url.pathname} with a redirect (HTTP ${status}) to ${location}.`,
      hint: `by does not follow redirects. Set the server address (--server, BOARDYARD_SERVER, or server in ${CONFIG_SHOWN}) to ${target} if that is your farm (an agent asks its user to).`,
      retryable: false,
      status,
    });
  }

  /**
   * What an aborted request throws: the reason of a signal that stopped the command (Ctrl+C, an `Interrupted`), as it
   * is; a timeout of the request's own signal (a release after Ctrl+C) as `server_timeout`, like a request that
   * outlived the client's own deadline.
   */
  #aborted(signal: AbortSignal, url: URL): unknown {
    const reason: unknown = signal.reason;
    if (signal === this.#signal || (reason as { name?: string })?.name !== "TimeoutError") return reason;
    return new BoardyardError("server_timeout", {
      message: `The server at ${this.server.origin} did not answer ${url.pathname} in time.`,
      hint: "The server may have done it anyway. Run by release LEASE (the MCP tool release) again to end the lease now; a lease left behind also ends on its own after its idle timeout, and a ticket once nothing heartbeats it.",
      cause: reason,
    });
  }

  /** The `ws:` or `wss:` URL of a WebSocket route such as `openTunnel`, with its query. */
  webSocketUrl(id: RouteId, options: Pick<CallOptions, "params" | "query"> = {}): URL {
    const url = this.url(getOperation(id).path, options.params);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
    return url;
  }

  /**
   * Throws `unauthorized` before a request or WebSocket that needs a token is sent when no token was found
   * (`--token`, `BOARDYARD_TOKEN`, the configuration file): the server would refuse it anyway, and this says how to
   * get a token.
   */
  #needToken(): void {
    if (this.#token !== null) return;
    if (this.#withheldFor !== undefined) {
      throw new BoardyardError("unauthorized", {
        message: `${CONFIG_SHOWN} holds a token for ${this.#withheldFor}, not for ${this.server.href}, and by sends it only to its own farm.`,
        hint: "Leave out --server and BOARDYARD_SERVER to use the farm in the file. Never pass that file's token with --token or BOARDYARD_TOKEN: if this server is another farm, ask the user.",
      });
    }
    throw new BoardyardError("unauthorized", {
      message: `by has no token for the farm at ${this.server.origin}, and the farm answers only with one.`,
      hint: NO_TOKEN_HINT,
    });
  }

  /**
   * Takes the configuration file's token, which `main` withheld (`withheldFor`) until the server proved it is the
   * file's farm (src/farm.ts).
   */
  useFileToken(token: string): void {
    this.#token = token;
    this.#tokenSource = "config";
    this.#withheldFor = undefined;
  }

  /** Opens the WebSocket route `id` with this client's user agent and bearer token. */
  webSocket(id: RouteId, options: Pick<CallOptions, "params" | "query"> = {}): WebSocket {
    this.#needToken();
    return new WebSocket(this.webSocketUrl(id, options), { headers: this.#headers() });
  }

  /**
   * Subscribes to `WS /events`, reconnecting after EVENT_RECONNECT_DELAYS_MS while it stays open. `onEvent` gets
   * every event this version knows; `onDrop` is called once per lost connection with why, and `onOpen` on every
   * connection. `ready` settles when the first attempt has opened or failed, never rejecting: the caller polls
   * anyway, so events only make it faster. Without a token it throws `unauthorized` at once, before the first
   * attempt, so no reconnect can throw it later.
   */
  subscribe(handlers: {
    onEvent: (event: FarmEvent) => void;
    onOpen?: () => void;
    onDrop?: (reason: string) => void;
  }): { ready: Promise<void>; close: () => void } {
    this.#needToken();
    let closed = false;
    let socket: WebSocket | undefined;
    let timer: NodeJS.Timeout | undefined;
    let failures = 0;
    let settle: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const connect = () => {
      if (closed) return;
      const sentAt = this.#generation;
      const current = this.webSocket("subscribeEvents");
      socket = current;
      limitOpening(current, this.#connectTimeoutMs);
      let opened = false;
      current.on("open", () => {
        opened = true;
        failures = 0;
        settle();
        handlers.onOpen?.();
      });
      current.on("message", (data) => {
        let raw: unknown;
        try {
          raw = JSON.parse(data.toString());
        } catch {
          return;
        }
        const parsed = safeParseEvent(raw);
        if (parsed.kind === "event") handlers.onEvent(parsed.event);
      });
      current.on("error", () => {});
      current.on("close", (code, reason) => {
        settle();
        if (closed) return;
        handlers.onDrop?.(opened ? `closed (${code}${reason.length > 0 ? `: ${reason}` : ""})` : "could not connect");
        const delay = EVENT_RECONNECT_DELAYS_MS[Math.min(failures, EVENT_RECONNECT_DELAYS_MS.length - 1)];
        failures++;
        // Closed because the token ended (a new sign-in replaced it), or refused: the next try takes the token
        // `refreshToken` finds, if another.
        const refresh = code === AUTH_ENDED_CODE || !opened;
        timer = setTimeout(() => {
          if (!refresh) return connect();
          void this.refreshToken(sentAt).then(connect);
        }, delay);
      });
    };
    connect();
    return {
      ready,
      close: () => {
        closed = true;
        clearTimeout(timer);
        socket?.removeAllListeners("close");
        socket?.on("error", () => {});
        socket?.terminate();
        settle();
      },
    };
  }
}

/**
 * The server address a redirect of `url` to `location` points to: `location` without the part of `url` below the
 * server's address, so a server behind a path prefix keeps it (`https://host/boardyard`); the origin alone when the
 * redirect's path does not end in that part, and `location` as it is when it is no URL.
 */
export function redirectedServer(server: URL, url: URL, location: string): string {
  let resolved: URL;
  try {
    resolved = new URL(location, url);
  } catch {
    return location;
  }
  const below = url.pathname.startsWith(server.pathname) ? url.pathname.slice(server.pathname.length) : null;
  if (below === null || !resolved.pathname.endsWith(below)) return resolved.origin;
  const prefix = resolved.pathname.slice(0, resolved.pathname.length - below.length);
  // A match inside a segment (`/xapi/version` for `api/version`) is no prefix.
  if (!prefix.endsWith("/")) return resolved.origin;
  return prefix === "/" ? resolved.origin : `${resolved.origin}${prefix}`;
}

function parseAnswer<S extends z.ZodType>(schema: S, text: string, url: URL): z.output<S> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw unexpected(url, "is not JSON");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw unexpected(url, `does not match the expected schema: ${parsed.error.message}`);
  return parsed.data;
}

function unexpected(url: URL, problem: string): BoardyardError {
  return new BoardyardError("internal_error", {
    message: `The answer of ${url.pathname} ${problem}.`,
    hint: "Check that the address names a boardyard server; by and the server may be of different versions.",
  });
}

/** The statuses a reverse proxy answers while the server behind it does not: bad gateway, unavailable, gateway timeout. */
const PROXY_DOWN_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

const STILL_DOWN =
  "If it keeps answering like this, check that the boardyard server (and any proxy in front of it) is running.";

/** The hint of a proxy's 502, 503 or 504 to a request that may be sent again as it is. */
export const PROXY_DOWN_HINT = `The farm may be restarting or being updated: try again in a minute. ${STILL_DOWN}`;

/** The hint for `createLease`: the lease may exist although its answer was lost, and `by` makes a new key each time. */
const PROXY_DOWN_LEASE_HINT = `The farm may be restarting or being updated: try again in a minute, but the lease may have been made anyway: by leases (the MCP tool list_my_leases) lists it. ${STILL_DOWN}`;

/** The hint for an action on a leased board, which `by` sends once: the server may have carried it out. */
const PROXY_DOWN_BOARD_HINT = `The server may have got the request and carried it out anyway: see what it did (by log LEASE, the MCP tool read_serial) before sending it again. ${STILL_DOWN}`;

/**
 * Added for a 504 to a flash, reset or power action, which answers only after its capture: a proxy that waits less
 * answers so.
 */
const PROXY_TIMEOUT_HINT =
  "A proxy whose read timeout is shorter than a flash or a capture answers 504 every time; its owner can raise the timeout.";

/**
 * The routes that act on a leased board and that `by` never sends again (flash, reset, power), read from the registry
 * so a new one gets the cautious hint too, and those of them that capture.
 */
export const BOARD_ACTIONS: ReadonlySet<RouteId> = new Set(
  OPERATIONS.filter((op) => op.resend === "never" && op.path.startsWith(`${API_BASE_PATH}/leases/:id/`)).map(
    (op) => op.id,
  ),
);
const CAPTURING: ReadonlySet<RouteId> = new Set<RouteId>(["flashBoard", "resetBoard", "powerBoard"]);

/** The hint of a proxy's 502, 503 or 504 to a request of route `id`. */
function proxyDownHint(id: RouteId, status: number): string {
  if (id === "createLease") return PROXY_DOWN_LEASE_HINT;
  if (!BOARD_ACTIONS.has(id)) return PROXY_DOWN_HINT;
  return status === 504 && CAPTURING.has(id) ? `${PROXY_DOWN_BOARD_HINT} ${PROXY_TIMEOUT_HINT}` : PROXY_DOWN_BOARD_HINT;
}

/**
 * The hint of a 413 without a boardyard error: the server names its own limit, so the refusal is a proxy's. Only a
 * flash sends a body of any size, and `by` checks the image against the server's limit before it sends it.
 */
export const PROXY_TOO_LARGE_HINT =
  "The body limit of the proxy in front of the farm must allow the server's own: 16 MiB of image plus 64 KiB for the form around it. Its owner can raise it, for nginx with client_max_body_size 17m.";

/** Says what a proxy's 502, 503 or 504 means, after the words that say who answered with which status. */
function proxyDown(status: number): string {
  return status === 504
    ? "the proxy in front of the farm gave up waiting for the boardyard server, which may be restarting or still at work on the request."
    : "the boardyard server behind it is not answering right now, perhaps restarting.";
}

/**
 * The BoardyardError of a non-2xx answer to a request of route `id`: its error body, or `internal_error` naming the
 * status, whose hint for a proxy's 502, 503 or 504 depends on the route; for a 413, `payload_too_large`.
 */
function errorOf(id: RouteId, status: number, text: string, url: URL): BoardyardError {
  try {
    const body = ErrorBodySchema.safeParse(JSON.parse(text));
    if (body.success) return BoardyardError.fromBody(body.data, status);
  } catch {
    // Not JSON: a proxy's page, for example.
  }
  // A proxy's 502, 503 or 504: the boardyard server behind it is down for now, most often restarting or being updated.
  if (PROXY_DOWN_STATUSES.has(status)) {
    return new BoardyardError("internal_error", {
      message: `The address answered ${url.pathname} with HTTP ${status} and no boardyard error: ${proxyDown(status)}`,
      retryable: true,
      status,
      hint: proxyDownHint(id, status),
    });
  }
  // The server's own 413 has an error body: something in front of it refused the request for its size.
  if (status === 413) {
    return new BoardyardError("payload_too_large", {
      message: `The address answered ${url.pathname} with HTTP 413 and no boardyard error: something in front of the boardyard server, such as a reverse proxy, refused the upload for its size.`,
      status,
      hint: PROXY_TOO_LARGE_HINT,
    });
  }
  return new BoardyardError("internal_error", {
    message: `The server answered ${url.pathname} with HTTP ${status} and no boardyard error.`,
    retryable: status >= 500,
    status,
    hint: "Check that the address names a boardyard server and not a proxy in front of it.",
  });
}

/**
 * The `internal_error` of a tunnel upgrade refused without `X-Boardyard-Error`. Nothing went to the board, so a proxy's
 * 502, 503 or 504 gets the hint to try again in a minute.
 */
export function tunnelRefusedError(status: number): BoardyardError {
  if (PROXY_DOWN_STATUSES.has(status)) {
    return new BoardyardError("internal_error", {
      message: `The address refused the tunnel with HTTP ${status} and no boardyard error: ${proxyDown(status)}`,
      retryable: true,
      status,
      hint: PROXY_DOWN_HINT,
    });
  }
  return new BoardyardError("internal_error", {
    message: `The server refused the tunnel with HTTP ${status} and no boardyard error.`,
    status,
  });
}
