import { describe, expect, it } from "vitest";
import { SESSION_EXPIRES_IN_S } from "../../src/auth/better-auth.ts";
import { AUTH_ENDED_CLOSE } from "../../src/auth/ws-registry.ts";
import { session } from "../../src/db/schema.ts";
import {
  authServer,
  call,
  closed,
  errorOf,
  firstRun,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  openEvents,
  originOf,
  sessionCookie,
  setCookies,
} from "./helpers.ts";

const SIGN_IN = "/api/v1/auth/sign-in/email";

describe("sign-in", () => {
  it("signs the owner in with email and password, with an HttpOnly, SameSite=Lax cookie and no token in the body", async () => {
    const { server } = await authServer();
    await firstRun(server);
    const answer = await call(server, SIGN_IN, {
      method: "POST",
      origin: "same",
      body: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ user: { email: OWNER_EMAIL } });
    expect((answer.body as Record<string, unknown>).token).toBeUndefined();
    const cookie = setCookies(answer).find((each) => each.startsWith("boardyard.session_token="));
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).not.toMatch(/Secure/i);
    expect((await call(server, "/api/v1/status", { cookie: sessionCookie(answer) })).status).toBe(200);
  });

  it("answers a wrong password unauthorized in the shared error format", async () => {
    const { server } = await authServer();
    await firstRun(server);
    const answer = await call(server, SIGN_IN, {
      method: "POST",
      origin: "same",
      body: { email: OWNER_EMAIL, password: "wrong password" },
    });
    expect(answer.status).toBe(401);
    expect(errorOf(answer)).toMatchObject({
      code: "unauthorized",
      message: "Invalid email or password",
      hint: "Check the email and password; boardyard admin reset-password sets a new password on the server.",
    });
    expect(setCookies(answer)).toEqual([]);
  });

  it("refuses the sixth failed sign-in in a minute from one address, whatever X-Forwarded-For says", async () => {
    const { server } = await authServer();
    await firstRun(server);
    const attempt = (i: number, password = "wrong password") =>
      call(server, SIGN_IN, {
        method: "POST",
        origin: "same",
        headers: { "x-forwarded-for": `203.0.113.${i}` },
        body: { email: OWNER_EMAIL, password },
      });
    for (let i = 1; i <= 5; i++) expect((await attempt(i)).status).toBe(401);
    const sixth = await attempt(6);
    expect(sixth.status).toBe(429);
    expect(errorOf(sixth)).toMatchObject({ code: "rate_limited", retryable: true });
    expect(errorOf(sixth).message).toMatch(/^Too many sign-in attempts from 127\.0\.0\.1; try again in \d+ s\.$/);
    expect(Number(sixth.headers["retry-after"])).toBeGreaterThan(0);
    // The right password does not get through either until the minute is over.
    expect((await attempt(7, OWNER_PASSWORD)).status).toBe(429);
  });

  it("frees the slot of a successful sign-in, and waits before answering a failure", async () => {
    const { server } = await authServer({ loginLimit: { failureDelayMs: 300 } });
    await firstRun(server);
    for (let i = 0; i < 7; i++) {
      const ok = await call(server, SIGN_IN, {
        method: "POST",
        origin: "same",
        body: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
      });
      expect(ok.status).toBe(200);
    }
    const started = Date.now();
    const failed = await call(server, SIGN_IN, {
      method: "POST",
      origin: "same",
      body: { email: OWNER_EMAIL, password: "wrong password" },
    });
    expect(failed.status).toBe(401);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
  });

  it("counts by the forwarded address behind a trusted proxy, and adds Secure behind TLS", async () => {
    const { server } = await authServer({ env: { BOARDYARD_TRUSTED_PROXY: "127.0.0.1" } });
    await firstRun(server);
    const attempt = (client: string, password = "wrong password") =>
      call(server, SIGN_IN, {
        method: "POST",
        origin: "same",
        headers: { "x-forwarded-for": client, "x-forwarded-proto": "https" },
        body: { email: OWNER_EMAIL, password },
      });
    for (let i = 0; i < 5; i++) expect((await attempt("198.51.100.1")).status).toBe(401);
    expect((await attempt("198.51.100.1")).status).toBe(429);
    const other = await attempt("198.51.100.2", OWNER_PASSWORD);
    expect(other.status).toBe(200);
    const cookie = setCookies(other).find((each) => each.startsWith("boardyard.session_token="));
    expect(cookie).toMatch(/; Secure$/);
  });

  it("keeps Secure on a session cookie Better Auth extends behind a TLS proxy", async () => {
    const { server } = await authServer({ env: { BOARDYARD_TRUSTED_PROXY: "127.0.0.1" } });
    const cookie = await firstRun(server);
    // A session last extended more than a day ago (Better Auth's updateAge): the next use extends it.
    const day = 24 * 60 * 60 * 1000;
    server.repo.db
      .update(session)
      .set({ expiresAt: new Date(Date.now() + SESSION_EXPIRES_IN_S * 1000 - day - 60_000) })
      .run();
    const answer = await call(server, "/api/v1/boards", {
      cookie,
      headers: { "x-forwarded-for": "198.51.100.7", "x-forwarded-proto": "https" },
    });
    expect(answer.status).toBe(200);
    const extended = setCookies(answer).find((each) => each.startsWith("boardyard.session_token="));
    expect(extended, JSON.stringify(answer.headers)).toBeDefined();
    expect(extended).toMatch(/; Secure$/);
  });

  it("needs a same-origin Origin", async () => {
    const { server } = await authServer();
    await firstRun(server);
    const body = { email: OWNER_EMAIL, password: OWNER_PASSWORD };
    expect((await call(server, SIGN_IN, { method: "POST", body })).status).toBe(403);
    expect((await call(server, SIGN_IN, { method: "POST", origin: "http://evil.example", body })).status).toBe(403);
  });
});

describe("the owner's session", () => {
  it("needs a same-origin Origin on every mutation (CSRF protection), not on reads", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const patch = (origin?: string) =>
      call(server, "/api/v1/settings", {
        method: "PATCH",
        cookie,
        body: { ticketTtl: 120 },
        ...(origin === undefined ? {} : { origin }),
      });
    const missing = await patch();
    expect(missing.status).toBe(403);
    expect(errorOf(missing).message).toBe("This request needs an Origin header naming this server (CSRF protection).");
    expect((await patch("http://evil.example")).status).toBe(403);
    expect((await patch(originOf(server))).status).toBe(200);
    expect((await call(server, "/api/v1/settings", { cookie })).status).toBe(200);
  });

  it("signs out: the cookie stops working and the session's WebSockets close with the auth-ended frame", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const socket = await openEvents(server, { cookie, origin: originOf(server) });
    const ended = closed(socket);
    const out = await call(server, "/api/v1/auth/sign-out", { method: "POST", cookie, origin: "same" });
    expect(out.status).toBe(200);
    expect(await ended).toEqual({ code: AUTH_ENDED_CLOSE.code, reason: AUTH_ENDED_CLOSE.reason });
    const after = await call(server, "/api/v1/status", { cookie });
    expect(after.status).toBe(401);
    expect(errorOf(after).code).toBe("unauthorized");
  });
});
