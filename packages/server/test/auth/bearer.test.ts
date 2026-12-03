import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { credentialCheck } from "../../src/auth/better-auth.ts";
import { AUTH_ENDED_CLOSE } from "../../src/auth/ws-registry.ts";
import { apikey } from "../../src/db/schema.ts";
import { insertBoard } from "../helpers.ts";
import { authServer, call, closed, createToken, errorOf, firstRun, openEvents } from "./helpers.ts";

describe("agent tokens", () => {
  it("reach agent routes as Bearer; last use and the client address are recorded", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const key = await createToken(server, cookie, "laptop-claude");
    expect(key).toMatch(/^by_[A-Za-z]{64}$/);
    // Only the hash is stored.
    const row = server.repo.db.select().from(apikey).get();
    expect(row?.key).not.toBe(key);
    expect(row).toMatchObject({ name: "laptop-claude", lastRequest: null, lastIp: null, rateLimitEnabled: false });

    const boards = await call(server, "/api/v1/boards", { token: key });
    expect(boards.status).toBe(200);
    const used = server.repo.db.select().from(apikey).get();
    expect(used?.lastRequest).toBeInstanceOf(Date);
    expect(used?.lastIp).toBe("127.0.0.1");
  });

  it("owns the token's leases by its name", async () => {
    const { server } = await authServer();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const key = await createToken(server, await firstRun(server), "ci-runner");
    const lease = await call(server, "/api/v1/leases", {
      method: "POST",
      token: key,
      body: { selector: { chip: "esp32c6" } },
    });
    expect(lease.status, JSON.stringify(lease.body)).toBe(201);
    expect(lease.body).toMatchObject({ lease: { owner: { kind: "token", name: "ci-runner" } } });
  });

  it("answers a request without credentials 401 unauthorized in the spec's error format", async () => {
    const { server } = await authServer();
    const answer = await call(server, "/api/v1/boards");
    expect(answer.status).toBe(401);
    expect(answer.body).toEqual({
      error: {
        code: "unauthorized",
        message: "Authentication is required.",
        retryable: false,
        hint: "Pass a token with --token, BOARDYARD_TOKEN, or ~/.config/boardyard/config.toml.",
      },
    });
    const unknown = await call(server, "/api/v1/boards", { token: "by_unknown" });
    expect(unknown.status).toBe(401);
    expect(errorOf(unknown).message).toBe(
      "The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.",
    );
    // The plugin's own header is not read.
    const key = await createToken(server, await firstRun(server));
    expect((await call(server, "/api/v1/boards", { headers: { "x-api-key": key } })).status).toBe(401);
    expect((await call(server, "/api/v1/boards", { headers: { authorization: `Basic ${key}` } })).status).toBe(401);
  });

  it("serve three times the plugin's default per-key limit in a row: that limit is off", async () => {
    const { server } = await authServer();
    const key = await createToken(server, await firstRun(server));
    const statuses: number[] = [];
    // @better-auth/api-key allows 10 requests per key and day by default; 30 would be refused from the 11th on.
    for (let i = 0; i < 30; i++) statuses.push((await call(server, "/api/v1/boards", { token: key })).status);
    expect(statuses.filter((status) => status !== 200)).toEqual([]);
  });

  it("cannot be created over HTTP without the owner's session", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const owner = server.repo.db.select().from(apikey).all();
    expect(owner).toEqual([]);
    const create = (options: Parameters<typeof call>[2]) =>
      call(server, "/api/v1/tokens", { method: "POST", origin: "same", ...options });
    // No credentials at all, even naming the owner's user ID in the body (which the route refuses anyway).
    const userId = (
      server.repo.db
        .select()
        .from((await import("../../src/db/schema.ts")).user)
        .get() as { id: string }
    ).id;
    const anonymous = await create({ body: { name: "stolen", userId } });
    expect(anonymous.status).toBe(401);
    expect(errorOf(anonymous).code).toBe("unauthorized");
    // An agent token is not the owner.
    const key = await createToken(server, cookie, "agent");
    const byAgent = await create({ token: key, body: { name: "second" } });
    expect(byAgent.status).toBe(403);
    expect(errorOf(byAgent).code).toBe("forbidden");
    // A session without a same-origin Origin (CSRF).
    expect((await create({ cookie, origin: "http://evil.example", body: { name: "csrf" } })).status).toBe(403);
    expect(server.repo.db.select({ name: apikey.name }).from(apikey).all()).toEqual([{ name: "agent" }]);
  });

  it("refuses a second token with the same name, since a name owns its leases", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    await createToken(server, cookie, "laptop-claude");
    const again = await call(server, "/api/v1/tokens", {
      method: "POST",
      origin: "same",
      cookie,
      body: { name: "laptop-claude" },
    });
    expect(again.status).toBe(400);
    expect(errorOf(again)).toMatchObject({
      code: "invalid_request",
      message: "A token named laptop-claude exists already; token names are unique.",
    });
  });

  it("opens /events without an Origin, and the socket closes when the token stops being valid", async () => {
    const { server } = await authServer();
    const key = await createToken(server, await firstRun(server));
    const socket = await openEvents(server, { authorization: `Bearer ${key}` });
    const ended = closed(socket);
    const row = server.repo.db.select({ id: apikey.id }).from(apikey).get() as { id: string };
    expect(server.sockets.count({ kind: "token", id: row.id })).toBe(1);
    server.repo.db.update(apikey).set({ enabled: false }).where(eq(apikey.id, row.id)).run();
    await server.sockets.sweep(credentialCheck(server.repo.db, () => new Date()));
    expect(await ended).toEqual({ code: AUTH_ENDED_CLOSE.code, reason: AUTH_ENDED_CLOSE.reason });
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(401);
  });
});
