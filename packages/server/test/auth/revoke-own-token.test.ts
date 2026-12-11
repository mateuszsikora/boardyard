import { TokenListSchema, TokenRevokedSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { adminRequest } from "../../src/admin/cli.ts";
import { AUTH_ENDED_CLOSE } from "../../src/auth/ws-registry.ts";
import { ticket } from "../../src/db/schema.ts";
import type { RunningServer } from "../../src/main.ts";
import { insertBoard } from "../helpers.ts";
import { authServer, call, closed, createToken, errorOf, firstRun, openEvents } from "./helpers.ts";

/** `DELETE /api/v1/token` with token `key`, as `by logout` sends it. */
const signOut = (server: RunningServer, key: string, query = "") =>
  call(server, `/api/v1/token${query}`, { method: "DELETE", token: key });

/** `POST /api/v1/leases` for any ESP32-C6 with token `key`. */
const lease = (server: RunningServer, key: string) =>
  call(server, "/api/v1/leases", { method: "POST", token: key, body: { selector: { chip: "esp32c6" } } });

async function tokens(server: RunningServer, cookie: string) {
  return TokenListSchema.parse((await call(server, "/api/v1/tokens", { cookie })).body).tokens;
}

describe("a token revoking itself (by logout)", () => {
  it("revokes a token that holds nothing, closes its WebSockets, and a repeat is unauthorized", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const key = await createToken(server, cookie, "by-laptop");
    const socket = await openEvents(server, { authorization: `Bearer ${key}` });
    const socketClosed = closed(socket);

    const answer = await signOut(server, key);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(TokenRevokedSchema.parse(answer.body)).toMatchObject({
      token: { name: "by-laptop", activeLeases: [] },
      endedLeases: [],
      cancelledTickets: [],
    });
    expect(await socketClosed).toEqual({ code: AUTH_ENDED_CLOSE.code, reason: AUTH_ENDED_CLOSE.reason });
    expect(await tokens(server, cookie)).toEqual([]);

    const again = await signOut(server, key);
    expect(again.status).toBe(401);
    expect(errorOf(again).code).toBe("unauthorized");
  });

  it("refuses a token with an active lease, lists it, and changes nothing", async () => {
    const { server } = await authServer();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const key = await createToken(server, cookie, "by-laptop");
    const held = await lease(server, key);
    expect(held.status).toBe(201);
    const leaseId = (held.body as { lease: { id: string } }).lease.id;
    const socket = await openEvents(server, { authorization: `Bearer ${key}` });
    let socketClosed = false;
    socket.once("close", () => {
      socketClosed = true;
    });

    const refused = await signOut(server, key);
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toMatchObject({
      code: "token_in_use",
      message: `The token by-laptop holds 1 active lease (${leaseId}).`,
      hint: "Release them first, or send force=true (by logout --force) to end them.",
      details: { leases: [leaseId], tickets: [] },
    });
    expect(server.engine.getLease(leaseId)?.ended).toBeNull();
    expect((await call(server, "/api/v1/boards", { token: key })).status).toBe(200);
    expect(socketClosed).toBe(false);
    socket.terminate();
  });

  it("refuses a token that only waits in the queue", async () => {
    const { server } = await authServer();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const holder = await createToken(server, cookie, "holder");
    const waiter = await createToken(server, cookie, "by-laptop");
    expect((await lease(server, holder)).status).toBe(201);
    const queued = await lease(server, waiter);
    expect(queued.status).toBe(202);
    const ticketId = (queued.body as { ticket: { id: string } }).ticket.id;

    const refused = await signOut(server, waiter, "?force=false");
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toMatchObject({
      code: "token_in_use",
      message: `The token by-laptop holds 1 queued ticket (${ticketId}).`,
      details: { leases: [], tickets: [ticketId] },
    });
    expect(
      server.repo.db
        .select()
        .from(ticket)
        .all()
        .find((row) => row.id === ticketId)?.state,
    ).toBe("waiting");
  });

  it("with force=true ends the leases revoked_by_user and cancels the tickets", async () => {
    const { server } = await authServer();
    insertBoard(server.repo, { id: "c6-aaaaaa", port: 1 });
    const cookie = await firstRun(server);
    const key = await createToken(server, cookie, "by-laptop");
    const held = await lease(server, key);
    const leaseId = (held.body as { lease: { id: string } }).lease.id;
    const queued = await lease(server, key);
    const ticketId = (queued.body as { ticket: { id: string } }).ticket.id;
    expect(errorOf(await signOut(server, key)).message).toBe(
      `The token by-laptop holds 1 active lease (${leaseId}) and 1 queued ticket (${ticketId}).`,
    );

    const answer = await signOut(server, key, "?force=true");
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(TokenRevokedSchema.parse(answer.body)).toMatchObject({
      token: { name: "by-laptop", activeLeases: [leaseId] },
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
    expect(await tokens(server, cookie)).toEqual([]);
  });

  it("refuses the owner's session and the admin socket, which revoke tokens by ID", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const session = await call(server, "/api/v1/token", { method: "DELETE", origin: "same", cookie });
    expect(session.status).toBe(403);
    expect(errorOf(session)).toMatchObject({
      code: "forbidden",
      message: "Only an agent token can sign itself out; the owner revokes tokens in the web UI (Tokens).",
    });
    await expect(adminRequest(server.adminSocket, "DELETE", "/api/v1/token", TokenRevokedSchema)).rejects.toMatchObject(
      { code: "forbidden", status: 403 },
    );
  });

  it("refuses a malformed force", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const key = await createToken(server, cookie, "by-laptop");
    const answer = await signOut(server, key, "?force=yes");
    expect(answer.status).toBe(400);
    expect(await tokens(server, cookie)).toHaveLength(1);
  });
});
