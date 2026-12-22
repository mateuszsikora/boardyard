// The HTTP app (plan U4, U22, U24): security headers, the error format, the request guard (Host, client address),
// the principal seam, the scope check and the Origin check in front of every route, the routes, each defined from
// its registry entry, and on the TCP port the web UI. The same app serves TCP and, with the admin principal, no
// guard and no web UI, the admin socket.
// Documented in docs/features/server-technical.md.

import { type LogFormat, type LogRead, OPERATIONS, type OperationSpec, operationResolver } from "@boardyard/shared";
import { OpenAPIHono } from "@hono/zod-openapi";
import { secureHeaders } from "hono/secure-headers";
import { registerAdminRoutes } from "./api/admin.ts";
import { registerBackupRoutes } from "./api/backup.ts";
import { registerBoardActionRoutes } from "./api/board-actions.ts";
import { registerBoardSettingsRoutes } from "./api/board-settings.ts";
import { registerBoardRoutes } from "./api/boards.ts";
import { registerDeviceAuthRoutes } from "./api/device-auth.ts";
import { errorHandler, notFoundHandler, validationHook } from "./api/errors.ts";
import { registerEventRoutes } from "./api/events.ts";
import { registerFlashRoute } from "./api/flash.ts";
import { type LogCursorSource, registerLeaseRoutes } from "./api/leases.ts";
import { registerLogRoute } from "./api/log.ts";
import { registerNotificationRoutes } from "./api/notifications.ts";
import { registerOpenApiRoute } from "./api/openapi.ts";
import { registerPowerRoute } from "./api/power.ts";
import { registerPreviewRoute } from "./api/preview.ts";
import { registerResetRoute } from "./api/reset.ts";
import { registerSimBoards } from "./api/sim-boards.ts";
import { registerSlotRoutes } from "./api/slots.ts";
import { registerTicketRoutes } from "./api/tickets.ts";
import { registerTokenRoutes } from "./api/tokens.ts";
import { registerVersionRoutes, SERVER_VERSION } from "./api/version.ts";
import type { FarmKey } from "./auth/farm-key.ts";
import { registerFirstRunRoutes } from "./auth/first-run.ts";
import { type Principal, type PrincipalResolver, principalMiddleware } from "./auth/principal.ts";
import { type ClientInfo, type GuardOptions, originGuard, requestGuard } from "./auth/request-guard.ts";
import { type AuthServices, registerAuthRoutes } from "./auth/routes.ts";
import { checkRoutesRegistered, scopeMiddleware } from "./auth/scope.ts";
import type { BoardPresence } from "./boards/registry.ts";
import type { BoardActions } from "./cleanup/board-actions.ts";
import type { Repository } from "./db/repository.ts";
import type { ResetKind } from "./drivers/esp/reset.ts";
import type { EventBus } from "./events/bus.ts";
import type { HostHealth } from "./events/host-health.ts";
import type { VersionCheck } from "./events/version-check.ts";
import type { BoardOperations } from "./leases/board-operations.ts";
import type { LeaseEngine } from "./leases/engine.ts";
import { consoleLogger, type Logger } from "./log.ts";
import type { PowerService } from "./power/service.ts";
import type { PowerVerifier } from "./power/verification.ts";
import type { SerialPreview } from "./serial/preview.ts";
import type { LogRetention } from "./serial/retention.ts";
import type { SerialEndpoint } from "./tunnel/endpoint.ts";
import { registerTunnel } from "./tunnel/ws-tunnel.ts";
import { type WebOptions, webUi } from "./web.ts";

/** What the middleware puts on the context for the handlers. */
export type AppEnv = {
  Variables: {
    /** The caller, or null without credentials (only `public` routes then run). */
    principal: Principal | null;
    /** The registry entry of the route, once the scope check found it. */
    operation: OperationSpec;
    /** The client as the request guard saw it; absent on the admin socket. */
    client: ClientInfo | undefined;
  };
};

/**
 * The state the handlers work on: the database, the lease engine, the live events for `WS /events`, where each
 * board's session log ends, and which board interfaces are present (the board
 * registry, plan U6; without one, every board that is not `offline` counts as present). Without `operations`,
 * flash and reset answer `board_unavailable`; without `readLog`, log reads do.
 */
export type Services = {
  dataDir: string;
  repo: Repository;
  engine: LeaseEngine;
  events: EventBus;
  retention: LogRetention;
  logCursor: LogCursorSource;
  power?: PowerService;
  /** The automatic power verification (plan U29); absent without a port switch. */
  powerVerifier?: PowerVerifier;
  /** Flash and reset as lease operations (plan U13). */
  operations?: BoardOperations;
  /** Reads a board's session log of a lease (plan U8), for `GET /leases/:id/log`. */
  readLog?: (options: {
    leaseId: string;
    boardId: string;
    format: LogFormat;
    since?: string;
    limit?: number;
    tail?: number;
  }) => Promise<LogRead>;
  tunnel?: {
    leaseSignal(id: string, boardId: string): AbortSignal | undefined;
    port(id: string, boardId: string): Promise<SerialEndpoint | undefined>;
    reset(id: string, boardId: string, kind: ResetKind): Promise<unknown>;
  };
  presence?: BoardPresence;
  /** The owner's board actions (plan U15); absent in route tests that do not need them. */
  boardActions?: BoardActions;
  /** The owner's serial preview (plan U25); without it, `WS /boards/:id/preview` answers `board_unavailable`. */
  preview?: SerialPreview;
  /** Accounts and tokens (plan U22, U23): Better Auth, the sign-in limit, the WebSockets by credential, tokens. */
  auth?: AuthServices;
  /** The host's disk and temperature (plan U28); without it, `GET /settings/host` reads neither. */
  host?: HostHealth;
  /** The daily check for a newer release (plan U28); without it, `GET /settings/host` has no latest version. */
  versionCheck?: VersionCheck;
};

export type AppOptions = {
  resolve: PrincipalResolver;
  /** Null builds an app whose handlers must not run: the OpenAPI document needs the routes only. */
  services: Services | null;
  version?: string;
  /** The farm's key, which names the farm in `GET /api/version`; absent on the admin socket and in the document. */
  farm?: FarmKey;
  logger?: Logger;
  /** The operation registry; tests pass a smaller one to see the startup check fail. */
  operations?: readonly OperationSpec[];
  /**
   * The Host check, the client address and the Origin check of the TCP port (plan KTD13). Absent on the admin
   * socket, whose file mode is its authentication, and in tests of single routes.
   */
  guard?: GuardOptions;
  /** The built web UI (plan U24), served on every GET outside the API; absent on the admin socket and in tests. */
  web?: WebOptions;
};

/**
 * Content-Security-Policy and the other headers of the spec's security NFR. HSTS is off: v1 serves plain HTTP on
 * the home network, and HSTS on a host that later serves HTTP again would lock browsers out of it.
 */
const SECURITY_HEADERS = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
    objectSrc: ["'none'"],
  },
  xFrameOptions: "DENY",
  strictTransportSecurity: false,
});

/**
 * Builds the app. Throws UnregisteredRouteError when a route is missing from `operations`, so no route without a
 * scope can ship (plan KTD13).
 */
export function createApp(options: AppOptions): OpenAPIHono<AppEnv> {
  const operations = options.operations ?? OPERATIONS;
  const version = options.version ?? SERVER_VERSION;
  const services = () => {
    if (options.services === null) throw new Error("createApp: this app was built without services");
    return options.services;
  };
  const app = new OpenAPIHono<AppEnv>({ defaultHook: validationHook });
  app.onError(errorHandler(options.logger ?? consoleLogger));
  app.notFound(notFoundHandler);
  app.use("*", SECURITY_HEADERS);
  if (options.guard !== undefined) app.use("*", requestGuard(options.guard));
  app.use("*", principalMiddleware(options.resolve));
  app.use("*", scopeMiddleware(operationResolver(operations)));
  if (options.guard !== undefined) app.use("*", originGuard());
  if (options.web !== undefined) app.use("*", webUi(options.web));

  registerVersionRoutes(app, version, options.farm);
  registerFirstRunRoutes(app, services);
  registerAuthRoutes(app, services);
  registerTokenRoutes(app, services);
  registerDeviceAuthRoutes(app, services);
  registerBoardRoutes(app, services);
  registerLeaseRoutes(app, services);
  registerPowerRoute(app, services);
  registerFlashRoute(app, services);
  registerResetRoute(app, services);
  registerLogRoute(app, services);
  registerTunnel(app, services);
  registerTicketRoutes(app, services);
  registerEventRoutes(app, services);
  registerNotificationRoutes(app, services);
  registerSimBoards(app, services);
  registerAdminRoutes(app, services, version);
  registerBackupRoutes(app, services, version);
  registerBoardActionRoutes(app, services);
  registerBoardSettingsRoutes(app, services);
  registerSlotRoutes(app, services);
  registerPreviewRoute(app, services);
  registerOpenApiRoute(app);

  checkRoutesRegistered(app.routes, operations);
  return app;
}
