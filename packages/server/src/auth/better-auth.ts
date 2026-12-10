// Better Auth (plan U22, KTD13): email and password sign-in for the single owner, and agent tokens from its API
// key plugin, on the server's own SQLite database. This file builds the instance with the settings KTD13 fixes,
// keeps its secret in the data directory, resolves requests to principals, and resets the owner's password.
// Documented in docs/features/auth-technical.md.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { apiKey } from "@better-auth/api-key";
import {
  AUTH_BASE_PATH,
  BoardyardError,
  getOperation,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from "@boardyard/shared";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { hashPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { account, apikey, session, user, verification } from "../db/schema.ts";
import type { Logger } from "../log.ts";
import { verifyBearer } from "./bearer.ts";
import { singleOwnerHook } from "./first-run.ts";
import { OWNER, type Principal, type PrincipalResolver, SESSION_SCOPES } from "./principal.ts";
import { CLIENT_IP_HEADER, sameOrigin } from "./request-guard.ts";
import type { CredentialCheck } from "./ws-registry.ts";

/** Prefix of every agent token, so a token is recognisable in a configuration file or a log. */
export const TOKEN_PREFIX = "by_";

/** Name prefix of Better Auth's cookies: `boardyard.session_token`. */
export const COOKIE_PREFIX = "boardyard";

/** The furthest ahead a token's expiry may be, in days (about ten years); a token may also never expire. */
export const TOKEN_MAX_LIFETIME_DAYS = 3653;

/** How long a browser session lasts without use, in seconds; using it extends it once a day. */
export const SESSION_EXPIRES_IN_S = 30 * 24 * 60 * 60;

/**
 * Better Auth's base URL. The farm answers to many names (request-guard.ts checks them), so this one only names
 * the server in what Better Auth generates; trusted origins come from each request instead.
 */
const BASE_URL = "http://boardyard.local";

/** The message Better Auth logs for every unknown or revoked token, which the server does not repeat. */
const NOISY_LOG = /^Failed to validate API key/;

export function createAuth(options: { db: Database; secret: string; logger: Logger }) {
  const { db, logger } = options;
  return betterAuth({
    appName: "boardyard",
    baseURL: BASE_URL,
    basePath: AUTH_BASE_PATH,
    secret: options.secret,
    database: drizzleAdapter(db, { provider: "sqlite", schema: { user, session, account, verification, apikey } }),
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
    },
    session: { expiresIn: SESSION_EXPIRES_IN_S },
    databaseHooks: { user: { create: { before: singleOwnerHook(db) } } },
    plugins: [
      apiKey({
        defaultPrefix: TOKEN_PREFIX,
        requireName: true,
        // KTD13: the plugin's per-key limit (10 requests a day by default) is off, and a key never becomes a session,
        // so Better Auth's own routes stay closed to agent tokens; src/auth/bearer.ts reads the Bearer header.
        rateLimit: { enabled: false },
        enableSessionForAPIKeys: false,
        enableMetadata: false,
        // Tokens are created by src/auth/tokens.ts, which checks the expiry; the plugin's default (keyExpiration in
        // @better-auth/api-key 1.7.29, dist/index.mjs) allows 1 to 365 days. Check it again when bumping the plugin.
        keyExpiration: { minExpiresIn: 0, maxExpiresIn: TOKEN_MAX_LIFETIME_DAYS },
      }),
    ],
    // The sign-in limit is src/auth/rate-limit.ts, keyed by the socket's address.
    rateLimit: { enabled: false },
    // The request guard has checked Host; an Origin is trusted when it is the request's own origin.
    trustedOrigins: (request) => {
      const origin = request?.headers.get("origin");
      return origin && sameOrigin(origin, request?.headers.get("host")) ? [origin] : [];
    },
    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      // Secure is added per response behind a TLS proxy (src/auth/routes.ts); v1 serves plain HTTP by default.
      useSecureCookies: false,
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    telemetry: { enabled: false },
    logger: {
      level: "warn",
      log: (level, message, ...args) => {
        if (NOISY_LOG.test(message)) return;
        if (level === "error") logger.error(`auth: ${message}`, args[0]);
        else logger.warn(`auth: ${message}`);
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Better Auth's secret: `file` (`<dataDir>/auth-secret`), created with 32 random bytes and mode 0600 on the first
 * start. Signing cookies with it means a new secret signs every browser out; tokens keep working.
 */
export function loadAuthSecret(file: string): string {
  if (!existsSync(file)) {
    writeFileSync(file, `${randomBytes(32).toString("base64url")}\n`, { mode: 0o600, flag: "wx" });
  }
  chmodSync(file, 0o600);
  const secret = readFileSync(file, "utf8").trim();
  if (secret.length < 32) throw new Error(`${file} holds no usable secret; delete it to have a new one generated.`);
  return secret;
}

/** `Authorization: Bearer <key>`: the key, or null for another scheme or a malformed header. */
export function bearerKey(header: string): string | null {
  return /^Bearer +([^\s]+) *$/i.exec(header)?.[1] ?? null;
}

/** The path of `startDeviceAuth`, whose requests get the token's earlier use (`Principal.previousUse`). */
const START_DEVICE_AUTH_PATH = getOperation("startDeviceAuth").path;

/**
 * The resolver of the TCP port: an `Authorization` header is an agent token and nothing else (a bad one is no
 * credential, whatever cookie comes with it); otherwise the owner's session cookie, if any.
 */
export function authResolver(auth: Auth, db: Database): PrincipalResolver {
  const cookieName = `${COOKIE_PREFIX}.session_token`;
  return async (request, client) => {
    const headers = client?.headers ?? request.headers;
    const authorization = headers.get("authorization");
    if (authorization !== null) {
      const key = bearerKey(authorization);
      // Only the start of a sign-in through the browser needs the token's use from before the request.
      // Trailing slashes aside, so the check never matches less than the route does.
      const path = new URL(request.url).pathname.replace(/\/+$/, "");
      const previousUse = request.method === "POST" && path === START_DEVICE_AUTH_PATH;
      return key === null ? null : verifyBearer(auth, db, key, client?.ip ?? null, { previousUse });
    }
    if (!headers.get("cookie")?.includes(cookieName)) return null;
    const { headers: answer, response } = await auth.api.getSession({ headers, returnHeaders: true });
    if (response === null) return null;
    const setCookies = answer.getSetCookie();
    const principal: Principal = {
      kind: "session",
      owner: OWNER,
      scopes: SESSION_SCOPES,
      credential: { kind: "session", id: response.session.id },
      ...(setCookies.length > 0 ? { setCookies } : {}),
    };
    return principal;
  };
}

/** Whether a tracked WebSocket's credential still holds: its session or API key exists, is enabled and unexpired. */
export function credentialCheck(db: Database, now: () => Date): CredentialCheck {
  return (credential) => {
    if (credential.kind === "session") {
      const row = db.select({ expiresAt: session.expiresAt }).from(session).where(eq(session.id, credential.id)).get();
      return row !== undefined && row.expiresAt > now();
    }
    const row = db
      .select({ enabled: apikey.enabled, expiresAt: apikey.expiresAt })
      .from(apikey)
      .where(eq(apikey.id, credential.id))
      .get();
    return row !== undefined && row.enabled !== false && (row.expiresAt === null || row.expiresAt > now());
  };
}

/** The answer when no owner account exists yet. */
export function noOwnerError(): BoardyardError {
  return new BoardyardError("not_found", {
    message: "No owner account exists yet.",
    hint: "Create it with POST /api/v1/first-run (docs/features/auth-user.md, First run); a password reset needs an account.",
  });
}

/**
 * Sets the owner's password (Better Auth's scrypt hash in the `credential` account) and deletes every session, in
 * one transaction. Works on the server's database directly, so `boardyard admin reset-password` can run it while
 * the server is down (plan KTD23). The caller closes the sessions' WebSockets when the server runs.
 */
export async function resetOwnerPassword(
  db: Database,
  password: string,
  now: Date,
): Promise<{ email: string; sessionsEnded: number }> {
  const owner = db.select({ id: user.id, email: user.email }).from(user).get();
  if (owner === undefined) throw noOwnerError();
  const hash = await hashPassword(password);
  return db.transaction((tx) => {
    const credential = and(eq(account.userId, owner.id), eq(account.providerId, "credential"));
    const updated = tx.update(account).set({ password: hash, updatedAt: now }).where(credential).run();
    if (updated.changes === 0) {
      tx.insert(account)
        .values({
          id: randomBytes(16).toString("hex"),
          accountId: owner.id,
          providerId: "credential",
          userId: owner.id,
          password: hash,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    const ended = tx.delete(session).where(eq(session.userId, owner.id)).run();
    return { email: owner.email, sessionsEnded: ended.changes };
  });
}
