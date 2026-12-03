import { FirstRunResponseSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { OWNER_EXISTS } from "../../src/auth/first-run.ts";
import { user } from "../../src/db/schema.ts";
import { authServer, call, errorOf, firstRun, OWNER_EMAIL, OWNER_PASSWORD, openEvents, setCookies } from "./helpers.ts";

describe("first run", () => {
  it("on an empty install creates the owner account and signs the browser in, once", async () => {
    const { server } = await authServer();
    expect((await call(server, "/api/v1/first-run")).body).toEqual({ needed: true });

    const created = await call(server, "/api/v1/first-run", {
      method: "POST",
      origin: "same",
      body: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
    });
    expect(created.status).toBe(201);
    const { user: owner } = FirstRunResponseSchema.parse(created.body);
    expect(owner).toMatchObject({ email: OWNER_EMAIL, name: "Owner" });
    // Signed in: the session cookie is HttpOnly and SameSite=Lax, not Secure over plain HTTP.
    const cookie = setCookies(created).find((each) => each.startsWith("boardyard.session_token="));
    expect(cookie).toMatch(/; HttpOnly/i);
    expect(cookie).toMatch(/; SameSite=Lax/i);
    expect(cookie).not.toMatch(/; Secure/i);
    const session = (cookie as string).split(";")[0] as string;
    const me = await call(server, "/api/v1/auth/get-session", { cookie: session });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ user: { email: OWNER_EMAIL } });
    // The session token never reaches JavaScript.
    expect((me.body as { session: Record<string, unknown> }).session.token).toBeUndefined();
    expect((await call(server, "/api/v1/status", { cookie: session })).status).toBe(200);

    expect((await call(server, "/api/v1/first-run")).body).toEqual({ needed: false });
  });

  it("refuses every way of creating a second account once the owner exists", async () => {
    const { server } = await authServer();
    await firstRun(server);

    const again = await call(server, "/api/v1/first-run", {
      method: "POST",
      origin: "same",
      body: { email: "intruder@example.com", password: OWNER_PASSWORD },
    });
    expect(again.status).toBe(403);
    expect(errorOf(again)).toMatchObject({ code: "forbidden", message: OWNER_EXISTS });

    // Better Auth's own sign-up route is not served.
    const signUp = await call(server, "/api/v1/auth/sign-up/email", {
      method: "POST",
      origin: "same",
      body: { email: "intruder@example.com", password: OWNER_PASSWORD, name: "x" },
    });
    expect(signUp.status).toBe(404);
    expect(errorOf(signUp).code).toBe("not_found");

    // The before-create hook refuses a sign-up that does not go through HTTP at all.
    await expect(
      server.auth.api.signUpEmail({ body: { email: "intruder@example.com", password: OWNER_PASSWORD, name: "x" } }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // The trigger refuses a row written past Better Auth.
    const now = new Date();
    expect(() =>
      server.repo.db
        .insert(user)
        .values({ id: "u2", name: "x", email: "x@example.com", createdAt: now, updatedAt: now })
        .run(),
    ).toThrow(/the owner account already exists/);
    expect(server.repo.db.select().from(user).all()).toHaveLength(1);
  });

  it("creates one account when two first runs race", async () => {
    const { server } = await authServer();
    const post = (email: string) =>
      call(server, "/api/v1/first-run", { method: "POST", origin: "same", body: { email, password: OWNER_PASSWORD } });
    const answers = await Promise.all([post("a@example.com"), post("b@example.com"), post("c@example.com")]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 403, 403]);
    expect(server.repo.db.select().from(user).all()).toHaveLength(1);
  });

  it("refuses a first run with a foreign Origin, without one, or with a Host outside the allowed list", async () => {
    const { server } = await authServer();
    const body = { email: OWNER_EMAIL, password: OWNER_PASSWORD };
    const foreign = await call(server, "/api/v1/first-run", { method: "POST", origin: "http://evil.example", body });
    expect(foreign.status).toBe(403);
    expect(errorOf(foreign)).toMatchObject({
      code: "forbidden",
      message: "The request comes from http://evil.example, which is not this server (CSRF protection).",
    });
    const missing = await call(server, "/api/v1/first-run", { method: "POST", body });
    expect(errorOf(missing).message).toBe("This request needs an Origin header naming this server (CSRF protection).");
    // Same host name, another port: another origin.
    const otherPort = await call(server, "/api/v1/first-run", { method: "POST", origin: "http://127.0.0.1:1", body });
    expect(otherPort.status).toBe(403);

    // DNS rebinding: a name that resolves to the farm but is not one of its names.
    const rebound = await call(server, "/api/v1/first-run", {
      method: "POST",
      host: "evil.example",
      origin: "http://evil.example",
      body,
    });
    expect(rebound.status).toBe(403);
    expect(errorOf(rebound)).toMatchObject({
      code: "forbidden",
      message: "This boardyard server does not answer to the host name evil.example.",
      hint: "Reach it as boardyard.local or by its address, or add the name to BOARDYARD_EXTRA_HOSTS in the server's environment.",
    });
    expect((await call(server, "/healthz", { host: "evil.example" })).status).toBe(403);

    expect((await call(server, "/api/v1/first-run")).body).toEqual({ needed: true });
  });

  it("accepts a name from BOARDYARD_EXTRA_HOSTS, with its port", async () => {
    const { server } = await authServer({ env: { BOARDYARD_EXTRA_HOSTS: "boardyard.lan" } });
    const host = `boardyard.lan:${server.port}`;
    const answer = await call(server, "/api/v1/first-run", {
      method: "POST",
      host,
      origin: `http://${host}`,
      body: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
    });
    expect(answer.status).toBe(201);
  });

  it("refuses an /events upgrade with a Host outside the list or, for a session, a foreign Origin", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    await expect(openEvents(server, { cookie, host: "evil.example", origin: "http://evil.example" })).rejects.toThrow(
      "refused with 403",
    );
    await expect(openEvents(server, { cookie, origin: "http://evil.example" })).rejects.toThrow("refused with 403");
    await expect(openEvents(server, { cookie })).rejects.toThrow("refused with 403");
    const socket = await openEvents(server, { cookie, origin: `http://127.0.0.1:${server.port}` });
    socket.close();
  });
});
