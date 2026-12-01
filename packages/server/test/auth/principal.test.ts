import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  BoardListSchema,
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
import { DEVELOPMENT_PRINCIPAL, OPEN_MODE_REFUSAL, openModeResolver } from "../../src/auth/open-mode.ts";
import {
  ADMIN_SOCKET_PRINCIPAL,
  type Principal,
  type PrincipalResolver,
  principalMiddleware,
} from "../../src/auth/principal.ts";
import { checkRoutesRegistered, scopeMiddleware, UnregisteredRouteError } from "../../src/auth/scope.ts";
import { loadConfig } from "../../src/config.ts";
import { StartupError, startServer } from "../../src/main.ts";
import { tempDir } from "../db/helpers.ts";
import { MemoryLogger, startTestServer } from "../helpers.ts";
import { setup } from "../leases/helpers.ts";

const MAIN = join(import.meta.dirname, "../../src/main.ts");

// These CLI checks start a fresh Node process and load the server on the shared CI runner.
const cliProcessTimeoutMs = 30_000;
const cliTestOptions = { timeout: cliProcessTimeoutMs + 5_000 };

describe("open mode", () => {
  it("resolves every request, with or without credentials, to the one development principal", () => {
    const requests = [
      new Request("http://farm/api/v1/boards"),
      new Request("http://farm/api/v1/boards", { headers: { authorization: "Bearer whatever" } }),
    ];
    for (const request of requests) expect(openModeResolver(request)).toBe(DEVELOPMENT_PRINCIPAL);
    expect(DEVELOPMENT_PRINCIPAL.owner).toEqual({ kind: "token", name: "development" });
    expect([...DEVELOPMENT_PRINCIPAL.scopes].sort()).toEqual(["agent", "owner"]);
  });

  it("lets a request without credentials reach /api/v1/boards and logs the no-authentication warning", async () => {
    const { server, logger } = await startTestServer();
    const res = await fetch(`${server.url}/api/v1/boards`);
    expect(res.status).toBe(200);
    expect(BoardListSchema.parse(await res.json())).toEqual({ boards: [] });
    const warnings = logger.lines.filter((line) => line.level === "warn").map((line) => line.message);
    expect(warnings).toEqual([
      `Running without authentication (BOARDYARD_INSECURE_OPEN=1): every client that reaches ${server.url} has agent and owner access. Development only; do not expose this server.`,
    ]);
  });

  it("reaches owner routes over HTTP, since the development principal has owner scope", async () => {
    const { server } = await startTestServer();
    expect((await fetch(`${server.url}/api/v1/status`)).status).toBe(200);
  });

  it(
    "refuses to start without BOARDYARD_INSECURE_OPEN=1, before touching the data directory",
    cliTestOptions,
    async () => {
      const dataDir = join(tempDir("boardyard-refuse-"), "data");
      const config = loadConfig({ BOARDYARD_DATA_DIR: dataDir, BOARDYARD_PORT: "0" });
      await expect(startServer(config, { logger: new MemoryLogger() })).rejects.toThrow(
        new StartupError(OPEN_MODE_REFUSAL),
      );
      const run = spawnSync(process.execPath, [MAIN], {
        env: { PATH: process.env.PATH, BOARDYARD_DATA_DIR: dataDir, BOARDYARD_PORT: "0" },
        encoding: "utf8",
        timeout: cliProcessTimeoutMs,
      });
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(`boardyard: ${OPEN_MODE_REFUSAL}\n`);
      expect(run.stderr).toContain("Set BOARDYARD_INSECURE_OPEN=1");
    },
  );

  it("refuses a BOARDYARD_INSECURE_OPEN other than 1", cliTestOptions, () => {
    const run = spawnSync(process.execPath, [MAIN, "serve"], {
      env: { PATH: process.env.PATH, BOARDYARD_INSECURE_OPEN: "true" },
      encoding: "utf8",
      timeout: cliProcessTimeoutMs,
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('boardyard: BOARDYARD_INSECURE_OPEN must be 1 or unset; got "true".\n');
  });
});

describe("the scope check", () => {
  const services = null;

  it("answers unauthorized when the resolver finds no principal, except on public routes", async () => {
    const app = createApp({ resolve: () => null, services, logger: new MemoryLogger() });
    const res = await app.request("/api/v1/boards");
    expect(res.status).toBe(401);
    expect(ErrorBodySchema.parse(await res.json()).error.code).toBe("unauthorized");
    expect((await app.request("/healthz")).status).toBe(200);
  });

  it("refuses agent routes on the admin socket and owner routes to a principal without owner scope", async () => {
    const admin = createApp({ resolve: () => ADMIN_SOCKET_PRINCIPAL, services, logger: new MemoryLogger() });
    const agentRoute = ErrorBodySchema.parse(await (await admin.request("/api/v1/boards")).json());
    expect(agentRoute.error).toMatchObject({
      code: "forbidden",
      message: "This operation needs agent access; the admin socket serves owner operations only.",
    });
    const agentOnly: Principal = {
      kind: "development",
      owner: DEVELOPMENT_PRINCIPAL.owner,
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
    app.use("*", principalMiddleware(openModeResolver));
    app.use("*", scopeMiddleware(operationResolver([])));
    app.get("/api/v1/boards", (c) => c.json({ boards: [] }));
    expect((await app.request("/api/v1/boards")).status).toBe(404);
  });

  it("fails the startup check for a route registered in the app but missing from the registry", () => {
    const withoutBoards = OPERATIONS.filter((operation) => operation.id !== "listBoards");
    const build = () => createApp({ resolve: openModeResolver, services, operations: withoutBoards });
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
  // The seam plan U22 swaps: a resolver that maps each request to a principal, here by a test header.
  const alice: Principal = { kind: "development", owner: { kind: "token", name: "alice" }, scopes: new Set(["agent"]) };
  const bob: Principal = { kind: "development", owner: { kind: "token", name: "bob" }, scopes: new Set(["agent"]) };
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
