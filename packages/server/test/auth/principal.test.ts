import {
  type BoardyardError,
  ErrorBodySchema,
  OPERATIONS,
  type OperationSpec,
  operationResolver,
} from "@boardyard/shared";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { sendError } from "../../src/api/errors.ts";
import { type AppEnv, createApp } from "../../src/app.ts";
import {
  ADMIN_SOCKET_PRINCIPAL,
  type Principal,
  type PrincipalResolver,
  principalMiddleware,
} from "../../src/auth/principal.ts";
import { checkRoutesRegistered, scopeMiddleware, UnregisteredRouteError } from "../../src/auth/scope.ts";
import { MemoryLogger, TEST_PRINCIPAL, testResolver } from "../helpers.ts";
import { setup } from "../leases/helpers.ts";

describe("the scope check", () => {
  const services = null;

  it("answers unauthorized when the resolver finds no principal, except on public routes", async () => {
    const app = createApp({ resolve: () => null, services, logger: new MemoryLogger() });
    const res = await app.request("/api/v1/boards");
    expect(res.status).toBe(401);
    expect(ErrorBodySchema.parse(await res.json()).error).toMatchObject({
      code: "unauthorized",
      message: "Authentication is required.",
    });
    expect((await app.request("/healthz")).status).toBe(200);
    // A token that was sent but not accepted is named as such.
    const rejected = await app.request("/api/v1/boards", { headers: { authorization: "Bearer by_revoked" } });
    expect(ErrorBodySchema.parse(await rejected.json()).error).toMatchObject({
      code: "unauthorized",
      message: "The token was not accepted: it is unknown, revoked or expired, or not sent as Bearer.",
      hint: "Send Authorization: Bearer <token> with a token the farm owner created for you.",
    });
  });

  it("refuses agent routes on the admin socket and owner routes to a principal without owner scope", async () => {
    const admin = createApp({ resolve: () => ADMIN_SOCKET_PRINCIPAL, services, logger: new MemoryLogger() });
    const agentRoute = ErrorBodySchema.parse(await (await admin.request("/api/v1/boards")).json());
    expect(agentRoute.error).toMatchObject({
      code: "forbidden",
      message: "This operation needs agent access; the admin socket serves owner operations only.",
    });
    const agentOnly: Principal = {
      kind: "token",
      owner: TEST_PRINCIPAL.owner,
      scopes: new Set(["agent"]),
    };
    const agent = createApp({ resolve: () => agentOnly, services, logger: new MemoryLogger() });
    const res = await agent.request("/api/v1/status");
    expect(res.status).toBe(403);
    expect(ErrorBodySchema.parse(await res.json()).error).toMatchObject({
      code: "forbidden",
      message: "This operation needs owner access.",
    });
  });

  it("denies an API path the registry does not list, even when a handler exists for it", async () => {
    const app = new Hono<AppEnv>();
    app.onError((error, c) => sendError(c, error as BoardyardError));
    app.use("*", principalMiddleware(testResolver));
    app.use("*", scopeMiddleware(operationResolver([])));
    app.get("/api/v1/boards", (c) => c.json({ boards: [] }));
    expect((await app.request("/api/v1/boards")).status).toBe(404);
  });

  it("fails the startup check for a route registered in the app but missing from the registry", () => {
    const withoutBoards = OPERATIONS.filter((operation) => operation.id !== "listBoards");
    const build = () => createApp({ resolve: testResolver, services, operations: withoutBoards });
    expect(build).toThrow(UnregisteredRouteError);
    expect(build).toThrow(
      "Routes missing from the operation registry (OPERATIONS in packages/shared/src/operations.ts): GET /api/v1/boards. " +
        "Register each route there with its scope first (plan KTD13).",
    );
    // Middleware is not a route; the same method on another path is.
    expect(() => checkRoutesRegistered([{ method: "ALL", path: "*" }], [])).not.toThrow();
    expect(() => checkRoutesRegistered([{ method: "POST", path: "/api/version" }], OPERATIONS)).toThrow(
      UnregisteredRouteError,
    );
  });
});

describe("lease ownership through the resolver", () => {
  // The seam Better Auth fills: a resolver that maps each request to a principal, here by a test header.
  const alice: Principal = { kind: "token", owner: { kind: "token", name: "alice" }, scopes: new Set(["agent"]) };
  const bob: Principal = { kind: "token", owner: { kind: "token", name: "bob" }, scopes: new Set(["agent"]) };
  const resolve: PrincipalResolver = (request) =>
    ({ alice, bob })[request.headers.get("x-test-principal") as "alice" | "bob"] ?? null;
  const operations: OperationSpec[] = OPERATIONS.filter((o) =>
    ["createLease", "releaseLease", "listLeases"].includes(o.id),
  );

  it("gives two principals separate leases: neither can release the other's", async () => {
    const { engine, addBoard } = await setup();
    addBoard({ id: "c6-aaaaaa" });
    addBoard({ id: "c6-bbbbbb" });
    const app = new Hono<AppEnv>();
    app.onError((error, c) => sendError(c, error as BoardyardError));
    app.use("*", principalMiddleware(resolve));
    app.use("*", scopeMiddleware(operationResolver(operations)));
    const owner = (c: { var: AppEnv["Variables"] }) => (c.var.principal as Principal).owner;
    app.post("/api/v1/leases", (c) => c.json(engine.requestLease(owner(c), { selector: { chip: "esp32c6" } }), 201));
    app.delete("/api/v1/leases/:id", (c) => c.json(engine.releaseLease(owner(c), c.req.param("id"))));
    app.get("/api/v1/leases", (c) => c.json(engine.listLeases(owner(c)).map((lease) => lease.id)));
    const as = (who: string, path: string, method = "GET") =>
      app.request(path, { method, headers: { "x-test-principal": who } });

    const leaseOf = async (who: string) => {
      const res = await as(who, "/api/v1/leases", "POST");
      expect(res.status).toBe(201);
      return ((await res.json()) as { lease: { id: string; owner: unknown } }).lease;
    };
    const a = await leaseOf("alice");
    const b = await leaseOf("bob");
    expect(a.owner).toEqual(alice.owner);
    expect(b.owner).toEqual(bob.owner);
    expect(await (await as("alice", "/api/v1/leases")).json()).toEqual([a.id]);
    expect(await (await as("bob", "/api/v1/leases")).json()).toEqual([b.id]);

    const stolen = await as("bob", `/api/v1/leases/${a.id}`, "DELETE");
    expect(stolen.status).toBe(403);
    expect(ErrorBodySchema.parse(await stolen.json()).error.code).toBe("lease_not_owned");
    expect((await as("alice", `/api/v1/leases/${a.id}`, "DELETE")).status).toBe(200);
    expect((await as("nobody", "/api/v1/leases")).status).toBe(401);
  });

  it("counts the per-token limit per principal", async () => {
    const { engine, addBoard, repo } = await setup();
    for (const id of ["c6-000001", "c6-000002", "c6-000003"]) addBoard({ id });
    repo.setSetting("leaseLimitPerToken", 1, new Date());
    engine.requestLease(alice.owner, { selector: { chip: "esp32c6" } });
    expect(() => engine.requestLease(alice.owner, { selector: { chip: "esp32c6" } })).toThrow(
      expect.objectContaining({ code: "lease_limit" }),
    );
    expect(engine.requestLease(bob.owner, { selector: { chip: "esp32c6" } }).kind).toBe("lease");
  });
});
