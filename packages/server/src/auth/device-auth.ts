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

/**
 * The token a request replaces, with its use before the request that started the sign-in, which that request's own
 * verification stamped over: so the owner sees where the token was used before, not the start itself.
 */
export type Replacing = { id: string; name: string; lastUsedAt: Date | null; lastIp: string | null };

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
  replaces: Replacing | null;
  /** The decision the owner approved, kept through the hand-over, so a repeated approval is told apart. */
  approved: { name: string; expiresAt: number | null | "kept" } | null;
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

/** An approval's expiry as given, for telling a repeat apart: a time, null for none, `kept` for the replaced token's. */
function givenExpiry(entry: Entry, expiresAt: Date | null | undefined): number | null | "kept" {
  if (expiresAt === undefined) return entry.replaces === null ? null : "kept";
  return expiresAt?.getTime() ?? null;
}

function decided(kind: State["kind"]): BoardyardError {
  return new BoardyardError("invalid_request", {
    message:
      kind === "expired"
        ? "This sign-in request has expired; run by login again."
        : kind === "denied"
          ? "This sign-in request was denied already."
          : "This sign-in request was approved already.",
    reason: kind === "expired" ? "expired" : "decided",
  });
}

/** Why the token of an approved request could not be made (`sign_in_failed`): its `reason` values. */
export type SignInFailure = "name_taken" | "expiry_passed";

function signInFailed(reason: SignInFailure, cause: string, hint: string): BoardyardError {
  return new BoardyardError("sign_in_failed", {
    message: `The farm approved the sign-in but could not create the token: ${cause}.`,
    reason,
    hint,
  });
}

/**
 * What a poll throws when creating the approved token failed: `sign_in_failed` for a name another token took since
 * the approval and for an expiry that passed; any other failure as it is, and the next poll tries again.
 */
function issueFailure(error: unknown, name: string): unknown {
  if (!(error instanceof BoardyardError) || error.code !== "invalid_request") return error;
  const field = error.details?.field;
  if (field === "name") {
    return signInFailed(
      "name_taken",
      `another token is named ${name} now`,
      `Run by login again and give the token another name on the Authorize page, or revoke the token ${name} first (Tokens).`,
    );
  }
  if (field === "expiresAt") {
    return signInFailed(
      "expiry_passed",
      error.message.replace(/\.$/, ""),
      "Run by login again; the owner can set a later expiry on the Authorize page.",
    );
  }
  return error;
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
    replaces: Replacing | null;
  }): DeviceAuthStarted {
    const now = this.#clock.monotonic();
    this.#sweep(now);
    const address = limitKey(input.ip);
    const waiting = [...this.#entries.values()].filter((entry) => this.#open(entry));
    if (waiting.filter((entry) => entry.address === address).length >= DEVICE_AUTH_LIMITS.pendingPerAddress) {
      throw new BoardyardError("rate_limited", {
        message: `${DEVICE_AUTH_LIMITS.pendingPerAddress} sign-in requests from ${address} are already waiting for the owner.`,
        hint: "Approve or deny them in the farm's web UI (/authorize), or wait until they expire (10 minutes).",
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
      approved: null,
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
   * key), and a repeat within DEVICE_AUTH_LIMITS.reissueMs gets the same answer; a failure to create it is thrown
   * (`sign_in_failed` for a name taken or an expiry passed since the approval), and the next poll tries again. `not_found` for a code the server does not know (any more).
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
        if (state.expiresAt !== null && state.expiresAt <= this.#clock.now()) {
          // The expiry approved (the replaced token's, kept) passed before the poll: make nothing, once, and say so.
          entry.state = { kind: "expired" };
          throw signInFailed(
            "expiry_passed",
            `the token was to stop working at ${state.expiresAt.toISOString()}, which has passed`,
            "Run by login again; the owner can set a later expiry on the Authorize page.",
          );
        }
        const done = this.#issue(entry, state);
        entry.state = { kind: "issuing", done };
        try {
          const answer = await done;
          entry.state = { kind: "issued", answer, until: this.#clock.monotonic() + DEVICE_AUTH_LIMITS.reissueMs };
          return answer;
        } catch (error) {
          if (entry.state.kind === "issuing") entry.state = state;
          throw issueFailure(error, state.name);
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
   * token, gives the new key that token's name, which `name` must be when given. `expiresAt` undefined keeps the
   * replaced token's expiry, and is no expiry for a new token; null is no expiry. Checks the name and the expiry now,
   * so the web UI shows a refusal before the owner leaves. Approving an approved request again under the same name,
   * with the same expiry or none given, answers it as it is, so a repeat after a lost answer is not an error; another
   * name or expiry is refused like the other decision.
   */
  approve(
    userCode: string,
    input: { name?: string | undefined; expiresAt?: Date | null | undefined },
  ): DeviceAuthRequest {
    const entry = this.#decision(userCode, "approved");
    const name = entry.replaces?.name ?? input.name;
    if (entry.replaces !== null && input.name !== undefined && input.name !== entry.replaces.name) {
      throw new BoardyardError("invalid_request", {
        message: `This sign-in replaces the token ${entry.replaces.name}, so the new token keeps that name.`,
        details: { field: "name" },
      });
    }
    if (name === undefined) {
      throw new BoardyardError("invalid_request", {
        message: "Give the new token a name.",
        details: { field: "name" },
      });
    }
    if (entry.state.kind !== "pending") {
      // The same decision again (a repeat after a lost answer): the same name, and the same expiry or none given.
      // The expiry as it was given: left out is the replaced token's (`kept`), or none for a new token.
      const sameExpiry = givenExpiry(entry, input.expiresAt) === entry.approved?.expiresAt;
      if (entry.approved?.name === name && sameExpiry) return this.#view(entry);
      throw decided(entry.state.kind);
    }
    if (entry.replaces === null) this.#tokens.checkName(name);
    const expiresAt =
      input.expiresAt !== undefined
        ? input.expiresAt
        : entry.replaces === null
          ? null
          : (this.#tokens.find(entry.replaces.id)?.expiresAt ?? null);
    const expiry = typeof expiresAt === "string" ? new Date(expiresAt) : expiresAt;
    if (expiry !== null) this.#tokens.checkExpiry(expiry);
    entry.approved = { name, expiresAt: givenExpiry(entry, input.expiresAt) };
    entry.state = { kind: "approved", name, expiresAt: expiry };
    return this.#view(entry);
  }

  /** Denies the request of `userCode`; its next poll answers `denied`. Denying it again answers it as it is. */
  deny(userCode: string): DeviceAuthRequest {
    const entry = this.#decision(userCode, "denied");
    if (entry.state.kind === "denied") return this.#view(entry);
    if (entry.state.kind !== "pending") throw decided(entry.state.kind);
    entry.state = { kind: "denied" };
    return this.#view(entry);
  }

  /**
   * The request of `userCode` for a decision: `not_found` without one, `invalid_request` (reason `expired`) once it
   * expired, and `invalid_request` (reason `decided`) when it has the other decision already.
   */
  #decision(userCode: string, wanted: "approved" | "denied"): Entry {
    const entry = this.#find(userCode);
    if (entry === undefined) throw unknownCode();
    const kind = entry.state.kind;
    if (kind === "expired") throw decided(kind);
    const has = kind === "pending" ? null : kind === "denied" ? "denied" : "approved";
    if (has !== null && has !== wanted) throw decided(kind);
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
      // An approval given in the last seconds still reaches the poll that follows it.
      const deadline =
        entry.state.kind === "approved"
          ? entry.expiresAtMs + entry.interval * 1000 + DEVICE_AUTH_LIMITS.pollLeewayMs
          : entry.expiresAtMs;
      if (now >= deadline && this.#open(entry)) entry.state = { kind: "expired" };
      if (entry.state.kind === "issued" && now >= entry.state.until) entry.state.answer = null;
    }
  }

  /**
   * The token a request replaces as the owner sees it: its leases, its expiry, and where and when it was last used,
   * which the server recorded itself, so a sign-in from another address than the token's usual one stands out.
   */
  #replacesView(replaces: Replacing | null): DeviceAuthReplaces | null {
    if (replaces === null) return null;
    const token = this.#tokens.find(replaces.id);
    return {
      name: replaces.name,
      activeLeases: this.#tokens.activeLeases(replaces.name),
      expiresAt: token?.expiresAt ?? null,
      lastUsedAt: replaces.lastUsedAt?.toISOString() ?? null,
      lastIp: replaces.lastIp,
    };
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
