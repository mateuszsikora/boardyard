// Signing `by` in through the browser (docs/spec.md, "API tokens"): the flow of the OAuth 2.0 device authorization
// grant (RFC 8628) without its wire format. `by login` starts a request and polls it with a secret only it knows;
// the owner enters the request's short code in the web UI, sees who asks, and approves or denies it; the first poll
// after the approval creates the token, or, for a request sent with a valid token, replaces that token's key and
// keeps its name and leases. Requests live in memory only: a restart, a password reset or a backup import drops
// them, and `by login` starts again. Documented in docs/features/auth-technical.md.

import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  BoardyardError,
  DEVICE_AUTH_EXPIRES_IN_S,
  DEVICE_AUTH_INTERVAL_S,
  DEVICE_AUTH_VERIFICATION_PATH,
  type DeviceAuthClient,
  type DeviceAuthPoll,
  type DeviceAuthReplaces,
  type DeviceAuthRequest,
  type DeviceAuthStarted,
  TOKEN_NAME_MAX_LENGTH,
  USER_CODE_ALPHABET,
} from "@boardyard/shared";
import type { Clock } from "../clock.ts";
import { LoginLimiter, type LoginLimitOptions, limitKey, WindowLimiter } from "./rate-limit.ts";
import type { TokenService } from "./tokens.ts";

export const DEVICE_AUTH_LIMITS = {
  /** Requests waiting for the owner at once, from every address. */
  pending: 100,
  /** Requests waiting at once from one address (`limitKey`: an IPv6 address by its /64). */
  pendingPerAddress: 5,
  /** Requests one address may start per minute. */
  startsPerMinute: 10,
  /** How long a decided or expired request is still known, after its expiry, so a late poll learns what happened. */
  keptAfterExpiryMs: 10 * 60_000,
  /** How long a poll that repeats the one that got the token gets the same token. */
  reissueMs: 60_000,
  /** How much earlier than `interval` a poll may come before it is answered `slow_down`. */
  pollLeewayMs: 1000,
  /** What `slow_down` adds to a request's interval, in seconds (RFC 8628, 3.5). */
  slowDownS: 5,
} as const;

/** Wrong codes the owner may enter per minute and address before the lookup is refused for a while. */
export const LOOKUP_LIMIT: LoginLimitOptions = {
  attempts: 5,
  windowMs: 60_000,
  failureDelayMs: 1000,
  what: "wrong codes",
};

type State =
  | { kind: "pending" }
  | { kind: "approved"; name: string; expiresAt: Date | null }
  | { kind: "issuing"; done: Promise<DeviceAuthPoll> }
  | { kind: "issued"; answer: Extract<DeviceAuthPoll, { status: "approved" }> | null; until: number }
  | { kind: "denied" }
  | { kind: "expired" };

type Entry = {
  userCode: string;
  client: DeviceAuthClient;
  ip: string | null;
  address: string;
  forwardedIgnored: boolean;
  startedAt: Date;
  /** Wall-clock times, for the answers. */
  expiresAt: Date;
  /** Monotonic times, for the decisions. */
  expiresAtMs: number;
  forgetAtMs: number;
  interval: number;
  lastPollMs: number | null;
  replaces: { id: string; name: string } | null;
  state: State;
};

export type DeviceAuthOptions = {
  clock: Clock;
  tokens: TokenService;
  /** Replaces LOOKUP_LIMIT, for tests. */
  lookupLimit?: Partial<LoginLimitOptions>;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A user code as typed: upper case, without dashes and spaces. */
export function normalizeUserCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "");
}

/** `WDJBMJHT` as `WDJB-MJHT`. */
const showCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/**
 * A token name from a client's host name: `by-` and the host name's first label with every character a name may not
 * have replaced by `-`, cut to TOKEN_NAME_MAX_LENGTH; `by-client` when nothing is left.
 */
export function suggestedName(hostname: string): string {
  const label = (hostname.split(".")[0] ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  const name = `by-${label === "" ? "client" : label}`.slice(0, TOKEN_NAME_MAX_LENGTH);
  return name.replace(/[-._]+$/, "");
}

function unknownCode(): BoardyardError {
  return new BoardyardError("not_found", {
    message: "No sign-in request has this code.",
    hint: "Check the code by shows in the terminal; it expires after 10 minutes, and then by login starts again.",
  });
}

export class DeviceAuthService {
  readonly #clock: Clock;
  readonly #tokens: TokenService;
  /** By the SHA-256 of the device code: the server never keeps the code itself. */
  readonly #entries = new Map<string, Entry>();
  /** The device code hash of each user code. */
  readonly #byUserCode = new Map<string, string>();
  readonly #starts: WindowLimiter;
  readonly #lookups: LoginLimiter;

  constructor(options: DeviceAuthOptions) {
    this.#clock = options.clock;
    this.#tokens = options.tokens;
    this.#starts = new WindowLimiter(options.clock, {
      limit: DEVICE_AUTH_LIMITS.startsPerMinute,
      windowMs: 60_000,
      what: "sign-in requests",
    });
    this.#lookups = new LoginLimiter(options.clock, { ...LOOKUP_LIMIT, ...options.lookupLimit });
  }

  /** Forgets every request: after a password reset or a backup import, which change who may approve or what. */
  clear(): void {
    this.#entries.clear();
    this.#byUserCode.clear();
  }

  /**
   * Starts a request from `client` at `ip`. `replaces` is the token the request was sent with, when valid. Throws
   * `rate_limited` over DEVICE_AUTH_LIMITS.
   */
  start(input: {
    client: DeviceAuthClient;
    ip: string | null;
    forwardedIgnored: boolean;
    replaces: { id: string; name: string } | null;
  }): DeviceAuthStarted {
    const now = this.#clock.monotonic();
    this.#sweep(now);
    const address = limitKey(input.ip);
    const waiting = [...this.#entries.values()].filter((entry) => this.#open(entry));
    if (waiting.filter((entry) => entry.address === address).length >= DEVICE_AUTH_LIMITS.pendingPerAddress) {
      throw new BoardyardError("rate_limited", {
        message: `${DEVICE_AUTH_LIMITS.pendingPerAddress} sign-in requests from ${address} are already waiting for the owner.`,
        hint: "Finish or cancel one of them, or wait until they expire (10 minutes).",
        details: { retryAfter: 60 },
      });
    }
    if (waiting.length >= DEVICE_AUTH_LIMITS.pending) {
      throw new BoardyardError("rate_limited", {
        message: `${DEVICE_AUTH_LIMITS.pending} sign-in requests are already waiting for the owner.`,
        hint: "Try again in a few minutes.",
        details: { retryAfter: 60 },
      });
    }
    this.#starts.take(input.ip);
    const deviceCode = randomBytes(32).toString("base64url");
    let userCode: string;
    do {
      userCode = Array.from({ length: 8 }, () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)]).join("");
    } while (this.#byUserCode.has(userCode));
    const hash = sha256(deviceCode);
    const expiresInMs = DEVICE_AUTH_EXPIRES_IN_S * 1000;
    this.#entries.set(hash, {
      userCode,
      client: input.client,
      ip: input.ip,
      address,
      forwardedIgnored: input.forwardedIgnored,
      startedAt: this.#clock.now(),
      expiresAt: new Date(this.#clock.now().getTime() + expiresInMs),
      expiresAtMs: now + expiresInMs,
      forgetAtMs: now + expiresInMs + DEVICE_AUTH_LIMITS.keptAfterExpiryMs,
      interval: DEVICE_AUTH_INTERVAL_S,
      lastPollMs: null,
      replaces: input.replaces,
      state: { kind: "pending" },
    });
    this.#byUserCode.set(userCode, hash);
    return {
      deviceCode,
      userCode: showCode(userCode),
      verificationPath: DEVICE_AUTH_VERIFICATION_PATH,
      expiresIn: DEVICE_AUTH_EXPIRES_IN_S,
      interval: DEVICE_AUTH_INTERVAL_S,
      replaces: this.#replacesView(input.replaces),
    };
  }

  /**
   * Where the request of `deviceCode` stands. The first poll after the approval creates the token (or replaces the
   * key), and a repeat within DEVICE_AUTH_LIMITS.reissueMs gets the same answer; a failure to create it is thrown,
   * and the next poll tries again. `not_found` for a code the server does not know (any more).
   */
  async poll(deviceCode: string): Promise<DeviceAuthPoll> {
    const now = this.#clock.monotonic();
    this.#sweep(now);
    const entry = this.#entries.get(sha256(deviceCode));
    if (entry === undefined) {
      throw new BoardyardError("not_found", {
        message: "The farm does not know this sign-in request: it expired, was already used, or the server restarted.",
        hint: "Run by login again.",
      });
    }
    const state = entry.state;
    switch (state.kind) {
      case "denied":
        return { status: "denied" };
      case "expired":
        return { status: "expired" };
      case "issuing":
        return state.done;
      case "issued":
        if (state.answer === null || now >= state.until) {
          throw new BoardyardError("not_found", {
            message: "This sign-in request's token was handed over already.",
            hint: "Run by login again for a new one.",
          });
        }
        return state.answer;
      case "pending": {
        const early =
          entry.lastPollMs !== null && now - entry.lastPollMs < entry.interval * 1000 - DEVICE_AUTH_LIMITS.pollLeewayMs;
        entry.lastPollMs = now;
        if (!early) return { status: "pending" };
        entry.interval += DEVICE_AUTH_LIMITS.slowDownS;
        return { status: "slow_down", interval: entry.interval };
      }
      case "approved": {
        entry.lastPollMs = now;
        const done = this.#issue(entry, state);
        entry.state = { kind: "issuing", done };
        try {
          const answer = await done;
          entry.state = { kind: "issued", answer, until: this.#clock.monotonic() + DEVICE_AUTH_LIMITS.reissueMs };
          return answer;
        } catch (error) {
          if (entry.state.kind === "issuing") entry.state = state;
          throw error;
        }
      }
    }
  }

  /** Creates the token of an approved request, or replaces the key of the token it was sent with. */
  async #issue(
    entry: Entry,
    approved: Extract<State, { kind: "approved" }>,
  ): Promise<Extract<DeviceAuthPoll, { status: "approved" }>> {
    const replaced = entry.replaces === null ? null : await this.#tokens.replace(entry.replaces.id, approved.expiresAt);
    if (replaced !== null) {
      return {
        status: "approved",
        key: replaced.key,
        name: replaced.token.name,
        expiresAt: replaced.token.expiresAt,
        replaced: replaced.replaced,
      };
    }
    // A new token, also when the token to replace was revoked since: it gets the name the owner approved.
    const issued = await this.#tokens.issue({ name: approved.name, expiresAt: approved.expiresAt });
    return {
      status: "approved",
      key: issued.key,
      name: issued.token.name,
      expiresAt: issued.token.expiresAt,
      replaced: null,
    };
  }

  /**
   * The request of `userCode` for the owner to decide on. A code the server does not know is `not_found` and counts
   * against LOOKUP_LIMIT for `ip`, so codes cannot be guessed.
   */
  async lookup(userCode: string, ip: string | null): Promise<DeviceAuthRequest> {
    const attempt = this.#lookups.begin(ip);
    const entry = this.#find(userCode);
    if (entry === undefined) {
      await attempt.failed();
      throw unknownCode();
    }
    attempt.succeeded();
    return this.#view(entry);
  }

  /**
   * Approves the request of `userCode`: its next poll creates the token `name`, or, for a request that replaces a
   * token, gives the new key that token's name, which `name` must be. Checks the name and the expiry now, so the web
   * UI shows a refusal before the owner leaves.
   */
  approve(userCode: string, input: { name: string; expiresAt: Date | null }): DeviceAuthRequest {
    const entry = this.#decidable(userCode);
    if (entry.replaces !== null) {
      if (input.name !== entry.replaces.name) {
        throw new BoardyardError("invalid_request", {
          message: `This sign-in replaces the token ${entry.replaces.name}, so the new token keeps that name.`,
          details: { field: "name" },
        });
      }
    } else {
      this.#tokens.checkName(input.name);
    }
    if (input.expiresAt !== null) this.#tokens.checkExpiry(input.expiresAt);
    entry.state = { kind: "approved", name: input.name, expiresAt: input.expiresAt };
    return this.#view(entry);
  }

  /** Denies the request of `userCode`; its next poll answers `denied`. */
  deny(userCode: string): DeviceAuthRequest {
    const entry = this.#decidable(userCode);
    entry.state = { kind: "denied" };
    return this.#view(entry);
  }

  /** The request of `userCode`, still waiting for a decision; `invalid_request` once it has one. */
  #decidable(userCode: string): Entry {
    const entry = this.#find(userCode);
    if (entry === undefined) throw unknownCode();
    if (entry.state.kind !== "pending") {
      throw new BoardyardError("invalid_request", {
        message:
          entry.state.kind === "expired"
            ? "This sign-in request has expired; run by login again."
            : entry.state.kind === "denied"
              ? "This sign-in request was denied already."
              : "This sign-in request was approved already.",
        reason: entry.state.kind === "expired" ? "expired" : "decided",
      });
    }
    return entry;
  }

  #find(userCode: string): Entry | undefined {
    this.#sweep(this.#clock.monotonic());
    const hash = this.#byUserCode.get(normalizeUserCode(userCode));
    return hash === undefined ? undefined : this.#entries.get(hash);
  }

  /** True while a request waits for the owner or for its first poll after the approval. */
  #open(entry: Entry): boolean {
    return entry.state.kind === "pending" || entry.state.kind === "approved";
  }

  /** Expires the requests whose time is up, and forgets those expired or decided long enough ago. */
  #sweep(now: number): void {
    for (const [hash, entry] of this.#entries) {
      if (now >= entry.forgetAtMs && !(entry.state.kind === "issued" && now < entry.state.until)) {
        this.#entries.delete(hash);
        this.#byUserCode.delete(entry.userCode);
        continue;
      }
      if (now >= entry.expiresAtMs && this.#open(entry)) entry.state = { kind: "expired" };
      if (entry.state.kind === "issued" && now >= entry.state.until) entry.state.answer = null;
    }
  }

  #replacesView(replaces: { id: string; name: string } | null): DeviceAuthReplaces | null {
    return replaces === null ? null : { name: replaces.name, activeLeases: this.#tokens.activeLeases(replaces.name) };
  }

  #view(entry: Entry): DeviceAuthRequest {
    const kind = entry.state.kind;
    return {
      userCode: showCode(entry.userCode),
      state: kind === "issuing" || kind === "issued" ? "approved" : kind,
      client: entry.client,
      ip: entry.ip,
      forwardedIgnored: entry.forwardedIgnored,
      startedAt: entry.startedAt.toISOString(),
      expiresAt: entry.expiresAt.toISOString(),
      suggestedName: entry.replaces?.name ?? suggestedName(entry.client.hostname),
      replaces: this.#replacesView(entry.replaces),
    };
  }
}
