import { getOperation, OPERATIONS } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { authServer, call, createToken, errorOf, firstRun } from "./helpers.ts";

/** A concrete path of a registry path: every `:param` filled. */
const concrete = (path: string) => path.replace(/:[A-Za-z]+/g, "x");

describe("scopes with real credentials", () => {
  it("refuses a valid agent token on every owner route", async () => {
    const { server } = await authServer();
    const key = await createToken(server, await firstRun(server));
    for (const operation of OPERATIONS.filter((o) => o.scope === "owner" && o.transport === "http")) {
      const answer = await call(server, concrete(operation.path), {
        method: operation.method,
        token: key,
        ...(operation.method === "GET" ? {} : { body: {} }),
      });
      expect(answer.status, operation.id).toBe(403);
      expect(errorOf(answer), operation.id).toMatchObject({
        code: "forbidden",
        message: "This operation needs owner access.",
      });
    }
  });

  it("requires a session or a token on every route but the public ones", async () => {
    const { server } = await authServer();
    for (const operation of OPERATIONS.filter((o) => o.scope !== "public" && o.transport === "http")) {
      const answer = await call(server, concrete(operation.path), {
        method: operation.method,
        ...(operation.method === "GET" ? {} : { body: {} }),
      });
      expect(answer.status, `${operation.id} ${JSON.stringify(answer.body)}`).toBe(401);
    }
    for (const id of ["getVersion", "getHealth", "getFirstRun"] as const) {
      expect((await call(server, getOperation(id).path)).status, id).toBe(200);
    }
  });

  it("lets the owner's session reach agent and owner routes", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    expect((await call(server, "/api/v1/boards", { cookie })).status).toBe(200);
    expect((await call(server, "/api/v1/status", { cookie })).status).toBe(200);
  });

  it("serves no Better Auth route the registry does not list", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    for (const path of ["/api/v1/auth/list-sessions", "/api/v1/auth/api-key/list", "/api/v1/auth/ok"]) {
      const answer = await call(server, path, { cookie });
      expect(answer.status, path).toBe(404);
    }
    const update = await call(server, "/api/v1/auth/change-password", {
      method: "POST",
      cookie,
      origin: "same",
      body: { currentPassword: "x", newPassword: "y" },
    });
    expect(update.status).toBe(404);
  });

  it("keeps the password reset to boardyard admin: the owner's session is refused", async () => {
    const { server } = await authServer();
    const cookie = await firstRun(server);
    const answer = await call(server, "/api/v1/admin/reset-password", {
      method: "POST",
      cookie,
      origin: "same",
      body: { password: "a whole new password" },
    });
    expect(answer.status).toBe(403);
    expect(errorOf(answer).message).toBe("Only boardyard admin on the server's machine can reset the password.");
  });
});
