// The operation registry (plan KTD13): every HTTP and WebSocket route of the server, with its ID, method,
// path, and scope. The server's scope middleware fails closed on any `/api` route missing here, and the
// parity tests check that the CLI and MCP cover every agent operation. A new route is added here first.

import type { ErrorCode } from "./errors.ts";
import { AUTH_BASE_PATH } from "./schemas/auth.ts";
import { API_BASE_PATH } from "./schemas/version.ts";

/**
 * `agent`: an agent token or an owner session. `owner`: an owner session or the admin socket.
 * `public`: no credentials at all (the health check, the version, first run, sign-in, and starting and polling a
 * sign-in of `by` through the browser).
 */
export type OperationScope = "public" | "agent" | "owner";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** See `OperationSpec.resend`. */
export type ResendRule = "safe" | "with-idempotency-key" | "never";

export interface OperationSpec {
  /** Stable ID: the OpenAPI operationId and the name the parity tests use. */
  readonly id: string;
  /** `ws` routes are WebSocket upgrades of a GET. */
  readonly transport: "http" | "ws";
  readonly method: HttpMethod;
  /** Full path in Hono syntax, `:name` for parameters. */
  readonly path: string;
  readonly scope: OperationScope;
  /** True for per-board lease operations, which take the `board` parameter (plan KTD22). */
  readonly perBoard: boolean;
  /**
   * Whether a client may send the same request again on its own, after a retryable error or an answer that never
   * arrived (always a bounded number of times):
   * - `safe`: a repeat has the same effect as the first request.
   * - `with-idempotency-key`: safe only when the request carries IDEMPOTENCY_KEY_HEADER and the repeat the same
   *   key (`createLease`, plan KTD11); without the header a repeat may create a second lease or ticket.
   * - `never`: a repeat runs the operation again (reset, power, flash).
   */
  readonly resend: ResendRule;
  /**
   * The error that answers a repeat of a request that had already succeeded, for an operation whose success
   * ends what its ID names: the server refuses every request for an ended lease or ticket (docs/spec.md, "Rules"),
   * so a repeated release is answered `lease_ended` with reason `released`. `isDoneAnswer` tells that answer from
   * a real failure.
   */
  readonly doneAnswer?: { readonly code: ErrorCode; readonly reason: string };
  readonly summary: string;
}

const api = (path: string) => `${API_BASE_PATH}${path}`;
/** A Better Auth route, served by Better Auth's handler under AUTH_BASE_PATH (plan U22). */
const auth = (path: string) => `${AUTH_BASE_PATH}${path}`;

export const OPERATIONS = [
  {
    id: "getVersion",
    transport: "http",
    method: "GET",
    path: "/api/version",
    scope: "public",
    resend: "safe",
    perBoard: false,
    summary: "Server version and the supported client range",
  },
  {
    id: "getHealth",
    transport: "http",
    method: "GET",
    path: "/healthz",
    scope: "public",
    resend: "safe",
    perBoard: false,
    summary: "Liveness check for the container healthcheck",
  },
  {
    id: "getFirstRun",
    transport: "http",
    method: "GET",
    path: api("/first-run"),
    scope: "public",
    resend: "safe",
    perBoard: false,
    summary: "Whether the owner account still has to be created",
  },
  {
    id: "completeFirstRun",
    transport: "http",
    method: "POST",
    path: api("/first-run"),
    scope: "public",
    resend: "never",
    perBoard: false,
    summary: "Create the owner account on an empty install and sign in",
  },
  {
    id: "previewFirstRunRestore",
    transport: "http",
    method: "POST",
    path: api("/first-run/restore/preview"),
    scope: "public",
    resend: "safe",
    perBoard: false,
    summary: "On an empty install, list what restoring a backup file would write, writing nothing",
  },
  {
    id: "restoreFirstRun",
    transport: "http",
    method: "POST",
    path: api("/first-run/restore"),
    scope: "public",
    resend: "never",
    perBoard: false,
    summary: "On an empty install, restore a backup file, its owner account included, instead of creating the account",
  },
  {
    id: "signIn",
    transport: "http",
    method: "POST",
    path: auth("/sign-in/email"),
    scope: "public",
    resend: "never",
    perBoard: false,
    summary: "Sign the owner in with email and password (Better Auth)",
  },
  {
    id: "signOut",
    transport: "http",
    method: "POST",
    path: auth("/sign-out"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "End the owner's browser session (Better Auth)",
  },
  {
    id: "getSession",
    transport: "http",
    method: "GET",
    path: auth("/get-session"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "The owner's session and account (Better Auth)",
  },
  {
    id: "getOpenApi",
    transport: "http",
    method: "GET",
    path: api("/openapi.json"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "The OpenAPI document of this API",
  },
  {
    id: "listBoards",
    transport: "http",
    method: "GET",
    path: api("/boards"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "List boards",
  },
  {
    id: "getBoard",
    transport: "http",
    method: "GET",
    path: api("/boards/:id"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "Board details and recent lease history",
  },
  {
    id: "createLease",
    transport: "http",
    method: "POST",
    path: api("/leases"),
    scope: "agent",
    resend: "with-idempotency-key",
    perBoard: false,
    summary: "Request a lease: 201 with a lease or 202 with a ticket",
  },
  {
    id: "listLeases",
    transport: "http",
    method: "GET",
    path: api("/leases"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "List leases, e.g. the caller's active ones",
  },
  {
    id: "getLease",
    transport: "http",
    method: "GET",
    path: api("/leases/:id"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "Lease state and expiry times",
  },
  {
    id: "renewLease",
    transport: "http",
    method: "POST",
    path: api("/leases/:id/renew"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "Renew a lease explicitly",
  },
  {
    id: "releaseLease",
    transport: "http",
    method: "DELETE",
    path: api("/leases/:id"),
    scope: "agent",
    resend: "safe",
    doneAnswer: { code: "lease_ended", reason: "released" },
    perBoard: false,
    summary: "Release a lease",
  },
  {
    id: "resetBoard",
    transport: "http",
    method: "POST",
    path: api("/leases/:id/reset"),
    scope: "agent",
    resend: "never",
    perBoard: true,
    summary: "Reset a leased board, normally or into the bootloader",
  },
  {
    id: "powerBoard",
    transport: "http",
    method: "POST",
    path: api("/leases/:id/power"),
    scope: "agent",
    resend: "never",
    perBoard: true,
    summary: "Power a leased board off, on, or cycle it",
  },
  {
    id: "flashBoard",
    transport: "http",
    method: "POST",
    path: api("/leases/:id/flash"),
    scope: "agent",
    resend: "never",
    perBoard: true,
    summary: "Flash an uploaded image, optionally with a capture",
  },
  {
    id: "readLog",
    transport: "http",
    method: "GET",
    path: api("/leases/:id/log"),
    scope: "agent",
    resend: "safe",
    perBoard: true,
    summary: "Read a board's session serial log",
  },
  {
    id: "openTunnel",
    transport: "ws",
    method: "GET",
    path: api("/leases/:id/tunnel"),
    scope: "agent",
    resend: "safe",
    perBoard: true,
    summary: "RFC2217 stream to a leased board",
  },
  {
    id: "getTicket",
    transport: "http",
    method: "GET",
    path: api("/tickets/:id"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "Ticket state and queue position",
  },
  {
    id: "heartbeatTicket",
    transport: "http",
    method: "POST",
    path: api("/tickets/:id/heartbeat"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "Keep a ticket alive",
  },
  {
    id: "cancelTicket",
    transport: "http",
    method: "DELETE",
    path: api("/tickets/:id"),
    scope: "agent",
    resend: "safe",
    doneAnswer: { code: "ticket_cancelled", reason: "client" },
    perBoard: false,
    summary: "Leave the queue",
  },
  {
    id: "listEvents",
    transport: "http",
    method: "GET",
    path: api("/events"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "Events after a cursor",
  },
  {
    id: "subscribeEvents",
    transport: "ws",
    method: "GET",
    path: api("/events"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "Live events",
  },
  {
    id: "getStatus",
    transport: "http",
    method: "GET",
    path: api("/status"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Active leases of every mode and the queue, to check before an update",
  },
  {
    id: "forceReleaseLease",
    transport: "http",
    method: "POST",
    path: api("/leases/:id/force-release"),
    scope: "owner",
    resend: "safe",
    doneAnswer: { code: "lease_ended", reason: "revoked_by_user" },
    perBoard: false,
    summary: "End any lease as the owner (revoked_by_user)",
  },
  {
    id: "getSettings",
    transport: "http",
    method: "GET",
    path: api("/settings"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Lease settings in force",
  },
  {
    id: "updateSettings",
    transport: "http",
    method: "PATCH",
    path: api("/settings"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Change lease settings",
  },
  {
    id: "exportBackup",
    transport: "http",
    method: "GET",
    path: api("/backup"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Export settings, board settings and odometers, power results, token hashes and the account as one file",
  },
  {
    id: "previewBackupImport",
    transport: "http",
    method: "POST",
    path: api("/backup/preview"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "List what importing a backup file would change, writing nothing",
  },
  {
    id: "importBackup",
    transport: "http",
    method: "POST",
    path: api("/backup/import"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Merge a backup file into this farm; the account and active leases stay as they are",
  },
  {
    id: "defineSimBoard",
    transport: "http",
    method: "POST",
    path: api("/sim-boards"),
    scope: "owner",
    resend: "never",
    perBoard: false,
    summary: "Define a simulated ESP board",
  },
  {
    id: "listSimBoards",
    transport: "http",
    method: "GET",
    path: api("/sim-boards"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "List simulated board definitions",
  },
  {
    id: "removeSimBoard",
    transport: "http",
    method: "DELETE",
    path: api("/sim-boards/:id"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Remove a simulated board definition",
  },
  {
    id: "getLogUsage",
    transport: "http",
    method: "GET",
    path: api("/settings/logs"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Session log usage and retention limits",
  },
  {
    id: "updateLogLimits",
    transport: "http",
    method: "PATCH",
    path: api("/settings/logs"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Change session log retention limits",
  },
  {
    id: "getHostSettings",
    transport: "http",
    method: "GET",
    path: api("/settings/host"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Host health thresholds, the version check, and what the host reads now",
  },
  {
    id: "updateHostSettings",
    transport: "http",
    method: "PATCH",
    path: api("/settings/host"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Change the host health thresholds or turn the version check on or off",
  },
  {
    id: "listNotifications",
    transport: "http",
    method: "GET",
    path: api("/notifications"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "The owner's notifications, newest first, with the unread count",
  },
  {
    id: "readNotification",
    transport: "http",
    method: "POST",
    path: api("/notifications/:id/read"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Mark one notification read",
  },
  {
    id: "readAllNotifications",
    transport: "http",
    method: "POST",
    path: api("/notifications/read-all"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Mark every notification read",
  },
  {
    id: "retryBoard",
    transport: "http",
    method: "POST",
    path: api("/boards/:id/retry"),
    scope: "owner",
    resend: "never",
    perBoard: false,
    summary: "Probe a board again and clean it, e.g. after error or unreachable",
  },
  {
    id: "rebaselineBoard",
    transport: "http",
    method: "POST",
    path: api("/boards/:id/rebaseline"),
    scope: "owner",
    resend: "never",
    perBoard: false,
    summary: "Take a new eFuse baseline and clean the board, e.g. after tainted",
  },
  {
    id: "enableBoard",
    transport: "http",
    method: "POST",
    path: api("/boards/:id/enable"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Return a board to the pool",
  },
  {
    id: "disableBoard",
    transport: "http",
    method: "POST",
    path: api("/boards/:id/disable"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Exclude a board from the pool",
  },
  {
    id: "cleanBoard",
    transport: "http",
    method: "POST",
    path: api("/boards/:id/clean"),
    scope: "owner",
    resend: "never",
    perBoard: false,
    summary: "Run a post-lease cleanup by hand: full, reset or idle",
  },
  {
    id: "flashTestBoard",
    transport: "http",
    method: "POST",
    path: api("/boards/:id/flash-test"),
    scope: "owner",
    resend: "never",
    perBoard: false,
    summary: "Run the deep flash test on an ESP board that is not leased",
  },
  {
    id: "identifyBoard",
    transport: "http",
    method: "POST",
    path: api("/boards/:id/identify"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Make a free board blink its LED, or stop it",
  },
  {
    id: "getBoardSettings",
    transport: "http",
    method: "GET",
    path: api("/boards/:id/settings"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "A board's settings: tags, note, eFuse protection, don't power off, cleanup, pool, LED",
  },
  {
    id: "updateBoardSettings",
    transport: "http",
    method: "PATCH",
    path: api("/boards/:id/settings"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Change a board's settings",
  },
  {
    id: "holdBoard",
    transport: "http",
    method: "POST",
    path: api("/boards/:id/hold"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Put a manual hold on a board: a lease of the owner with no deadline, released with DELETE /leases/:id",
  },
  {
    id: "startDeviceAuth",
    transport: "http",
    method: "POST",
    path: api("/device-auth"),
    scope: "public",
    resend: "never",
    perBoard: false,
    summary: "Start a sign-in of by through the browser: a code for the owner to enter and a secret to poll with",
  },
  {
    id: "pollDeviceAuth",
    transport: "http",
    method: "POST",
    path: api("/device-auth/token"),
    scope: "public",
    resend: "safe",
    perBoard: false,
    summary: "Poll a sign-in: pending, denied, expired, or approved with the new token",
  },
  {
    id: "lookupDeviceAuth",
    transport: "http",
    method: "POST",
    path: api("/device-auth/lookup"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "The sign-in request of a code: who asks, from where, and the token it replaces",
  },
  {
    id: "approveDeviceAuth",
    transport: "http",
    method: "POST",
    path: api("/device-auth/approve"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary:
      "Approve a sign-in request; its next poll creates the token. A repeat under the same name answers it again",
  },
  {
    id: "denyDeviceAuth",
    transport: "http",
    method: "POST",
    path: api("/device-auth/deny"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Deny a sign-in request; a repeat answers it again",
  },
  {
    id: "listTokens",
    transport: "http",
    method: "GET",
    path: api("/tokens"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Every agent token with its last use and active leases, never the token itself",
  },
  {
    id: "createToken",
    transport: "http",
    method: "POST",
    path: api("/tokens"),
    scope: "owner",
    resend: "never",
    perBoard: false,
    summary: "Create an agent token; the token and the command that saves it are in this answer only",
  },
  {
    id: "revokeToken",
    transport: "http",
    method: "DELETE",
    path: api("/tokens/:id"),
    scope: "owner",
    resend: "safe",
    doneAnswer: { code: "not_found", reason: "token_revoked" },
    perBoard: false,
    summary: "Revoke an agent token: end its leases and tickets and close its WebSockets",
  },
  {
    id: "revokeOwnToken",
    transport: "http",
    method: "DELETE",
    path: api("/token"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary:
      "Revoke the token of this request (by logout): refused while it holds leases or queued tickets, unless force=true ends them",
  },
  {
    id: "listSlots",
    transport: "http",
    method: "GET",
    path: api("/slots"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Every slot of the hubs plugged in now, empty ones included, with its power and the board in it",
  },
  {
    id: "verifySlotPower",
    transport: "http",
    method: "POST",
    path: api("/slots/:id/power/verify"),
    scope: "owner",
    resend: "never",
    perBoard: false,
    summary: "Test again whether a slot's hub cuts power: switch its port off for 2 s under the free board in it",
  },
  {
    id: "previewBoard",
    transport: "ws",
    method: "GET",
    path: api("/boards/:id/preview"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Live read-only serial preview of a board; it never writes and never counts as lease activity",
  },
  {
    id: "listTickets",
    transport: "http",
    method: "GET",
    path: api("/tickets"),
    scope: "agent",
    resend: "safe",
    perBoard: false,
    summary: "The caller's tickets waiting in the queue, or every owner's with owner=all, in queue order",
  },
  {
    id: "removeTicket",
    transport: "http",
    method: "POST",
    path: api("/tickets/:id/remove"),
    scope: "owner",
    resend: "safe",
    doneAnswer: { code: "ticket_cancelled", reason: "owner" },
    perBoard: false,
    summary: "Remove any ticket from the queue as the owner",
  },
  {
    id: "readSessionLog",
    transport: "http",
    method: "GET",
    path: api("/leases/:id/session-log"),
    scope: "owner",
    resend: "safe",
    perBoard: false,
    summary: "Read the session log of any lease as the owner, ended leases included; never lease activity",
  },
  {
    id: "resetPassword",
    transport: "http",
    method: "POST",
    path: api("/admin/reset-password"),
    scope: "owner",
    resend: "never",
    perBoard: false,
    summary: "Set the owner's password and sign out every session (boardyard admin only)",
  },
] as const satisfies readonly OperationSpec[];

/**
 * The ID of a route in the registry, e.g. `getLease`. Not to be confused with OperationIdSchema in
 * schemas/common.ts, the ID of a running flash, reset, or power operation.
 */
export type RouteId = (typeof OPERATIONS)[number]["id"];

/**
 * True when `error` answers a repeat of `operation` that had already succeeded (`OperationSpec.doneAnswer`), e.g.
 * `lease_ended` with reason `released` after a resent `releaseLease`: the client reports success, not the error.
 */
export function isDoneAnswer(
  operation: OperationSpec,
  error: { readonly code: string; readonly reason?: string | undefined },
): boolean {
  const done = operation.doneAnswer;
  return done !== undefined && error.code === done.code && error.reason === done.reason;
}

const byId = new Map<string, OperationSpec>(OPERATIONS.map((operation) => [operation.id, operation]));

export function getOperation(id: RouteId): OperationSpec {
  // Every RouteId is a key of byId by construction.
  return byId.get(id) as OperationSpec;
}

export type FindOperation = (
  method: string,
  path: string,
  transport?: OperationSpec["transport"],
) => OperationSpec | undefined;

/**
 * Builds the lookup findOperation uses, over any table of routes (the registry, or a test's own). Paths are
 * split into segments once and sorted most specific first: when several routes match a request, the one with
 * the fewest `:param` segments wins, so a literal such as `/boards/slots` is never taken by `/boards/:id`.
 * test/operations.test.ts refuses two registry routes that this order cannot tell apart. A `HEAD` request
 * resolves like `GET` on the same path, so `wget --spider` on `/healthz` finds `getHealth`.
 */
export function operationResolver(operations: readonly OperationSpec[]): FindOperation {
  const routes = operations
    .map((operation) => {
      const parts = operation.path.split("/");
      return { operation, parts, params: parts.filter((part) => part.startsWith(":")).length };
    })
    .sort((a, b) => a.params - b.params);
  return (method, path, transport = "http") => {
    const wanted = transport === "http" && method === "HEAD" ? "GET" : method;
    // A pathname only: a query string or fragment is cut off; a trailing slash is kept, so `/boards/` matches no
    // route, as in Hono's default strict routing.
    const parts = path.replace(/[?#].*$/s, "").split("/");
    return routes.find(
      (route) =>
        route.operation.transport === transport &&
        route.operation.method === wanted &&
        route.parts.length === parts.length &&
        route.parts.every((part, i) => {
          const actual = parts[i] ?? "";
          return part.startsWith(":") ? actual.length > 0 : part === actual;
        }),
    )?.operation;
  };
}

/** The operation a request is for, or undefined when no route matches (the server then denies it). */
export const findOperation: FindOperation = operationResolver(OPERATIONS);
