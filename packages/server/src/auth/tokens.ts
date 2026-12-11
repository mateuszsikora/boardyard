// Agent token management (docs/spec.md, "API tokens"; plan U23, R20, KTD13): the owner creates, lists and revokes
// tokens, and a token that is revoked or expires takes its leases, tickets and WebSockets with it. Better Auth's API
// key plugin creates and verifies the keys; the plugin deletes an expired key on the next verification of any key,
// so expiry is driven by this service's own schedule of expiry times, not by the rows. Documented in
// docs/features/auth-technical.md.

import { randomBytes } from "node:crypto";
import { networkInterfaces, hostname as osHostname } from "node:os";
import { BoardyardError, type Owner, type Token, type TokenCreated, type TokenRevoked } from "@boardyard/shared";
import { and, asc, eq, isNotNull, isNull, like } from "drizzle-orm";
import type { Clock, TimeoutHandle } from "../clock.ts";
import type { Database } from "../db/client.ts";
import type { Queryable } from "../db/repository.ts";
import { apikey, lease, user } from "../db/schema.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import { listLeases, queuedTickets } from "../leases/store.ts";
import { type Auth, TOKEN_MAX_LIFETIME_DAYS } from "./better-auth.ts";
import { DEFAULT_HOST_NAME, normalizeAddress } from "./request-guard.ts";
import { authError } from "./routes.ts";
import type { WsRegistry } from "./ws-registry.ts";

/** The longest the expiry schedule sleeps, so a wall clock that jumps (NTP after boot, plan KTD3) is noticed soon. */
export const EXPIRY_CHECK_MS = 60_000;

/** Where `by` reads its server and token (packages/cli/src/config.ts, CONFIG_PATH). */
export const CLI_CONFIG_FILE = "~/.config/boardyard/config.toml";

/** Interfaces that do not face the LAN: container bridges and their virtual ends. */
const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|cni|flannel|podman)/;

/** How many revoked or expired token IDs `revoke` still recognizes, for the answer to a repeated revocation. */
export const REMEMBERED_ENDS = 1000;

/**
 * The name prefix of a key `replace` has created and not yet given the replaced token's name. A token name starts
 * with a letter or digit (TokenNameSchema), so no token the owner names can have it; `start()` deletes keys left with
 * it by a crash.
 */
export const REPLACING_PREFIX = "~replacing-";

/** Why a token ended: the detail of its leases' end and the `by` of its tickets' cancellation. */
export type TokenEnd = "token_revoked" | "token_expired";

const iso = (date: Date | null) => (date === null ? null : date.toISOString());

/**
 * The lease engine's owner check (`LeaseEngine.setOwnerCheck`) on a server with real accounts: a token owner may get
 * a lease or a ticket only while a key with its name exists, so a request authenticated just before its token was
 * revoked or expired creates nothing after the token ended. Throws `unauthorized` like a refused token.
 */
export function tokenOwnerCheck(q: Queryable, owner: Owner): void {
  if (owner.kind !== "token") return;
  if (q.select({ id: apikey.id }).from(apikey).where(eq(apikey.name, owner.name)).get() !== undefined) return;
  throw tokenGone();
}

/**
 * The lease engine's owner expiry (`LeaseEngine.setOwnerExpiry`): when the key of a token owner expires, null for a
 * key without expiry, an unknown key, and any other owner. A long lease's `until` may not pass it (plan U27).
 */
export function tokenExpiry(q: Queryable, owner: Owner): Date | null {
  if (owner.kind !== "token") return null;
  return (
    q.select({ expiresAt: apikey.expiresAt }).from(apikey).where(eq(apikey.name, owner.name)).get()?.expiresAt ?? null
  );
}

/** Where the server is reached, for the addresses a new token's command names. */
export type ServerOrigin = {
  /** The port the server listens on. */
  port: number;
  /** The request's `Host` and whether a trusted proxy reported TLS; absent on the admin socket. */
  request?: { host: string | undefined; tls: boolean };
  /** `os.hostname()` by default. */
  hostname?: () => string;
  /** IPv4 addresses of the LAN interfaces; those of `os.networkInterfaces()` by default. */
  addresses?: () => readonly string[];
};

function lanAddresses(): string[] {
  return Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    VIRTUAL_INTERFACE.test(name)
      ? []
      : (entries ?? [])
          .filter((each) => each.family === "IPv4" && !each.internal && !each.address.startsWith("169.254."))
          .map((each) => each.address),
  );
}

const isLoopback = (host: string) =>
  host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(normalizeAddress(host));

/**
 * The addresses an agent may use to reach this server, most likely to work first (plan U23): the origin the
 * request came to, unless it is a loopback name; `http://<host name>.local`; `http://<address>` for each IPv4
 * address of a LAN interface. Each carries the port unless it is 80. Never empty: without any, the loopback one.
 */
export function serverAddresses(origin: ServerOrigin): string[] {
  const port = origin.port === 80 ? "" : `:${origin.port}`;
  const found: string[] = [];
  const requestHost = origin.request?.host;
  if (requestHost !== undefined) {
    try {
      const url = new URL(`${origin.request?.tls === true ? "https" : "http"}://${requestHost}`);
      if (!isLoopback(url.hostname)) found.push(url.origin);
    } catch {
      // Not a host: the guard refuses such requests; the admin socket sends none.
    }
  }
  const short = (origin.hostname ?? osHostname)().toLowerCase().split(".")[0] ?? "";
  if (short !== "" && short !== "localhost") found.push(`http://${short}.local${port}`);
  for (const address of (origin.addresses ?? lanAddresses)()) found.push(`http://${address}${port}`);
  if (found.length === 0) found.push(`http://127.0.0.1${port}`);
  return [...new Set(found)];
}

/**
 * The shell command that saves `server` and `key` in `by`'s configuration file, created with mode 0600 (a umask in
 * a subshell, so the token is never readable by others, and `chmod` for a file that existed). The values are safe
 * between single quotes: an origin and a `by_` key hold no quote.
 */
export function configCommand(server: string, key: string, farm?: string): string {
  const format =
    farm === undefined ? 'server = "%s"\\ntoken = "%s"\\n' : 'server = "%s"\\ntoken = "%s"\\nfarm = "%s"\\n';
  const values = farm === undefined ? `'${server}' '${key}'` : `'${server}' '${key}' '${farm}'`;
  return (
    `mkdir -p ~/.config/boardyard && (umask 077 && printf '${format}' ${values}` +
    ` > ${CLI_CONFIG_FILE}) && chmod 600 ${CLI_CONFIG_FILE}`
  );
}

export type TokenServiceOptions = {
  db: Database;
  auth: Auth;
  engine: LeaseEngine;
  sockets: WsRegistry;
  clock: Clock;
  /** The farm's ID (src/auth/farm-key.ts), which a new token's command saves with it; none in tests without one. */
  farmId?: string;
  /**
   * Reports failures that have no caller to throw to: of the expiry schedule, and of the housekeeping after `replace`
   * has handed the new key over.
   */
  onError: (error: unknown) => void;
};

type ApiKeyRow = typeof apikey.$inferSelect;

/**
 * The owner's tokens. `start()` arms the expiry schedule (call it once the lease engine runs); `stop()` disarms it.
 * Revocation and expiry delete the key, end its leases `revoked_by_user` (detail `token_revoked` or
 * `token_expired`), cancel its queued tickets, and close its WebSockets with 4401.
 */
export class TokenService {
  readonly #options: TokenServiceOptions;
  /**
   * Every key with an expiry, by ID: the plugin may delete an expired row before the schedule reaches it. `due` is
   * when the schedule next tries to end it: its expiry, or a minute after a failed try.
   */
  readonly #expiries = new Map<string, { name: string; at: Date; due: number }>();
  /** The last REMEMBERED_ENDS tokens that ended, by ID, so a repeated revocation is told apart from an unknown ID. */
  readonly #ended = new Map<string, TokenEnd>();
  /** The last REMEMBERED_ENDS tokens a sign-in replaced (`replace`), by ID, for the answer to their revocation. */
  readonly #replaced = new Set<string>();
  #timer: TimeoutHandle | undefined;
  #running = false;

  constructor(options: TokenServiceOptions) {
    this.#options = options;
  }

  /** Loads the expiry times, ends the tokens that expired while the server was down, and arms the schedule. */
  start(): void {
    const { db } = this.#options;
    this.#running = true;
    db.delete(apikey)
      .where(like(apikey.name, `${REPLACING_PREFIX}%`))
      .run();
    for (const row of db.select().from(apikey).where(isNotNull(apikey.expiresAt)).all()) {
      if (row.expiresAt !== null) this.#schedule(row.id, row.name ?? row.id, row.expiresAt);
    }
    this.#expireDue();
  }

  stop(): void {
    this.#running = false;
    this.#disarm();
  }

  /**
   * Puts tokens a backup import wrote (src/backup/import.ts) on the expiry schedule, as `create` does for a new one.
   * A token without an expiry needs nothing.
   */
  adopt(tokens: readonly { id: string; name: string; expiresAt: Date | null }[]): void {
    let scheduled = false;
    for (const token of tokens) {
      if (token.expiresAt === null) continue;
      this.#schedule(token.id, token.name, token.expiresAt);
      scheduled = true;
    }
    if (scheduled) this.#arm();
  }

  /** Every token, oldest first, with its active leases; not a key `replace` is still renaming. */
  list(): Token[] {
    const { db } = this.#options;
    const leases = new Map<string, string[]>();
    for (const row of db
      .select({ id: lease.id, name: lease.ownerName })
      .from(lease)
      .where(and(eq(lease.ownerKind, "token"), isNull(lease.endedAt)))
      .orderBy(asc(lease.createdAt), asc(lease.id))
      .all()) {
      leases.set(row.name, [...(leases.get(row.name) ?? []), row.id]);
    }
    return db
      .select()
      .from(apikey)
      .orderBy(asc(apikey.createdAt), asc(apikey.id))
      .all()
      .filter((row) => !row.name?.startsWith(REPLACING_PREFIX))
      .map((row) => this.#view(row, leases.get(row.name ?? row.id) ?? []));
  }

  /** Token `id` with its active leases, or undefined when it does not exist. */
  find(id: string): Token | undefined {
    const row = this.#options.db.select().from(apikey).where(eq(apikey.id, id)).get();
    return row === undefined ? undefined : this.#view(row, this.activeLeases(row.name ?? row.id));
  }

  /**
   * Creates the token `name` for the owner account. Throws `invalid_request` for a name another token has or an
   * expiry that is not in the future or more than TOKEN_MAX_LIFETIME_DAYS ahead, `not_found` without an owner.
   */
  async create(
    input: { name: string; expiresAt?: string | undefined },
    servers: readonly string[],
  ): Promise<TokenCreated> {
    const issued = await this.issue({
      name: input.name,
      expiresAt: input.expiresAt === undefined ? null : new Date(input.expiresAt),
    });
    const server = servers[0] ?? `http://${DEFAULT_HOST_NAME}`;
    return { ...issued, servers: [...servers], configCommand: configCommand(server, issued.key, this.#options.farmId) };
  }

  /**
   * Creates the token `name`, what `create` does without the command: for `create` and for a sign-in of `by`
   * through the browser (src/auth/device-auth.ts). Throws like `create`.
   */
  async issue(input: { name: string; expiresAt: Date | null }): Promise<{ token: Token; key: string }> {
    this.checkName(input.name);
    if (input.expiresAt !== null) checkExpiry(input.expiresAt, this.#options.clock.now());
    let created: { id: string; key: string };
    try {
      created = await this.#createKey(input.name, input.expiresAt);
    } catch (error) {
      // Another request created the name first: the unique index refused this one.
      if (this.#named(input.name) !== undefined) throw nameTaken(input.name);
      throw error;
    }
    this.#scheduleNew(created.id, input.name, input.expiresAt);
    return { token: this.#view(this.#row(created.id), []), key: created.key };
  }

  /**
   * Throws what `issue` would for `name` before it creates anything: `not_found` without an owner account,
   * `invalid_request` for a name another token has. For an approval in the web UI, which creates the token later.
   */
  checkName(name: string): void {
    this.#ownerId();
    if (this.#named(name) !== undefined) throw nameTaken(name);
  }

  /** Throws `invalid_request` for an expiry that `issue` and `replace` would refuse. */
  checkExpiry(expiresAt: Date): void {
    checkExpiry(expiresAt, this.#options.clock.now());
  }

  /**
   * Replaces token `id` with a new key of the same name, for a sign-in of `by` from the machine that holds it: one
   * transaction deletes the old key and gives the new one its name, so the leases and tickets of the name stay, and
   * the old key's WebSockets close at once. Null when token `id` no longer exists; nothing was created then.
   */
  async replace(
    id: string,
    expiresAt: Date | null,
  ): Promise<{ token: Token; key: string; replaced: { name: string; activeLeases: string[] } } | null> {
    const { db, sockets } = this.#options;
    if (expiresAt !== null) checkExpiry(expiresAt, this.#options.clock.now());
    if (db.select({ id: apikey.id }).from(apikey).where(eq(apikey.id, id)).get() === undefined) return null;
    const created = await this.#createKey(`${REPLACING_PREFIX}${randomBytes(6).toString("hex")}`, expiresAt);
    let name: string | null;
    try {
      name = db.transaction((tx) => {
        const old = tx.select({ name: apikey.name }).from(apikey).where(eq(apikey.id, id)).get();
        if (old === undefined) return null;
        tx.delete(apikey).where(eq(apikey.id, id)).run();
        tx.update(apikey).set({ name: old.name }).where(eq(apikey.id, created.id)).run();
        return old.name ?? id;
      });
    } catch (error) {
      db.delete(apikey).where(eq(apikey.id, created.id)).run();
      throw error;
    }
    if (name === null) {
      db.delete(apikey).where(eq(apikey.id, created.id)).run();
      return null;
    }
    // The new key holds the name from here on, so nothing may keep it from the caller: what is left to do is
    // housekeeping, and its failures are reported rather than thrown.
    const createdAt = this.#options.clock.now();
    let token: Token = {
      id: created.id,
      name,
      start: created.key.slice(0, 6),
      createdAt: createdAt.toISOString(),
      lastUsedAt: null,
      lastIp: null,
      expiresAt: iso(expiresAt),
      activeLeases: [],
    };
    try {
      sockets.close({ kind: "token", id });
      this.#expiries.delete(id);
      this.#replaced.add(id);
      if (this.#replaced.size > REMEMBERED_ENDS) this.#replaced.delete(this.#replaced.values().next().value as string);
      this.#scheduleNew(created.id, name, expiresAt);
      token = this.find(created.id) ?? token;
    } catch (error) {
      this.#options.onError(error);
    }
    return { token, key: created.key, replaced: { name, activeLeases: token.activeLeases } };
  }

  /** The owner account's ID; `not_found` while there is none. */
  #ownerId(): string {
    const owner = this.#options.db.select({ id: user.id }).from(user).get();
    if (owner === undefined) {
      throw new BoardyardError("not_found", {
        message: "No owner account exists yet.",
        hint: "Create it with POST /api/v1/first-run (docs/features/auth-user.md, First run); tokens belong to it.",
      });
    }
    return owner.id;
  }

  /** Creates the key `name` with the plugin, expiring at `expiresAt` as asked rather than by the plugin's clock. */
  async #createKey(name: string, expiresAt: Date | null): Promise<{ id: string; key: string }> {
    const { db, auth, clock } = this.#options;
    const userId = this.#ownerId();
    const now = clock.now();
    let created: { id: string; key: string };
    try {
      created = await auth.api.createApiKey({
        body: {
          name,
          userId,
          ...(expiresAt === null ? {} : { expiresIn: Math.ceil((expiresAt.getTime() - now.getTime()) / 1000) }),
        },
      });
    } catch (error) {
      throw authError(error);
    }
    // The plugin counts its expiry from its own clock; the answer and the schedule use the time asked for.
    if (expiresAt !== null) db.update(apikey).set({ expiresAt }).where(eq(apikey.id, created.id)).run();
    return created;
  }

  /** Puts a new key on the expiry schedule when it has an expiry. */
  #scheduleNew(id: string, name: string, expiresAt: Date | null): void {
    if (expiresAt === null) return;
    this.#schedule(id, name, expiresAt);
    this.#arm();
  }

  #row(id: string): ApiKeyRow {
    const row = this.#options.db.select().from(apikey).where(eq(apikey.id, id)).get();
    if (row === undefined) throw new BoardyardError("internal_error", { message: "The new token was not stored." });
    return row;
  }

  /**
   * Revokes token `id`. A token that no longer exists is `not_found`: with reason `token_revoked` when it was
   * revoked (the done answer of a repeated revocation) and `token_expired` when it expired, while the server
   * remembers it; with no reason for an ID it never knew. Nothing changes when ending it fails, so it can be retried.
   */
  revoke(id: string): TokenRevoked {
    const row = this.#options.db.select().from(apikey).where(eq(apikey.id, id)).get();
    if (row === undefined) {
      if (this.#replaced.has(id)) {
        throw new BoardyardError("not_found", {
          message: `Token ${id} was replaced by a new sign-in of by; its leases belong to the new token.`,
          hint: "GET /api/v1/tokens lists the tokens; revoke the new one to end its leases.",
        });
      }
      const ended = this.#ended.get(id);
      if (ended !== undefined) {
        throw new BoardyardError("not_found", {
          message: ended === "token_revoked" ? `Token ${id} has already been revoked.` : `Token ${id} has expired.`,
          reason: ended,
          hint: "Its leases and tickets have ended; GET /api/v1/tokens lists the tokens left.",
        });
      }
      throw new BoardyardError("not_found", {
        message: `No token ${id}.`,
        hint: "GET /api/v1/tokens lists the tokens; a revoked token no longer exists.",
      });
    }
    const token = this.#view(row, this.activeLeases(row.name ?? row.id));
    const ended = this.#end(row.id, row.name ?? row.id, "token_revoked");
    return { token, endedLeases: ended.leaseIds, cancelledTickets: ended.ticketIds };
  }

  /**
   * Revokes token `id` on its own request (`by logout`, `DELETE /api/v1/token`). Without `force`, a token whose name
   * holds an active lease or a queued ticket is refused with `token_in_use`, checked in the same lease engine command
   * that would end them, and nothing changes; with `force` they end as in `revoke`. `unauthorized` when the token is
   * gone already (revoked, expired or replaced while the request ran).
   */
  revokeOwn(id: string, force: boolean): TokenRevoked {
    const row = this.#options.db.select().from(apikey).where(eq(apikey.id, id)).get();
    if (row === undefined) throw tokenGone();
    const name = row.name ?? row.id;
    const owner: Owner = { kind: "token", name };
    const token = this.#view(row, this.activeLeases(name));
    const guard = force
      ? undefined
      : (q: Queryable) => {
          const leases = listLeases(q, owner, true).map((each) => each.id);
          const tickets = queuedTickets(q)
            .filter((each) => each.ownerKind === "token" && each.ownerName === name)
            .map((each) => each.id);
          if (leases.length > 0 || tickets.length > 0) throw tokenInUse(name, leases, tickets);
        };
    const ended = this.#end(row.id, name, "token_revoked", guard);
    return { token, endedLeases: ended.leaseIds, cancelledTickets: ended.ticketIds };
  }

  /** The key named `name`, if any. */
  #named(name: string): ApiKeyRow | undefined {
    return this.#options.db.select().from(apikey).where(eq(apikey.name, name)).get();
  }

  /** The IDs of the active leases of token name `name`, oldest first. */
  activeLeases(name: string): string[] {
    return this.#options.db
      .select({ id: lease.id })
      .from(lease)
      .where(and(eq(lease.ownerKind, "token"), eq(lease.ownerName, name), isNull(lease.endedAt)))
      .orderBy(asc(lease.createdAt), asc(lease.id))
      .all()
      .map((each) => each.id);
  }

  #view(row: ApiKeyRow, activeLeases: string[]): Token {
    return {
      id: row.id,
      name: row.name ?? row.id,
      start: row.start,
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: iso(row.lastRequest),
      lastIp: row.lastIp,
      expiresAt: iso(row.expiresAt),
      activeLeases,
    };
  }

  /**
   * Ends token `id` named `name`. One lease engine command deletes its key (no request with it is accepted from
   * then on, and the engine's owner check refuses a request that was authenticated before) and ends what its name
   * holds; the tunnels get `lease.ended` before they close. Its other WebSockets close with the auth-ended frame
   * afterwards, also when the command failed, which leaves the key and the leases as they were. An expired token
   * whose name a new token already took leaves the leases alone: they are the new token's.
   */
  #end(
    id: string,
    name: string,
    by: TokenEnd,
    guard?: (q: Queryable) => void,
  ): { leaseIds: string[]; ticketIds: string[] } {
    const { db, engine, sockets } = this.#options;
    // A guard that refuses leaves the token as it was, its WebSockets too.
    let refused = false;
    const deleteKey = (q: Queryable) => {
      try {
        guard?.(q);
      } catch (error) {
        refused = true;
        throw error;
      }
      q.delete(apikey).where(eq(apikey.id, id)).run();
    };
    try {
      let ended = { leaseIds: [] as string[], ticketIds: [] as string[] };
      const successor = by === "token_expired" ? this.#named(name) : undefined;
      if (successor !== undefined && successor.id !== id) deleteKey(db);
      else ended = engine.endOwner({ kind: "token", name }, by, deleteKey);
      this.#expiries.delete(id);
      this.#ended.delete(id);
      this.#ended.set(id, by);
      if (this.#ended.size > REMEMBERED_ENDS) this.#ended.delete(this.#ended.keys().next().value as string);
      return ended;
    } finally {
      if (!refused) sockets.close({ kind: "token", id });
    }
  }

  #schedule(id: string, name: string, at: Date): void {
    this.#expiries.set(id, { name, at, due: at.getTime() });
  }

  /** Ends every token whose expiry has passed, then arms the schedule for the next one; a failure retries in a minute. */
  #expireDue(): void {
    const now = this.#options.clock.now().getTime();
    for (const [id, entry] of [...this.#expiries]) {
      if (entry.due > now) continue;
      try {
        this.#end(id, entry.name, "token_expired");
      } catch (error) {
        entry.due = now + EXPIRY_CHECK_MS;
        this.#options.onError(error);
      }
    }
    this.#arm();
  }

  #arm(): void {
    this.#disarm();
    if (!this.#running || this.#expiries.size === 0) return;
    const { clock } = this.#options;
    const next = Math.min(...[...this.#expiries.values()].map((each) => each.due));
    const wait = Math.min(Math.max(0, next - clock.now().getTime()), EXPIRY_CHECK_MS);
    this.#timer = clock.setTimeout(() => {
      this.#timer = undefined;
      this.#expireDue();
    }, wait);
  }

  #disarm(): void {
    if (this.#timer !== undefined) this.#options.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

function tokenInUse(name: string, leases: string[], tickets: string[]): BoardyardError {
  const held = [
    leases.length === 0 ? "" : `${count(leases.length, "active lease")}${list(leases)}`,
    tickets.length === 0 ? "" : `${count(tickets.length, "queued ticket")}${list(tickets)}`,
  ].filter((part) => part !== "");
  return new BoardyardError("token_in_use", {
    message: `The token ${name} holds ${held.join(" and ")}.`,
    hint: "Release them first, or send force=true (by logout --force) to end them.",
    details: { leases, tickets },
  });
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const list = (ids: readonly string[]) => (ids.length === 0 ? "" : ` (${ids.join(", ")})`);

/** What a request whose token ended while it ran gets, as a token the server never knew does. */
function tokenGone(): BoardyardError {
  return new BoardyardError("unauthorized", {
    message: "The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.",
    hint: "Send Authorization: Bearer <token> with a token the farm owner created for you.",
  });
}

function nameTaken(name: string): BoardyardError {
  return new BoardyardError("invalid_request", {
    message: `A token named ${name} exists already; token names are unique.`,
    hint: "Choose another name, or revoke the old token first (DELETE /api/v1/tokens/<id>).",
    details: { field: "name" },
  });
}

function checkExpiry(expiresAt: Date, now: Date): void {
  if (expiresAt <= now) {
    throw new BoardyardError("invalid_request", {
      message: `expiresAt must be in the future; the server's time is ${now.toISOString()}.`,
      details: { field: "expiresAt" },
    });
  }
  if (expiresAt.getTime() - now.getTime() > TOKEN_MAX_LIFETIME_DAYS * 86_400_000) {
    throw new BoardyardError("invalid_request", {
      message: `expiresAt may be at most ${TOKEN_MAX_LIFETIME_DAYS} days ahead; leave it out for a token that does not expire.`,
      details: { field: "expiresAt" },
    });
  }
}
