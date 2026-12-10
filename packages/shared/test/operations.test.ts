import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  API_BASE_PATH,
  AUTH_BASE_PATH,
  FlashOptionsSchema,
  findOperation,
  getOperation,
  isDoneAnswer,
  LogQuerySchema,
  OPERATIONS,
  type OperationSpec,
  operationResolver,
  PowerRequestSchema,
  ResetRequestSchema,
  TunnelQuerySchema,
} from "../src/index.ts";

describe("operation registry", () => {
  it("has unique IDs and unique routes", () => {
    const ids = OPERATIONS.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    const routes = OPERATIONS.map((o) => `${o.transport} ${o.method} ${o.path}`);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it("has no two routes that one request could match, so registration order never matters", () => {
    // Hono runs overlapping routes in registration order while operationResolver prefers literals; with no
    // overlaps in the registry, the scope checked and the handler run always belong to the same route.
    const segments = (path: string) => path.split("/");
    for (const [i, a] of OPERATIONS.entries()) {
      for (const b of OPERATIONS.slice(i + 1)) {
        if (a.transport !== b.transport || a.method !== b.method) continue;
        const [pa, pb] = [segments(a.path), segments(b.path)];
        const overlap =
          pa.length === pb.length &&
          pa.every((part, k) => part === pb[k] || part.startsWith(":") || pb[k]?.startsWith(":"));
        expect(overlap, `${a.id} and ${b.id}`).toBe(false);
      }
    }
  });

  it("gives an HTTP route and a WebSocket route on the same path the same scope", () => {
    // Hono routes by method and path; which entry applies depends on the client's Upgrade header, so the two
    // must never differ in scope.
    for (const http of OPERATIONS.filter((o) => o.transport === "http")) {
      for (const ws of OPERATIONS.filter((o) => o.transport === "ws")) {
        if (http.method === ws.method && http.path === ws.path)
          expect(ws.scope, `${http.id} and ${ws.id}`).toBe(http.scope);
      }
    }
  });

  it("lets a client resend every route but the board operations, and createLease only with a key", () => {
    const by = (rule: OperationSpec["resend"]) => OPERATIONS.filter((o) => o.resend === rule).map((o) => o.id);
    expect(by("never")).toEqual([
      "completeFirstRun",
      "restoreFirstRun",
      "signIn",
      "resetBoard",
      "powerBoard",
      "flashBoard",
      "defineSimBoard",
      "retryBoard",
      "rebaselineBoard",
      "cleanBoard",
      "flashTestBoard",
      "startDeviceAuth",
      "createToken",
      "verifySlotPower",
      "resetPassword",
    ]);
    expect(by("with-idempotency-key")).toEqual(["createLease"]);
    expect(by("safe")).toHaveLength(OPERATIONS.length - 16);
  });

  it("names the answer that means a resent release or cancel had already succeeded", () => {
    const withDone = OPERATIONS.filter((o: OperationSpec) => o.doneAnswer !== undefined).map((o) => o.id);
    expect(withDone).toEqual(["releaseLease", "cancelTicket", "forceReleaseLease", "revokeToken", "removeTicket"]);
    const remove = getOperation("removeTicket");
    expect(isDoneAnswer(remove, { code: "ticket_cancelled", reason: "owner" })).toBe(true);
    expect(isDoneAnswer(remove, { code: "ticket_cancelled", reason: "client" })).toBe(false);
    const revoke = getOperation("revokeToken");
    expect(isDoneAnswer(revoke, { code: "not_found", reason: "token_revoked" })).toBe(true);
    // Expired, or never known: not this revocation's success.
    expect(isDoneAnswer(revoke, { code: "not_found", reason: "token_expired" })).toBe(false);
    expect(isDoneAnswer(revoke, { code: "not_found" })).toBe(false);
    const forced = getOperation("forceReleaseLease");
    expect(isDoneAnswer(forced, { code: "lease_ended", reason: "revoked_by_user" })).toBe(true);
    expect(isDoneAnswer(forced, { code: "lease_ended", reason: "released" })).toBe(false);
    const release = getOperation("releaseLease");
    expect(isDoneAnswer(release, { code: "lease_ended", reason: "released" })).toBe(true);
    // Ended some other way: a real failure, reported as lease_ended.
    expect(isDoneAnswer(release, { code: "lease_ended", reason: "expired_idle" })).toBe(false);
    expect(isDoneAnswer(release, { code: "internal_error" })).toBe(false);
    const cancel = getOperation("cancelTicket");
    expect(isDoneAnswer(cancel, { code: "ticket_cancelled", reason: "client" })).toBe(true);
    expect(isDoneAnswer(cancel, { code: "ticket_cancelled", reason: "owner" })).toBe(false);
    expect(isDoneAnswer(getOperation("getLease"), { code: "lease_ended", reason: "released" })).toBe(false);
  });

  it("keeps every non-public route under the API base path", () => {
    for (const operation of OPERATIONS) {
      if (operation.scope !== "public") expect(operation.path.startsWith(`${API_BASE_PATH}/`)).toBe(true);
    }
  });

  it("has only the version, the health check, first run (with its restore), sign-in and by login's start and poll as public routes (plan KTD13)", () => {
    expect(OPERATIONS.filter((o) => o.scope === "public").map((o) => o.path)).toEqual([
      "/api/version",
      "/healthz",
      `${API_BASE_PATH}/first-run`,
      `${API_BASE_PATH}/first-run`,
      `${API_BASE_PATH}/first-run/restore/preview`,
      `${API_BASE_PATH}/first-run/restore`,
      `${AUTH_BASE_PATH}/sign-in/email`,
      `${API_BASE_PATH}/device-auth`,
      `${API_BASE_PATH}/device-auth/token`,
    ]);
  });

  it("lets a token revoke itself on an agent route that a repeat may resend (by logout)", () => {
    const own = getOperation("revokeOwnToken");
    expect(own).toMatchObject({ method: "DELETE", path: `${API_BASE_PATH}/token`, scope: "agent", resend: "safe" });
    // A repeat after the first one succeeded finds no token: unauthorized, which carries no reason to match.
    expect(own.doneAnswer).toBeUndefined();
  });

  it("lists the owner routes, which agent tokens never reach", () => {
    expect(OPERATIONS.filter((o) => o.scope === "owner").map((o) => o.id)).toEqual([
      "signOut",
      "getSession",
      "getStatus",
      "forceReleaseLease",
      "getSettings",
      "updateSettings",
      "exportBackup",
      "previewBackupImport",
      "importBackup",
      "defineSimBoard",
      "listSimBoards",
      "removeSimBoard",
      "getLogUsage",
      "updateLogLimits",
      "getHostSettings",
      "updateHostSettings",
      "listNotifications",
      "readNotification",
      "readAllNotifications",
      "retryBoard",
      "rebaselineBoard",
      "enableBoard",
      "disableBoard",
      "cleanBoard",
      "flashTestBoard",
      "identifyBoard",
      "getBoardSettings",
      "updateBoardSettings",
      "holdBoard",
      "lookupDeviceAuth",
      "approveDeviceAuth",
      "denyDeviceAuth",
      "listTokens",
      "createToken",
      "revokeToken",
      "listSlots",
      "verifySlotPower",
      "previewBoard",
      "listTickets",
      "removeTicket",
      "readSessionLog",
      "resetPassword",
    ]);
  });

  it("covers the spec's API table", () => {
    const routes = OPERATIONS.map(
      (o) => `${o.transport === "ws" ? "WS" : o.method} ${o.path.replace(API_BASE_PATH, "")}`,
    );
    expect(routes).toEqual(
      expect.arrayContaining([
        "GET /boards",
        "GET /boards/:id",
        "POST /leases",
        "GET /tickets/:id",
        "POST /tickets/:id/heartbeat",
        "DELETE /tickets/:id",
        "GET /leases/:id",
        "POST /leases/:id/renew",
        "POST /leases/:id/reset",
        "POST /leases/:id/power",
        "POST /leases/:id/flash",
        "GET /leases/:id/log",
        "DELETE /leases/:id",
        "WS /leases/:id/tunnel",
        "WS /events",
      ]),
    );
  });

  it("gives every per-board operation a request schema with an optional board parameter", () => {
    const schemas: Record<string, z.ZodObject> = {
      resetBoard: ResetRequestSchema,
      powerBoard: PowerRequestSchema,
      flashBoard: FlashOptionsSchema,
      readLog: LogQuerySchema,
      openTunnel: TunnelQuerySchema,
    };
    const perBoard = OPERATIONS.filter((o) => o.perBoard).map((o) => o.id);
    expect(perBoard.sort()).toEqual(Object.keys(schemas).sort());
    for (const schema of Object.values(schemas)) {
      const board = schema.shape.board as z.ZodType;
      expect(board.safeParse(undefined).success).toBe(true);
      expect(board.safeParse("c6-a1b2c3").success).toBe(true);
      expect(board.safeParse("not a board").success).toBe(false);
    }
  });
});

describe("findOperation", () => {
  it("resolves a concrete path to its operation", () => {
    expect(findOperation("POST", `${API_BASE_PATH}/leases/l_123/power`)?.id).toBe("powerBoard");
    expect(findOperation("GET", `${API_BASE_PATH}/events`)?.id).toBe("listEvents");
    expect(findOperation("GET", `${API_BASE_PATH}/events`, "ws")?.id).toBe("subscribeEvents");
    expect(getOperation("openTunnel").transport).toBe("ws");
  });

  it("prefers a literal segment over a parameter, whatever the order of the table", () => {
    const route = (id: string, path: string, scope: OperationSpec["scope"]): OperationSpec => ({
      id,
      transport: "http",
      method: "GET",
      path,
      scope,
      perBoard: false,
      resend: "safe",
      summary: id,
    });
    const find = operationResolver([
      route("getBoard", `${API_BASE_PATH}/boards/:id`, "agent"),
      route("listSlots", `${API_BASE_PATH}/boards/slots`, "owner"),
    ]);
    expect(find("GET", `${API_BASE_PATH}/boards/slots`)?.id).toBe("listSlots");
    expect(find("GET", `${API_BASE_PATH}/boards/c6-a1b2c3`)?.id).toBe("getBoard");
  });

  it("takes a pathname: a query string is cut off, a trailing slash matches no route", () => {
    expect(findOperation("GET", `${API_BASE_PATH}/boards/x?y=1`)?.id).toBe("getBoard");
    expect(findOperation("GET", `${API_BASE_PATH}/boards?owner=me#top`)?.id).toBe("listBoards");
    expect(findOperation("GET", `${API_BASE_PATH}/boards/c6-a1b2c3/`)).toBeUndefined();
  });

  it("resolves HEAD like GET", () => {
    expect(findOperation("HEAD", "/healthz")?.id).toBe("getHealth");
    expect(findOperation("HEAD", `${API_BASE_PATH}/boards`)?.id).toBe("listBoards");
    expect(findOperation("HEAD", `${API_BASE_PATH}/leases/l_1/power`)).toBeUndefined();
  });

  it("returns undefined for an unregistered route, so the server can deny it", () => {
    expect(findOperation("GET", `${API_BASE_PATH}/accounts`)).toBeUndefined();
    expect(findOperation("PUT", `${API_BASE_PATH}/leases/l_123`)).toBeUndefined();
    expect(findOperation("GET", `${API_BASE_PATH}/leases//log`)).toBeUndefined();
  });
});
