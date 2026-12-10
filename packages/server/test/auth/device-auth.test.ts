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
import { DEVICE_AUTH_LIMITS, normalizeUserCode, suggestedName } from "../../src/auth/device-auth.ts";
import { AUTH_ENDED_CLOSE } from "../../src/auth/ws-registry.ts";
import { FakeClock } from "../../src/clock.ts";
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

  it("creates nothing for an approval whose request expired before its poll", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    const cookie = await firstRun(server);
    const { deviceCode, userCode } = await start(server);
    await decided(server, cookie, "approve", { userCode, name: "by-laptop" });
    clock.advance(600_000);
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
    expect(started.replaces).toEqual({ name: "by-laptop", activeLeases: [leaseId] });
    const request = await decided(server, cookie, "lookup", { userCode: started.userCode });
    expect(request).toMatchObject({ suggestedName: "by-laptop", replaces: { name: "by-laptop" } });
    expect(
      errorOf(await owner(server, cookie, "approve", { userCode: started.userCode, name: "other" })),
    ).toMatchObject({
      code: "invalid_request",
      message: "This sign-in replaces the token by-laptop, so the new token keeps that name.",
    });
    await decided(server, cookie, "approve", { userCode: started.userCode, name: "by-laptop" });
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
