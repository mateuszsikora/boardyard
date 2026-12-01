// Helpers of the route tests: the app on a lease engine with a fake clock and a cleanup the test finishes by hand
// (test/leases/helpers.ts), several principals told apart by their bearer token, and a JSON request function.

import type { Owner } from "@boardyard/shared";
import { emptyLogCursors } from "../../src/api/leases.ts";
import { createApp } from "../../src/app.ts";
import type { Principal, PrincipalResolver, Scope } from "../../src/auth/principal.ts";
import { EventBus } from "../../src/events/bus.ts";
import { LogRetention } from "../../src/serial/retention.ts";
import { MemoryLogger } from "../helpers.ts";
import { setup } from "../leases/helpers.ts";

/** An agent principal of the token `name`. */
export function agent(name: string, scopes: Scope[] = ["agent"]): Principal {
  return { kind: "development", owner: { kind: "token", name }, scopes: new Set(scopes) };
}

/** The owner, with agent and owner scope, as an owner session will have from plan U22. */
export const OWNER_PRINCIPAL: Principal = {
  kind: "development",
  owner: { kind: "owner", name: "owner" },
  scopes: new Set(["agent", "owner"]),
};

/**
 * Resolves `Authorization: Bearer <name>` to `agent(name)`, `Bearer owner` to OWNER_PRINCIPAL, and no header to
 * null.
 */
export const bearerResolver: PrincipalResolver = (request) => {
  const name = request.headers.get("authorization")?.replace(/^Bearer /, "");
  if (name === undefined) return null;
  return name === "owner" ? OWNER_PRINCIPAL : agent(name);
};

export const ALICE: Owner = { kind: "token", name: "alice" };
export const BOB: Owner = { kind: "token", name: "bob" };

export type CallOptions = { as?: string; body?: unknown; headers?: Record<string, string> };

export async function apiSetup() {
  const base = await setup();
  const logger = new MemoryLogger();
  const errors: unknown[] = [];
  const events = new EventBus(base.engine.scheduler, base.repo.db, (error) => errors.push(error));
  const app = createApp({
    resolve: bearerResolver,
    services: {
      dataDir: base.dataDir,
      repo: base.repo,
      engine: base.engine,
      events,
      retention: new LogRetention(base.repo, base.dataDir, logger),
      logCursor: emptyLogCursors,
    },
    logger,
  });

  /** Sends a request as the token `as` (alice by default), with `body` as JSON. */
  const call = async (method: string, path: string, options: CallOptions = {}) => {
    const headers: Record<string, string> = { authorization: `Bearer ${options.as ?? "alice"}`, ...options.headers };
    const init: RequestInit = { method, headers };
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    const res = await app.request(`/api/v1${path}`, init);
    return { status: res.status, body: (await res.json()) as unknown };
  };

  return { ...base, app, call, bus: events, busErrors: errors, logger };
}
