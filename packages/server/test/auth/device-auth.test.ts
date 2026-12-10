import {
  DeviceAuthPollSchema,
  DeviceAuthRequestSchema,
  DeviceAuthStartedSchema,
  LeaseSchema,
  ResetPasswordResultSchema,
  TokenListSchema,
} from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { adminRequest } from "../../src/admin/cli.ts";
import { authResolver } from "../../src/auth/better-auth.ts";
import { DEVICE_AUTH_LIMITS, DeviceAuthService, normalizeUserCode, suggestedName } from "../../src/auth/device-auth.ts";
import { REPLACING_PREFIX, type TokenService } from "../../src/auth/tokens.ts";
import { AUTH_ENDED_CLOSE } from "../../src/auth/ws-registry.ts";
import { FakeClock } from "../../src/clock.ts";
import { apikey } from "../../src/db/schema.ts";
import type { RunningServer } from "../../src/main.ts";
import { insertBoard } from "../helpers.ts";
import { authServer, type CallOptions, call, closed, createToken, errorOf, firstRun, openEvents } from "./helpers.ts";

const CLIENT = { hostname: "Laptop.local", version: "0.3.0", platform: "darwin" };

/** `POST /api/v1/device-auth` as `by login` sends it: no Origin, maybe a Bearer token. */
async function start(server: RunningServer, options: CallOptions = {}) {
  const answer = await call(server, "/api/v1/device-auth", { method: "POST", body: { client: CLIENT }, ...options });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  expect(answer.headers["cache-control"]).toBe("no-store");
  return DeviceAuthStartedSchema.parse(answer.body);
}

const poll = (server: RunningServer, deviceCode: string) =>
  call(server, "/api/v1/device-auth/token", { method: "POST", body: { deviceCode } });

async function polled(server: RunningServer, deviceCode: string) {
  const answer = await poll(server, deviceCode);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return DeviceAuthPollSchema.parse(answer.body);
}

/** An owner route of the sign-in, with the owner's session. */
const owner = (server: RunningServer, cookie: string, action: string, body: Record<string, unknown>) =>
  call(server, `/api/v1/device-auth/${action}`, { method: "POST", origin: "same", cookie, body });

async function decided(server: RunningServer, cookie: string, action: string, body: Record<string, unknown>) {
  const answer = await owner(server, cookie, action, body);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return DeviceAuthRequestSchema.parse(answer.body);
}

describe("sign-in of by through the browser", () => {
  it("hands the token over on the first poll after the approval, and again on a repeat within a minute", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    const cookie = await firstRun(server);
    const started = await start(server);
    expect(started).toMatchObject({
      userCode: expect.stringMatching(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/),
      verificationPath: "/authorize",
      expiresIn: 600,
      interval: 5,
      replaces: null,
    });
    expect(started.deviceCode).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect(await polled(server, started.deviceCode)).toEqual({ status: "pending" });
    const request = await decided(server, cookie, "lookup", {
      userCode: started.userCode.toLowerCase().replace("-", ""),
    });
    expect(request).toEqual({
      userCode: started.userCode,
      state: "pending",
      client: CLIENT,
      ip: "127.0.0.1",
      forwardedIgnored: false,
      startedAt: clock.now().toISOString(),
      expiresAt: new Date(clock.now().getTime() + 600_000).toISOString(),
      suggestedName: "by-laptop",
      replaces: null,
    });

    clock.advance(5000);
    expect((await decided(server, cookie, "approve", { userCode: started.userCode, name: "by-laptop" })).state).toBe(
      "approved",
    );
    const approved = await polled(server, started.deviceCode);
    expect(approved).toEqual({
      status: "approved",
      key: expect.stringMatching(/^by_/),
      name: "by-laptop",
      expiresAt: null,
      replaced: null,
    });
    const key = (approved as { key: string }).key;
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(200);

    // The answer got lost: the repeat gets the same token, and no second one is made.
    expect(await polled(server, started.deviceCode)).toEqual(approved);
    clock.advance(DEVICE_AUTH_LIMITS.reissueMs);
    expect(errorOf(await poll(server, started.deviceCode))).toMatchObject({
      code: "not_found",
      message: "This sign-in request's token was handed over already.",
    });
    const tokens = TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens;
    expect(tokens.map((each) => each.name)).toEqual(["by-laptop"]);
  });

  it("answers slow_down to a poll that comes too soon, and remembers the longer interval", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    await firstRun(server);
    const { deviceCode } = await start(server);
    expect(await polled(server, deviceCode)).toEqual({ status: "pending" });
    // Within a second of the interval is on time.
    clock.advance(4000);
    expect(await polled(server, deviceCode)).toEqual({ status: "pending" });
    clock.advance(3000);
    expect(await polled(server, deviceCode)).toEqual({ status: "slow_down", interval: 10 });
    clock.advance(5000);
    expect(await polled(server, deviceCode)).toEqual({ status: "slow_down", interval: 15 });
    clock.advance(15_000);
    expect(await polled(server, deviceCode)).toEqual({ status: "pending" });
  });

  it("answers denied, and expired after 10 minutes, then forgets the request", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    const cookie = await firstRun(server);
    const denied = await start(server);
    const late = await start(server);
    expect((await decided(server, cookie, "deny", { userCode: denied.userCode })).state).toBe("denied");
    // A repeated denial after a lost answer is answered again.
    expect((await decided(server, cookie, "deny", { userCode: denied.userCode })).state).toBe("denied");
    expect(await polled(server, denied.deviceCode)).toEqual({ status: "denied" });
    expect(errorOf(await owner(server, cookie, "approve", { userCode: denied.userCode, name: "x" }))).toMatchObject({
      code: "invalid_request",
      message: "This sign-in request was denied already.",
      reason: "decided",
    });

    clock.advance(600_000);
    expect(await polled(server, late.deviceCode)).toEqual({ status: "expired" });
    expect((await decided(server, cookie, "lookup", { userCode: late.userCode })).state).toBe("expired");
    expect(errorOf(await owner(server, cookie, "approve", { userCode: late.userCode, name: "x" }))).toMatchObject({
      code: "invalid_request",
      reason: "expired",
    });
    clock.advance(DEVICE_AUTH_LIMITS.keptAfterExpiryMs);
    expect(errorOf(await poll(server, late.deviceCode))).toMatchObject({
      code: "not_found",
      hint: "Run by login again.",
    });
    expect(errorOf(await poll(server, "not-a-code"))).toMatchObject({ code: "not_found" });
  });

  it("creates nothing for an approval that no poll collects before the request expires", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    const cookie = await firstRun(server);
    const { deviceCode, userCode } = await start(server);
    await decided(server, cookie, "approve", { userCode, name: "by-laptop" });
    // Past the expiry and the one interval an approval is given to reach its poll.
    clock.advance(600_000 + 5000 + DEVICE_AUTH_LIMITS.pollLeewayMs);
    expect(await polled(server, deviceCode)).toEqual({ status: "expired" });
    expect(TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens).toEqual([]);
  });

  it("refuses a name another token has when the owner approves, and keeps the request open", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    await createToken(server, cookie, "by-laptop");
    const { userCode, deviceCode } = await start(server);
    expect(errorOf(await owner(server, cookie, "approve", { userCode, name: "by-laptop" }))).toMatchObject({
      code: "invalid_request",
      message: "A token named by-laptop exists already; token names are unique.",
    });
    await decided(server, cookie, "approve", { userCode, name: "by-laptop-2" });
    expect(await polled(server, deviceCode)).toMatchObject({ status: "approved", name: "by-laptop-2" });
  });

  it("answers sign_in_failed when another token took the approved name before the poll", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const { userCode, deviceCode } = await start(server);
    await decided(server, cookie, "approve", { userCode, name: "by-laptop" });
    await createToken(server, cookie, "by-laptop");
    const failed = await poll(server, deviceCode);
    expect(failed.status).toBe(409);
    expect(errorOf(failed)).toMatchObject({
      code: "sign_in_failed",
      reason: "name_taken",
      message: "The farm approved the sign-in but could not create the token: another token is named by-laptop now.",
    });
    expect(TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens).toHaveLength(1);
  });

  it("replaces the token the request was sent with: the new key keeps its name and leases", async () => {
    const { server } = await authServer();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const old = await createToken(server, cookie, "by-laptop");
    const granted = await call(server, "/api/v1/leases", {
      method: "POST",
      token: old,
      body: { selector: { chip: "esp32c6" } },
    });
    expect(granted.status).toBe(201);
    const leaseId = LeaseSchema.parse((granted.body as { lease: unknown }).lease).id;
    const socket = await openEvents(server, { authorization: `Bearer ${old}` });
    const socketClosed = closed(socket);
    const oldId = TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens[0]?.id;

    const started = await start(server, { token: old });
    expect(started.replaces).toEqual({
      name: "by-laptop",
      activeLeases: [leaseId],
      expiresAt: null,
      lastUsedAt: expect.any(String),
      lastIp: "127.0.0.1",
    });
    const request = await decided(server, cookie, "lookup", { userCode: started.userCode });
    expect(request).toMatchObject({ suggestedName: "by-laptop", replaces: { name: "by-laptop", lastIp: "127.0.0.1" } });
    expect(
      errorOf(await owner(server, cookie, "approve", { userCode: started.userCode, name: "other" })),
    ).toMatchObject({
      code: "invalid_request",
      message: "This sign-in replaces the token by-laptop, so the new token keeps that name.",
    });
    // No name: the replaced token's.
    await decided(server, cookie, "approve", { userCode: started.userCode });
    // A repeat under the same name is answered again.
    expect((await decided(server, cookie, "approve", { userCode: started.userCode, name: "by-laptop" })).state).toBe(
      "approved",
    );
    // The old key works until the new one is handed over.
    expect((await call(server, "/api/v1/boards", { token: old })).status).toBe(200);

    const approved = await polled(server, started.deviceCode);
    expect(approved).toMatchObject({
      status: "approved",
      name: "by-laptop",
      replaced: { name: "by-laptop", activeLeases: [leaseId] },
    });
    const key = (approved as { key: string }).key;
    expect(key).not.toBe(old);
    expect((await call(server, "/api/v1/boards", { token: old })).status).toBe(401);
    expect(await socketClosed).toMatchObject({ code: AUTH_ENDED_CLOSE.code });
    expect(server.engine.getLease(leaseId)?.ended).toBeNull();
    expect((await call(server, `/api/v1/leases/${leaseId}`, { token: key })).status).toBe(200);
    const tokens = TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens;
    expect(tokens).toEqual([expect.objectContaining({ name: "by-laptop", activeLeases: [leaseId] })]);
    expect(
      errorOf(await call(server, `/api/v1/tokens/${oldId}`, { method: "DELETE", origin: "same", cookie })),
    ).toMatchObject({
      code: "not_found",
      message: `Token ${oldId} was replaced by a new sign-in of by; its leases belong to the new token.`,
    });
  });

  it("creates a new token with the name when the token to replace was revoked in the meantime", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const old = await createToken(server, cookie, "by-laptop");
    const started = await start(server, { token: old });
    await decided(server, cookie, "approve", { userCode: started.userCode, name: "by-laptop" });
    const id = TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens[0]?.id;
    expect((await call(server, `/api/v1/tokens/${id}`, { method: "DELETE", origin: "same", cookie })).status).toBe(200);
    expect(await polled(server, started.deviceCode)).toMatchObject({
      status: "approved",
      name: "by-laptop",
      replaced: null,
    });
  });

  it("needs no Origin from by, refuses a foreign one, and keeps the owner routes to the owner", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const foreign = await call(server, "/api/v1/device-auth", {
      method: "POST",
      origin: "http://evil.example",
      body: { client: CLIENT },
    });
    expect(errorOf(foreign)).toMatchObject({ code: "forbidden" });
    const { userCode } = await start(server);
    expect(
      errorOf(await call(server, "/api/v1/device-auth/lookup", { method: "POST", body: { userCode } })),
    ).toMatchObject({ code: "unauthorized" });
    const agent = await createToken(server, cookie);
    const byAgent = await call(server, "/api/v1/device-auth/approve", {
      method: "POST",
      token: agent,
      body: { userCode, name: "x" },
    });
    expect(errorOf(byAgent)).toMatchObject({ code: "forbidden" });
    const noOrigin = await call(server, "/api/v1/device-auth/approve", {
      method: "POST",
      cookie,
      body: { userCode, name: "x" },
    });
    expect(errorOf(noOrigin)).toMatchObject({ code: "forbidden" });
  });

  it("shows the socket's address, and says when proxy headers from it were ignored", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const { userCode } = await start(server, { headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(await decided(server, cookie, "lookup", { userCode })).toMatchObject({
      ip: "127.0.0.1",
      forwardedIgnored: true,
    });
  });

  it("limits waiting requests per address and wrong codes per minute", async () => {
    const { server } = await authServer({ lookupLimit: { failureDelayMs: 0 } });
    const cookie = await firstRun(server);
    for (let i = 0; i < DEVICE_AUTH_LIMITS.pendingPerAddress; i++) await start(server);
    const sixth = await call(server, "/api/v1/device-auth", { method: "POST", body: { client: CLIENT } });
    expect(sixth.status).toBe(429);
    expect(errorOf(sixth).message).toBe("5 sign-in requests from 127.0.0.1 are already waiting for the owner.");

    for (let i = 0; i < 5; i++) {
      expect(errorOf(await owner(server, cookie, "lookup", { userCode: "BBBB-BBBB" })).code).toBe("not_found");
    }
    const limited = await owner(server, cookie, "lookup", { userCode: "BBBB-BBBB" });
    expect(errorOf(limited)).toMatchObject({ code: "rate_limited" });
    expect(errorOf(limited).message).toMatch(/^Too many wrong codes from 127\.0\.0\.1; try again in \d+ s\.$/);
  });

  it("forgets waiting requests when the owner's password is reset", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const { userCode, deviceCode } = await start(server);
    await decided(server, cookie, "approve", { userCode, name: "by-laptop" });
    await adminRequest(server.adminSocket, "POST", "/api/v1/admin/reset-password", ResetPasswordResultSchema, {
      password: "another good password",
    });
    expect(errorOf(await poll(server, deviceCode))).toMatchObject({ code: "not_found" });
  });
});

describe("sign-in of by through the browser: edges", () => {
  it("keeps the replaced token's expiry unless the approval sets another or none", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    const cookie = await firstRun(server);
    const expiresAt = new Date(clock.now().getTime() + 30 * 86_400_000).toISOString();
    const created = await call(server, "/api/v1/tokens", {
      method: "POST",
      origin: "same",
      cookie,
      body: { name: "by-laptop", expiresAt },
    });
    const old = (created.body as { key: string }).key;

    const kept = await start(server, { token: old });
    expect(kept.replaces?.expiresAt).toBe(expiresAt);
    await decided(server, cookie, "approve", { userCode: kept.userCode });
    const first = await polled(server, kept.deviceCode);
    expect(first).toMatchObject({ status: "approved", expiresAt });

    const dropped = await start(server, { token: (first as { key: string }).key });
    await decided(server, cookie, "approve", { userCode: dropped.userCode, expiresAt: null });
    expect(await polled(server, dropped.deviceCode)).toMatchObject({ status: "approved", expiresAt: null });
  });

  it("shows where the replaced token was used before the sign-in, not the sign-in's own start", async () => {
    // Behind a trusted proxy, so each request can come from another address.
    const { server } = await authServer({ env: { BOARDYARD_TRUSTED_PROXY: "127.0.0.1" } });
    const cookie = await firstRun(server);
    const old = await createToken(server, cookie, "by-laptop");
    const used = await call(server, "/api/v1/boards", { token: old, headers: { "x-forwarded-for": "192.168.1.20" } });
    expect(used.status).toBe(200);
    const before = TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens[0];
    expect(before).toMatchObject({ lastIp: "192.168.1.20" });

    const started = await start(server, { token: old, headers: { "x-forwarded-for": "192.168.1.30" } });
    expect(started.replaces).toMatchObject({ lastIp: "192.168.1.20", lastUsedAt: before?.lastUsedAt });
    const request = await decided(server, cookie, "lookup", { userCode: started.userCode });
    expect(request).toMatchObject({
      ip: "192.168.1.30",
      replaces: { lastIp: "192.168.1.20", lastUsedAt: before?.lastUsedAt },
    });
    // The start itself was stamped on the token, as every use is.
    const after = TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens[0];
    expect(after).toMatchObject({ lastIp: "192.168.1.30" });
  });

  it("reads a token's earlier use for the start of a sign-in only", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const key = await createToken(server, cookie, "by-laptop");
    const request = (path: string, method = "GET") =>
      new Request(`http://127.0.0.1${path}`, { method, headers: { authorization: `Bearer ${key}` } });
    const resolve = authResolver(server.auth, server.repo.db);
    expect(await resolve(request("/api/v1/boards"))).not.toHaveProperty("previousUse");
    for (const path of ["/api/v1/device-auth", "/api/v1/device-auth/"]) {
      expect(await resolve(request(path, "POST")), path).toMatchObject({
        previousUse: { at: expect.any(Date), ip: null },
      });
    }
  });

  it("makes no token once the approved expiry has passed, and says so once", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    const cookie = await firstRun(server);
    const expiresAt = new Date(clock.now().getTime() + 5 * 60_000).toISOString();
    const created = await call(server, "/api/v1/tokens", {
      method: "POST",
      origin: "same",
      cookie,
      body: { name: "by-laptop", expiresAt },
    });
    const started = await start(server, { token: (created.body as { key: string }).key });
    await decided(server, cookie, "approve", { userCode: started.userCode });
    clock.advance(6 * 60_000);
    const failed = await poll(server, started.deviceCode);
    expect(failed.status).toBe(409);
    expect(errorOf(failed)).toMatchObject({
      code: "sign_in_failed",
      reason: "expiry_passed",
      message: `The farm approved the sign-in but could not create the token: the token was to stop working at ${new Date(expiresAt).toISOString()}, which has passed.`,
    });
    expect(await polled(server, started.deviceCode)).toEqual({ status: "expired" });
    expect(TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens).toEqual([]);
  });

  it("refuses a repeated approval with another expiry", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const { userCode } = await start(server);
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    await decided(server, cookie, "approve", { userCode, name: "by-laptop", expiresAt });
    expect((await decided(server, cookie, "approve", { userCode, name: "by-laptop", expiresAt })).state).toBe(
      "approved",
    );
    // For a new token, no expiry given means none, like null: another decision than the first.
    for (const other of [{}, { expiresAt: null }]) {
      expect(errorOf(await owner(server, cookie, "approve", { userCode, name: "by-laptop", ...other }))).toMatchObject({
        reason: "decided",
      });
    }
  });

  it("answers a repeated replacing approval without an expiry as the first, which kept the old one", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const created = await call(server, "/api/v1/tokens", {
      method: "POST",
      origin: "same",
      cookie,
      body: { name: "by-laptop", expiresAt },
    });
    const { userCode } = await start(server, { token: (created.body as { key: string }).key });
    await decided(server, cookie, "approve", { userCode });
    expect((await decided(server, cookie, "approve", { userCode })).state).toBe("approved");
    // The old token's expiry, kept, is another decision than the same date given.
    expect(errorOf(await owner(server, cookie, "approve", { userCode, expiresAt }))).toMatchObject({
      reason: "decided",
    });

    const other = await start(server, { token: (created.body as { key: string }).key });
    await decided(server, cookie, "approve", { userCode: other.userCode, expiresAt });
    expect(errorOf(await owner(server, cookie, "approve", { userCode: other.userCode }))).toMatchObject({
      reason: "decided",
    });
  });

  it("needs a name for a new token", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const { userCode } = await start(server);
    expect(errorOf(await owner(server, cookie, "approve", { userCode }))).toMatchObject({
      code: "invalid_request",
      message: "Give the new token a name.",
      details: { field: "name" },
    });
    // The other decision is refused once one is made.
    await decided(server, cookie, "approve", { userCode, name: "by-laptop" });
    expect(errorOf(await owner(server, cookie, "approve", { userCode, name: "other" }))).toMatchObject({
      reason: "decided",
      message: "This sign-in request was approved already.",
    });
    expect(errorOf(await owner(server, cookie, "deny", { userCode }))).toMatchObject({ reason: "decided" });
  });

  it("lets an approval given in the last seconds reach the poll after it", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    const cookie = await firstRun(server);
    const { userCode, deviceCode } = await start(server);
    expect(await polled(server, deviceCode)).toEqual({ status: "pending" });
    clock.advance(598_000);
    await decided(server, cookie, "approve", { userCode, name: "by-laptop" });
    clock.advance(5000);
    expect(await polled(server, deviceCode)).toMatchObject({ status: "approved", name: "by-laptop" });
  });

  it("makes one token for two polls that arrive together after the approval", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const { userCode, deviceCode } = await start(server);
    await decided(server, cookie, "approve", { userCode, name: "by-laptop" });
    const [a, b] = await Promise.all([polled(server, deviceCode), polled(server, deviceCode)]);
    expect(a).toEqual(b);
    expect(TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens).toHaveLength(1);
  });

  it("forgets waiting requests when a backup is imported", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const { userCode, deviceCode } = await start(server);
    await decided(server, cookie, "approve", { userCode, name: "by-laptop" });
    const backup = (await call(server, "/api/v1/backup", { cookie })).body;
    const imported = await call(server, "/api/v1/backup/import?mode=merge", {
      method: "POST",
      origin: "same",
      cookie,
      body: backup,
    });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(errorOf(await poll(server, deviceCode))).toMatchObject({ code: "not_found" });
  });

  it("deletes keys a replacement left under the temporary name at startup, and never lists them", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    await createToken(server, cookie, "by-laptop");
    server.repo.db
      .update(apikey)
      .set({ name: `${REPLACING_PREFIX}0123456789ab` })
      .run();
    expect(TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens).toEqual([]);
    server.tokens.stop();
    server.tokens.start();
    expect(server.repo.db.select().from(apikey).all()).toEqual([]);
  });
});

describe("the limits of sign-in requests", () => {
  /** A service on a fake clock whose token side is never reached. */
  const service = () => {
    const clock = new FakeClock();
    const tokens = { activeLeases: () => [], find: () => undefined } as unknown as TokenService;
    return { clock, auth: new DeviceAuthService({ clock, tokens }) };
  };
  const from = (ip: string) => ({ client: CLIENT, ip, forwardedIgnored: false, replaces: null });

  it("lets one address start ten a minute", () => {
    const { clock, auth } = service();
    // Five wait at once from one address; the others are denied as they come, so the start limit is what stops them.
    for (let i = 0; i < 10; i++) {
      const { userCode } = auth.start(from("192.168.1.7"));
      auth.deny(userCode);
    }
    expect(() => auth.start(from("192.168.1.7"))).toThrow(
      expect.objectContaining({
        code: "rate_limited",
        message: expect.stringMatching(/^Too many sign-in requests from 192\.168\.1\.7/),
      }),
    );
    expect(() => auth.start(from("192.168.1.8"))).not.toThrow();
    clock.advance(60_000);
    expect(() => auth.start(from("192.168.1.7"))).not.toThrow();
  });

  it("holds at most a hundred waiting requests from every address", () => {
    const { auth } = service();
    for (let i = 0; i < DEVICE_AUTH_LIMITS.pending; i++) auth.start(from(`10.0.${Math.floor(i / 5)}.${i % 5}`));
    expect(() => auth.start(from("10.1.0.1"))).toThrow(
      expect.objectContaining({
        code: "rate_limited",
        message: "100 sign-in requests are already waiting for the owner.",
      }),
    );
  });
});

describe("device-auth helpers", () => {
  it("suggests a token name from a host name", () => {
    expect(suggestedName("Laptop.local")).toBe("by-laptop");
    expect(suggestedName("MacBook Pro (2)")).toBe("by-macbook-pro-2");
    expect(suggestedName("")).toBe("by-client");
    expect(suggestedName("x".repeat(64))).toHaveLength(32);
  });

  it("reads a user code in any case, with or without its dash", () => {
    expect(normalizeUserCode("wdjb-mjht")).toBe("WDJBMJHT");
    expect(normalizeUserCode(" WDJB MJHT ")).toBe("WDJBMJHT");
  });
});
