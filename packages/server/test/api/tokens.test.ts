import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  getOperation,
  isDoneAnswer,
  LeaseSchema,
  TokenCreatedSchema,
  TokenListSchema,
  TokenRevokedSchema,
  VersionResponseSchema,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { adminRequest } from "../../src/admin/cli.ts";
import { configCommand, serverAddresses } from "../../src/auth/tokens.ts";
import { AUTH_ENDED_CLOSE } from "../../src/auth/ws-registry.ts";
import { FakeClock } from "../../src/clock.ts";
import { apikey, ticket } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import type { RunningServer } from "../../src/main.ts";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import { authServer, type CallOptions, call, closed, errorOf, firstRun, openEvents } from "../auth/helpers.ts";
import { tempDir } from "../db/helpers.ts";
import { insertBoard } from "../helpers.ts";

const DAY_MS = 86_400_000;

/** `POST /api/v1/tokens` with the owner's session; the parsed answer. */
async function create(server: RunningServer, cookie: string, body: Record<string, unknown>) {
  const answer = await call(server, "/api/v1/tokens", { method: "POST", origin: "same", cookie, body });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return TokenCreatedSchema.parse(answer.body);
}

async function list(server: RunningServer, cookie: string) {
  const answer = await call(server, "/api/v1/tokens", { cookie });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return { tokens: TokenListSchema.parse(answer.body).tokens, text: JSON.stringify(answer.body) };
}

async function revoke(server: RunningServer, cookie: string, id: string) {
  const answer = await call(server, `/api/v1/tokens/${id}`, { method: "DELETE", origin: "same", cookie });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return TokenRevokedSchema.parse(answer.body);
}

/** `POST /api/v1/leases` for any ESP32-C6 with token `key`. */
function lease(server: RunningServer, key: string, idleTimeout?: number) {
  return call(server, "/api/v1/leases", {
    method: "POST",
    token: key,
    body: { selector: { chip: "esp32c6" }, ...(idleTimeout === undefined ? {} : { idleTimeout }) },
  });
}

/** Server options with one ESP32-C6 plugged in over native USB, as a farm sees it at each start. */
function fakeBoard() {
  const devices = FakeDeviceSource.uh720();
  devices.plug({ usbPath: "1-2.2", vid: "303a", pid: "1001", tty: "ttyACM0", serial: "7C:DF:A1:00:00:01" });
  const driver = new FakeDriver().answer("1-2.2", { chip: "esp32c6", mac: "7c:df:a1:00:00:01" });
  const transports = new FakeTransports();
  return {
    devices,
    drivers: [driver],
    openTransport: ((options, handlers) => transports.open(options, handlers)) as NonNullable<
      Parameters<typeof authServer>[0]
    >["openTransport"],
  };
}

describe("token management", () => {
  it("shows a new token once, with the command that saves it; the list never holds the token", async () => {
    const { server } = await authServer();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const expiresAt = new Date(Date.now() + 30 * DAY_MS).toISOString();
    const created = await create(server, cookie, { name: "laptop-claude", expiresAt });
    expect(created.key).toMatch(/^by_[A-Za-z]{64}$/);
    expect(created.token).toMatchObject({
      name: "laptop-claude",
      start: created.key.slice(0, 6),
      lastUsedAt: null,
      lastIp: null,
      expiresAt,
      activeLeases: [],
    });
    expect(created.servers[0]).toBe(created.configCommand.match(/'(http[^']+)'/)?.[1]);
    // The command saves the farm's ID with the token, so by knows the farm under its other addresses.
    const farm = VersionResponseSchema.parse((await call(server, "/api/version")).body).farm?.id;
    expect(farm).toMatch(/^farm_[A-Za-z0-9_-]{22}$/);
    expect(created.configCommand).toBe(configCommand(created.servers[0] as string, created.key, farm));

    const granted = await lease(server, created.key);
    expect(granted.status).toBe(201);
    const leaseId = LeaseSchema.parse((granted.body as { lease: unknown }).lease).id;
    const { tokens, text } = await list(server, cookie);
    expect(tokens).toEqual([
      {
        ...created.token,
        lastUsedAt: expect.any(String),
        lastIp: "127.0.0.1",
        activeLeases: [leaseId],
      },
    ]);
    expect(text).not.toContain(created.key);
    expect(text).not.toContain(created.key.slice(6));
    // Only the hash is stored.
    expect(server.repo.db.select({ key: apikey.key }).from(apikey).get()?.key).not.toBe(created.key);
  });

  it("refuses names that are taken or malformed, and expiries in the past or too far ahead", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    await create(server, cookie, { name: "ci" });
    const refused = async (body: Record<string, unknown>) => {
      const answer = await call(server, "/api/v1/tokens", { method: "POST", origin: "same", cookie, body });
      expect(answer.status, JSON.stringify(body)).toBe(400);
      return errorOf(answer);
    };
    expect(await refused({ name: "ci" })).toMatchObject({
      code: "invalid_request",
      message: "A token named ci exists already; token names are unique.",
      details: { field: "name" },
    });
    for (const name of ["", "-dash", "with space", "x".repeat(33), "ąę"]) {
      expect((await refused({ name })).details).toMatchObject({ target: "json" });
    }
    expect(await refused({ name: "old", expiresAt: "2020-01-01T00:00:00Z" })).toMatchObject({
      details: { field: "expiresAt" },
    });
    const far = new Date(Date.now() + 3700 * DAY_MS).toISOString();
    expect((await refused({ name: "far", expiresAt: far })).message).toBe(
      "expiresAt may be at most 3653 days ahead; leave it out for a token that does not expire.",
    );
    expect((await list(server, cookie)).tokens.map((each) => each.name)).toEqual(["ci"]);
  });

  it("refuses every token route to an agent token", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const { key, token } = await create(server, cookie, { name: "agent" });
    for (const [path, options] of [
      ["/api/v1/tokens", {}],
      ["/api/v1/tokens", { method: "POST", body: { name: "second" } }],
      [`/api/v1/tokens/${token.id}`, { method: "DELETE" }],
    ] as const) {
      const answer = await call(server, path, { ...(options as CallOptions), token: key });
      expect(answer.status, path).toBe(403);
      expect(errorOf(answer)).toMatchObject({ code: "forbidden", message: "This operation needs owner access." });
    }
    expect((await list(server, cookie)).tokens.map((each) => each.name)).toEqual(["agent"]);
    for (const id of ["listTokens", "createToken", "revokeToken"] as const)
      expect(getOperation(id).scope).toBe("owner");
  });

  it("ends a revoked token's leases revoked_by_user and its tickets, and frees its name", async () => {
    const { server } = await authServer();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const { key, token } = await create(server, cookie, { name: "laptop-claude" });
    const held = await lease(server, key);
    expect(held.status).toBe(201);
    const leaseId = (held.body as { lease: { id: string } }).lease.id;
    const queued = await lease(server, key);
    expect(queued.status).toBe(202);
    const ticketId = (queued.body as { ticket: { id: string } }).ticket.id;

    const revoked = await revoke(server, cookie, token.id);
    expect(revoked).toEqual({
      token: { ...token, lastUsedAt: expect.any(String), lastIp: "127.0.0.1", activeLeases: [leaseId] },
      endedLeases: [leaseId],
      cancelledTickets: [ticketId],
    });
    expect(server.engine.getLease(leaseId)?.ended).toMatchObject({
      reason: "revoked_by_user",
      detail: "token_revoked",
    });
    expect(server.repo.db.select().from(ticket).get()).toMatchObject({
      state: "cancelled",
      endReason: "token_revoked",
    });
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(401);
    expect((await list(server, cookie)).tokens).toEqual([]);

    // A repeated revocation (an answer lost on the way) is the registry's done answer, unlike an unknown ID.
    const again = await call(server, `/api/v1/tokens/${token.id}`, { method: "DELETE", origin: "same", cookie });
    expect(again.status).toBe(404);
    expect(errorOf(again)).toMatchObject({
      message: `Token ${token.id} has already been revoked.`,
      reason: "token_revoked",
    });
    expect(isDoneAnswer(getOperation("revokeToken"), errorOf(again))).toBe(true);
    const unknown = await call(server, "/api/v1/tokens/nope", { method: "DELETE", origin: "same", cookie });
    expect(errorOf(unknown).message).toBe("No token nope.");
    expect(isDoneAnswer(getOperation("revokeToken"), errorOf(unknown))).toBe(false);
    // The name is free again, and the new token holds nothing of the old one.
    expect((await create(server, cookie, { name: "laptop-claude" })).token.activeLeases).toEqual([]);
  });

  it("refuses a lease or ticket to a request authenticated just before its token was revoked", async () => {
    const { server } = await authServer();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const { token } = await create(server, cookie, { name: "slow-upload" });
    await revoke(server, cookie, token.id);
    // What the route would call once the body arrived, with the principal resolved before the revocation.
    expect(() =>
      server.engine.requestLease({ kind: "token", name: "slow-upload" }, { selector: { chip: "esp32c6" } }),
    ).toThrow(expect.objectContaining({ code: "unauthorized" }));
    expect(server.engine.listLeases(undefined)).toEqual([]);
    // The owner is not a token: its session still leases.
    expect(server.engine.requestLease({ kind: "owner", name: "owner" }, { selector: { chip: "esp32c6" } }).kind).toBe(
      "lease",
    );
  });

  it("keeps the key and the leases when ending them fails, closes the sockets anyway, and can be retried", async () => {
    const { server } = await authServer();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const { key, token } = await create(server, cookie, { name: "flaky" });
    const leaseId = ((await lease(server, key)).body as { lease: { id: string } }).lease.id;
    const socket = await openEvents(server, { authorization: `Bearer ${key}` });
    const socketClosed = closed(socket);
    const endOwner = server.engine.endOwner.bind(server.engine);
    vi.spyOn(server.engine, "endOwner").mockImplementationOnce((owner, by, first) =>
      endOwner(owner, by, (q) => {
        first?.(q);
        throw new Error("disk full");
      }),
    );
    const failed = await call(server, `/api/v1/tokens/${token.id}`, { method: "DELETE", origin: "same", cookie });
    expect(failed.status).toBe(500);
    expect(await socketClosed).toMatchObject({ code: AUTH_ENDED_CLOSE.code });
    expect(server.repo.db.select({ id: apikey.id }).from(apikey).get()?.id).toBe(token.id);
    expect(server.engine.getLease(leaseId)?.ended).toBeNull();
    expect((await revoke(server, cookie, token.id)).endedLeases).toEqual([leaseId]);
  });

  it("creates one token when two requests ask for the same name at once", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const answers = await Promise.all(
      [1, 2, 3].map(() =>
        call(server, "/api/v1/tokens", { method: "POST", origin: "same", cookie, body: { name: "twin" } }),
      ),
    );
    expect(answers.map((each) => each.status).sort()).toEqual([201, 400, 400]);
    for (const refused of answers.filter((each) => each.status === 400)) {
      expect(errorOf(refused).message).toBe("A token named twin exists already; token names are unique.");
    }
    expect((await list(server, cookie)).tokens.map((each) => each.name)).toEqual(["twin"]);
  });

  it("creates a token over the admin socket, naming no request origin among the servers", async () => {
    const { server } = await authServer();
    await firstRun(server);
    const created = await adminRequest(server.adminSocket, "POST", "/api/v1/tokens", TokenCreatedSchema, {
      name: "from-admin",
    });
    expect(created.token.name).toBe("from-admin");
    expect(created.servers).not.toContain(`http://127.0.0.1:${server.port}`);
    expect(created.servers.every((each) => each.endsWith(`:${server.port}`))).toBe(true);
    expect((await call(server, "/api/v1/boards", { token: created.key })).status).toBe(200);
  });

  it("closes an /events socket opened with a token as soon as it is revoked, without any lease", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const { key, token } = await create(server, cookie, { name: "watcher" });
    const socket = await openEvents(server, { authorization: `Bearer ${key}` });
    const ended = closed(socket);
    await revoke(server, cookie, token.id);
    expect(await ended).toEqual({ code: AUTH_ENDED_CLOSE.code, reason: AUTH_ENDED_CLOSE.reason });
  });

  it("closes the tunnel of a revoked token's lease with lease.ended, reason revoked_by_user", async () => {
    const { server } = await authServer(fakeBoard());
    await server.boards.settled();
    const cookie = await firstRun(server);
    const { key, token } = await create(server, cookie, { name: "attach" });
    const held = await lease(server, key);
    expect(held.status, JSON.stringify(held.body)).toBe(201);
    const { id, items } = (held.body as { lease: { id: string; items: { board: { id: string } }[] } }).lease;
    await server.recordings.readyPort(id, items[0]?.board.id as string);
    const tunnel = new WebSocket(`${server.url.replace(/^http/, "ws")}/api/v1/leases/${id}/tunnel`, {
      headers: { authorization: `Bearer ${key}` },
    });
    await once(tunnel, "open");
    const texts: string[] = [];
    tunnel.on("message", (data, binary) => {
      if (!binary) texts.push(data.toString());
    });
    const ended = closed(tunnel);
    await revoke(server, cookie, token.id);
    expect(await ended).toEqual({ code: 1000, reason: "revoked_by_user" });
    expect(texts.map((each) => JSON.parse(each))).toContainEqual({
      type: "lease.ended",
      leaseId: id,
      end: expect.objectContaining({ reason: "revoked_by_user", detail: "token_revoked" }),
    });
    expect(server.sockets.count({ kind: "token", id: token.id })).toBe(0);
  });

  it("ends an expired token's leases with detail token_expired, and its tickets and sockets", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const expiresAt = new Date(clock.now().getTime() + 5 * 60_000).toISOString();
    const { key, token } = await create(server, cookie, { name: "nightly", expiresAt });
    const { key: other } = await create(server, cookie, { name: "forever" });
    const held = await lease(server, key, 1800);
    const leaseId = (held.body as { lease: { id: string } }).lease.id;
    const queued = await lease(server, key);
    expect(queued.status).toBe(202);
    const ticketId = (queued.body as { ticket: { id: string } }).ticket.id;
    const socket = await openEvents(server, { authorization: `Bearer ${key}` });
    const socketClosed = closed(socket);

    // The ticket is kept alive by its heartbeat; nothing ends before the expiry.
    for (let elapsed = 0; elapsed < 5 * 60_000 - 30_000; elapsed += 30_000) {
      clock.advance(30_000);
      server.engine.heartbeatTicket({ kind: "token", name: "nightly" }, ticketId);
    }
    expect(server.engine.getLease(leaseId)?.ended).toBeNull();
    expect(server.repo.db.select().from(ticket).get()?.state).toBe("waiting");
    clock.advance(30_000);
    expect(server.engine.getLease(leaseId)?.ended).toMatchObject({
      reason: "revoked_by_user",
      detail: "token_expired",
    });
    expect(server.repo.db.select().from(ticket).get()).toMatchObject({
      state: "cancelled",
      endReason: "token_expired",
    });
    expect(await socketClosed).toMatchObject({ code: AUTH_ENDED_CLOSE.code });
    expect(
      server.repo.db
        .select({ id: apikey.id })
        .from(apikey)
        .all()
        .map((row) => row.id),
    ).not.toContain(token.id);
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(401);
    expect((await call(server, "/api/v1/boards", { token: other })).status).toBe(200);
  });

  it("leaves an expired token's leases to a new token that took its name before the schedule ran", async () => {
    const clock = new FakeClock(new Date());
    const { server } = await authServer({ clock });
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const expiresAt = new Date(clock.now().getTime() + 5 * 60_000).toISOString();
    const { key, token } = await create(server, cookie, { name: "ci" });
    expect(token.expiresAt).toBeNull();
    const old = await create(server, cookie, { name: "nightly", expiresAt });
    const leaseId = ((await lease(server, old.key, 1800)).body as { lease: { id: string } }).lease.id;
    // The plugin deleted the expired key on its own, and the owner gave the agent a new token with the old name.
    server.repo.db.delete(apikey).where(eq(apikey.id, old.token.id)).run();
    const successor = await create(server, cookie, { name: "nightly" });
    clock.advance(5 * 60_000);
    expect(server.engine.getLease(leaseId)?.ended).toBeNull();
    expect((await list(server, cookie)).tokens.find((each) => each.name === "nightly")).toMatchObject({
      id: successor.token.id,
      activeLeases: [leaseId],
    });
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(200);
  });

  it("tries again a minute later when ending an expired token fails", async () => {
    const clock = new FakeClock(new Date());
    const { server, logger } = await authServer({ clock });
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const expiresAt = new Date(clock.now().getTime() + 5 * 60_000).toISOString();
    const { key } = await create(server, cookie, { name: "nightly", expiresAt });
    const leaseId = ((await lease(server, key, 1800)).body as { lease: { id: string } }).lease.id;
    vi.spyOn(server.engine, "endOwner").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    clock.advance(5 * 60_000);
    expect(server.engine.getLease(leaseId)?.ended).toBeNull();
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "error", message: "token expiry:" }));
    clock.advance(60_000);
    expect(server.engine.getLease(leaseId)?.ended).toMatchObject({ detail: "token_expired" });
  });

  it("ends the leases of a token that expired while the server was down when it starts again", async () => {
    const clock = new FakeClock(new Date());
    const first = await authServer({ clock, ...fakeBoard() });
    await first.server.boards.settled();
    const cookie = await firstRun(first.server);
    const expiresAt = new Date(clock.now().getTime() + 10 * 60_000).toISOString();
    const { key } = await create(first.server, cookie, { name: "nightly", expiresAt });
    const held = await lease(first.server, key, 1800);
    expect(held.status, JSON.stringify(held.body)).toBe(201);
    const leaseId = (held.body as { lease: { id: string } }).lease.id;
    await first.server.close();
    clock.advance(15 * 60_000);
    const { server } = await authServer({ clock, dataDir: first.dataDir, ...fakeBoard() });
    expect(server.engine.getLease(leaseId)?.ended).toMatchObject({
      reason: "revoked_by_user",
      detail: "token_expired",
    });
    expect(server.repo.db.select().from(apikey).all()).toEqual([]);
  });
});

describe("serverAddresses", () => {
  const lan = () => ["192.168.1.20"];
  it("names the request's origin, the host name and the LAN addresses, with the port unless it is 80", () => {
    expect(
      serverAddresses({
        port: 80,
        request: { host: "boardyard.lan", tls: false },
        hostname: () => "farm-pi",
        addresses: lan,
      }),
    ).toEqual(["http://boardyard.lan", "http://farm-pi.local", "http://192.168.1.20"]);
    expect(serverAddresses({ port: 8080, hostname: () => "farm-pi.home.arpa", addresses: lan })).toEqual([
      "http://farm-pi.local:8080",
      "http://192.168.1.20:8080",
    ]);
    expect(
      serverAddresses({
        port: 80,
        request: { host: "farm.example", tls: true },
        hostname: () => "farm-pi",
        addresses: () => [],
      }),
    ).toEqual(["https://farm.example", "http://farm-pi.local"]);
  });

  it("leaves out loopback names and duplicates, and falls back to the loopback address", () => {
    for (const host of ["localhost:8080", "127.0.0.1:8080", "[::1]:8080"]) {
      expect(
        serverAddresses({ port: 8080, request: { host, tls: false }, hostname: () => "pi", addresses: lan }),
      ).toEqual(["http://pi.local:8080", "http://192.168.1.20:8080"]);
    }
    expect(
      serverAddresses({ port: 80, request: { host: "pi.local", tls: false }, hostname: () => "pi", addresses: lan }),
    ).toEqual(["http://pi.local", "http://192.168.1.20"]);
    expect(serverAddresses({ port: 8080, hostname: () => "localhost", addresses: () => [] })).toEqual([
      "http://127.0.0.1:8080",
    ]);
  });

  it("builds a command that writes the CLI's configuration with mode 0600, also over an existing file", () => {
    const command = configCommand("http://farm-pi.local", "by_abc");
    expect(command).toBe(
      'mkdir -p ~/.config/boardyard && (umask 077 && printf \'server = "%s"\\ntoken = "%s"\\n\' ' +
        "'http://farm-pi.local' 'by_abc' > ~/.config/boardyard/config.toml) && chmod 600 ~/.config/boardyard/config.toml",
    );
    const home = tempDir("boardyard-home-");
    const file = join(home, ".config", "boardyard", "config.toml");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "old", { mode: 0o644 });
    execFileSync("sh", ["-c", command], { env: { PATH: process.env.PATH, HOME: home } });
    expect(readFileSync(file, "utf8")).toBe('server = "http://farm-pi.local"\ntoken = "by_abc"\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    execFileSync("sh", ["-c", configCommand("http://farm-pi.local", "by_abc", "farm_AAAAAAAAAAAAAAAAAAAAAA")], {
      env: { PATH: process.env.PATH, HOME: home },
    });
    expect(readFileSync(file, "utf8")).toBe(
      'server = "http://farm-pi.local"\ntoken = "by_abc"\nfarm = "farm_AAAAAAAAAAAAAAAAAAAAAA"\n',
    );
  });
});
