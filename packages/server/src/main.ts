#!/usr/bin/env node
// The `boardyard` command (plan U4): `boardyard` or `boardyard serve` runs the server, `boardyard admin …` talks to
// a running one, `boardyard openapi` prints or writes the OpenAPI document. Documented in
// docs/features/server-user.md and docs/features/server-technical.md.

import { realpathSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { EXIT_CODES, SIM_FAMILY } from "@boardyard/shared";
import { createAdaptorServer } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { WebSocket, WebSocketServer } from "ws";
import { runAdmin } from "./admin/cli.ts";
import { type AdminSocket, listenAdminSocket } from "./admin/socket.ts";
import { EVENTS_CLOSE } from "./api/events.ts";
import { clearUploads } from "./api/flash.ts";
import { openApiText } from "./api/openapi.ts";
import { SERVER_VERSION } from "./api/version.ts";
import { createApp, type Services } from "./app.ts";
import { OPEN_MODE_REFUSAL, openModeResolver, openModeWarning } from "./auth/open-mode.ts";
import { adminSocketResolver, type PrincipalResolver } from "./auth/principal.ts";
import { activeLeaseOf, BoardRegistry } from "./boards/registry.ts";
import { type Clock, systemClock } from "./clock.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { openDatabase } from "./db/client.ts";
import { MigrationError } from "./db/migrate.ts";
import { Repository } from "./db/repository.ts";
import { board } from "./db/schema.ts";
import { LinuxDeviceSource } from "./devices/linux-source.ts";
import { LeasedSimBoards } from "./devices/sim/leased-boards.ts";
import { type DeviceSource, describeEvent } from "./devices/source.ts";
import { type Driver, withDeadline } from "./drivers/contract.ts";
import { ESP_FAMILY, EspDriver } from "./drivers/esp/driver.ts";
import type { ResetKind } from "./drivers/esp/reset.ts";
import { DriverRegistry } from "./drivers/registry.ts";
import { EventBus } from "./events/bus.ts";
import { BoardOperations } from "./leases/board-operations.ts";
import { resetOnlyCleanup } from "./leases/cleanup.ts";
import { LeaseEngine } from "./leases/engine.ts";
import { consoleLogger, type Logger } from "./log.ts";
import { PowerService } from "./power/service.ts";
import { LeaseRecordings } from "./serial/lease-recordings.ts";
import { openSerialportTransport } from "./serial/serialport-transport.ts";
import type { TransportOpener } from "./serial/transport.ts";

/** A reason the server does not start, printed as `boardyard: <message>` before exiting 1. */
export class StartupError extends Error {
  override readonly name = "StartupError";
}

export type StartOptions = {
  openTransport?: TransportOpener;
  logger?: Logger;
  clock?: Clock;
  /** Replaces open mode's resolver on the HTTP server; tests inject several principals with it. */
  resolve?: PrincipalResolver;
  /** Where USB devices come from; `boardyard serve` passes the Linux source. Without one, no device is seen. */
  devices?: DeviceSource;
  /**
   * The drivers, most specific first; generic-serial is always added last. None by default, so every tty becomes a
   * generic-serial board; `boardyard serve` passes the esp driver, and tests the fake driver.
   */
  drivers?: readonly Driver[];
};

export type RunningServer = {
  /** `http://<host>:<port>` as bound; the port is the real one when the configuration said 0. */
  readonly url: string;
  readonly port: number;
  readonly adminSocket: string;
  readonly engine: LeaseEngine;
  readonly repo: Repository;
  readonly devices: DeviceSource | null;
  /** Turns device events into boards (plan U6). */
  readonly boards: BoardRegistry;
  readonly sims: LeasedSimBoards;
  readonly recordings: LeaseRecordings;
  /** The live events of `WS /events`. */
  readonly events: EventBus;
  /**
   * Closes the WebSockets, stops accepting requests, stops the device source and the engine, and closes the
   * database; runs once, however often it is called.
   */
  close(): Promise<void>;
};

/**
 * The libuv thread pool size `boardyard serve` sets when `UV_THREADPOOL_SIZE` is unset: serial reads and control
 * calls of up to seven boards, session log writes and SQLite backups share the pool, whose default is 4 threads.
 */
export const THREADPOOL_SIZE = 16;

/** How long a shutdown waits for WebSocket clients to answer the close frame before it cuts them off. */
export const WEBSOCKET_CLOSE_GRACE_MS = 1000;

/**
 * Closes every WebSocket of `server` with `1001`, waits up to `graceMs` for the clients to answer, then terminates
 * the ones left (a dead network, a client that stopped reading), so a shutdown never waits on a client. An upgrade
 * that completes from now on is terminated at once.
 */
async function closeWebSockets(server: WebSocketServer, graceMs: number): Promise<void> {
  server.on("connection", (socket) => socket.terminate());
  const open = [...server.clients];
  for (const socket of open) socket.close(EVENTS_CLOSE.shutdown.code, EVENTS_CLOSE.shutdown.reason);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(
      open.map((socket) =>
        socket.readyState === WebSocket.CLOSED
          ? undefined
          : new Promise<void>((resolve) => socket.once("close", () => resolve())),
      ),
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs);
    }),
  ]);
  clearTimeout(timer);
  for (const socket of server.clients) socket.terminate();
}

function listen(server: Server, port: number, host: string): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server.address() as AddressInfo);
    });
  });
}

/**
 * Starts the server: refuses without BOARDYARD_INSECURE_OPEN=1 (M1 has no authentication), binds the admin socket
 * (the claim on the data directory), opens and migrates the database, starts the lease engine, then the device
 * source, whose events are logged and handed to the board registry, which reconciles the boards with the first
 * scan; then answers on the admin socket as the owner and serves the app over HTTP. Logs the open-mode warning
 * once it listens.
 */
export async function startServer(config: Config, options: StartOptions = {}): Promise<RunningServer> {
  const logger = options.logger ?? consoleLogger;
  if (!config.insecureOpen) throw new StartupError(OPEN_MODE_REFUSAL);
  // First, before the database: a second server on the same data directory must not start a lease engine on it.
  let admin: AdminSocket;
  try {
    admin = await listenAdminSocket(config.adminSocket);
  } catch (error) {
    throw new StartupError(error instanceof Error ? error.message : String(error), { cause: error });
  }

  let database: Awaited<ReturnType<typeof openDatabase>> | undefined;
  let engine: LeaseEngine | undefined;
  let devices: DeviceSource | undefined;
  let boards: BoardRegistry | undefined;
  let sims: LeasedSimBoards | undefined;
  let recordings: LeaseRecordings | undefined;
  let power: PowerService | undefined;
  let operations: BoardOperations | undefined;
  let events: EventBus | undefined;
  let http: Server | undefined;
  // `@hono/node-server` closes it when the HTTP server closes; shutdown closes its clients first.
  const sockets = new WebSocketServer({ noServer: true });
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= shutdown();
    return closing;
  };
  const shutdown = async () => {
    // WebSockets first: the HTTP server's close waits for them, and `closeAllConnections` does not reach them.
    await operations?.close();
    await power?.close();
    events?.close();
    await closeWebSockets(sockets, WEBSOCKET_CLOSE_GRACE_MS);
    await Promise.all([
      admin.close(),
      http === undefined
        ? undefined
        : new Promise<void>((resolve) => {
            http?.close(() => resolve());
            http?.closeAllConnections();
          }),
    ]);

    await devices?.stop();
    // The registry's aborted probes and eFuse reads return before the engine and the database close.
    boards?.stop();
    await boards?.settled();
    engine?.stop();
    await recordings?.close();
    await sims?.close();
    database?.close();
  };

  try {
    database = await openDatabase({ dataDir: config.dataDir });
    await clearUploads(config.dataDir);
    const repo = new Repository(database.db);
    const simulated = new LeasedSimBoards(repo.db, config.dataDir, (id, detail) => {
      if (closing || !engine) return;
      const lease = activeLeaseOf(repo.db, id);
      if (!lease) return;
      engine.setBoardStatus(id, "error", detail);
      engine.endLease(lease.id, "board_error", { boardId: id, detail });
    });
    sims = simulated;
    engine = new LeaseEngine({
      cleanup: resetOnlyCleanup((id) => simulated.release(id)),
      repo,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      onError: (error) => logger.error("lease engine:", error),
    });
    const drivers = new DriverRegistry(options.drivers ?? []);
    const clock = options.clock ?? systemClock;
    const registry = new BoardRegistry({
      verifyLateReturn: (leaseId, boardId, slotId, expected) => {
        void powerService
          .verifyLateReturn(leaseId, boardId, slotId, expected)
          .catch((error) => logger.warn(`Late power return of ${boardId}: ${error}`));
      },
      repo,
      engine,
      onInterface: (boardId, device, present, previous) =>
        recordings?.interfaceChanged(boardId, device, present, previous),
      drivers,
      clock,
      logger,
    });
    boards = registry;
    const serial = new LeaseRecordings({
      dataDir: config.dataDir,
      repo,
      engine,
      logger,
      clock,
      open: (settings, handlers) =>
        settings.path.startsWith("sim:")
          ? simulated.open(settings, handlers)
          : (options.openTransport ?? openSerialportTransport)(settings, handlers),
      preferredInterface: (boardId) => registry.preferredInterface(boardId) ?? simulated.device(boardId),
    });
    recordings = serial;
    const reset = async (id: string, boardId: string, kind: ResetKind, abort?: AbortSignal, slotId?: string) => {
      const port = await serial.readyPort(id, boardId);
      const leaseSignal = serial.leaseSignal(id, boardId);
      if (!port || !leaseSignal) throw new Error("The lease has no serial port.");
      return port.yieldTo(
        () =>
          registry.operate(
            boardId,
            "reset",
            30_000,
            (driver, preferred, call) => {
              if (slotId) return driver.reset(preferred, call);
              const device = registry.interfaceOf(boardId, port.device.interfaceType);
              if (!device || device.tty !== port.device.tty) throw new Error("The tunnel interface disappeared.");
              const target = { port: device.tty, device };
              return kind === "bootloader" ? driver.enterBootloader(target, call) : driver.reset(target, call);
            },
            abort ? AbortSignal.any([abort, leaseSignal]) : leaseSignal,
            slotId,
          ),
        { kind: "reset", detail: kind },
      );
    };

    const powerService = new PowerService(
      engine,
      {
        present: (boardId) => registry.preferredInterface(boardId) !== undefined,
        reset: async (id, boardId, signal, slotId) => {
          await reset(id, boardId, "run", signal, slotId);
        },
        fingerprint: async (id, boardId, slotId, signal) => {
          const port = await serial.readyPort(id, boardId);
          const device = registry.powerInterface(boardId, slotId);
          if (!device || port?.state === "yielded") return undefined;
          const verify = () => registry.identifyPowerInterface(boardId, device, signal);
          const verified = port ? (await port.yieldTo(verify)).value : await verify();
          if (!verified) return undefined;
          const reopened = await serial.readyPort(id, boardId);
          if (!reopened || (reopened.device.usbPath === verified.device.usbPath && reopened.state !== "open"))
            return undefined;
          return registry.preferredInterface(boardId, slotId)?.key === verified.device.key
            ? verified.fingerprint
            : undefined;
        },
      },
      logger,
    );
    power = powerService;
    /** A board's driver; a simulated board is an ESP board on the esp driver (plan U36). */
    const driverOf = (boardId: string): Driver => {
      const family = repo.db.select({ family: board.family }).from(board).where(eq(board.id, boardId)).get()?.family;
      const name = family === SIM_FAMILY ? ESP_FAMILY : family;
      return (name === undefined ? undefined : drivers.byFamily(name)) ?? drivers.fallback;
    };
    operations = new BoardOperations(engine, {
      port: serial.readyPort.bind(serial),
      leaseSignal: serial.leaseSignal.bind(serial),
      cursor: serial.cursor.bind(serial),
      driver: driverOf,
      operate: (boardId, operation, timeoutMs, run, signal) => {
        const sim = simulated.device(boardId);
        if (sim === undefined) return registry.operate(boardId, operation, timeoutMs, run, signal);
        // esptool reaches a simulated board through its RFC2217 loopback (plan KTD16).
        return withDeadline(
          clock,
          operation,
          timeoutMs,
          async (call) => {
            const port = await simulated.driverPort(boardId);
            if (port === undefined) throw new Error(`the simulator of ${boardId} is not running`);
            const device = { ...sim, key: sim.tty, slot: "", hubPath: "", port: 0, vid: "", pid: "" };
            const target = {
              port,
              device: {
                ...device,
                serial: null,
                product: null,
                manufacturer: null,
                driver: null,
                busnum: 0,
                devnum: 0,
              },
            };
            return run(driverOf(boardId), target, call);
          },
          signal,
        );
      },
      read: (read) => serial.read(read),
      reserve: (boardId, run) => powerService.withBoard(boardId, run),
    });
    const tunnel = {
      port: serial.readyPort.bind(serial),
      leaseSignal: serial.leaseSignal.bind(serial),
      reset: (id: string, boardId: string, kind: ResetKind) =>
        powerService.withBoard(boardId, () => reset(id, boardId, kind)),
    };
    engine.start();
    if (options.devices !== undefined) {
      devices = options.devices;
      await devices.start((event) => {
        logger.info(describeEvent(event));
        registry.handle(event);
      });
    }
    registry.reconcile();
    power.recover(logger);
    operations.recover();
    events = new EventBus(engine.scheduler, repo.db, (error) => logger.error("events:", error));

    const services: Services = {
      dataDir: config.dataDir,
      power,
      operations,
      readLog: (read) => serial.read(read),
      tunnel,
      repo,
      engine,
      events,
      retention: serial.retention,
      logCursor: serial.cursor.bind(serial),
      presence: registry,
    };
    const app = createApp({ resolve: options.resolve ?? openModeResolver, services, logger });
    admin.serve(createApp({ resolve: adminSocketResolver, services, logger }).fetch);
    // WebSocket upgrades (`WS /events`) go through the same app; `upgradeWebSocket` hands them to `sockets`.
    http = createAdaptorServer({
      fetch: app.fetch,
      websocket: { server: sockets },
    }) as Server;
    const address = await listen(http, config.port, config.host);
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
    const url = `http://${host}:${address.port}`;
    logger.warn(openModeWarning(url));
    logger.info(`boardyard ${SERVER_VERSION} listening on ${url}; admin socket ${config.adminSocket}`);
    return {
      url,
      port: address.port,
      adminSocket: config.adminSocket,
      engine,
      repo,
      devices: devices ?? null,
      boards: registry,
      sims: simulated,
      recordings: serial,
      events,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

const HELP = `Usage: boardyard [serve]           Run the server (configuration from BOARDYARD_* variables).
       boardyard admin <command>   Owner commands for the running server; boardyard admin --help lists them.
       boardyard openapi [--out FILE]  Print the OpenAPI document, or write it to FILE.
`;

/** Runs the `boardyard` command line; resolves to the exit code, or never for `serve`, which runs until a signal. */
export async function main(args: readonly string[]): Promise<number> {
  const [command = "serve", ...rest] = args;
  if (command === "admin") {
    return runAdmin(rest, {
      env: process.env,
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    });
  }
  if (command === "openapi") {
    const text = openApiText(createApp({ resolve: openModeResolver, services: null }));
    if (rest.length === 0) process.stdout.write(text);
    else if (rest[0] === "--out" && rest.length === 2) writeFileSync(rest[1] as string, text);
    else {
      process.stderr.write(HELP);
      return EXIT_CODES.usage;
    }
    return EXIT_CODES.ok;
  }
  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(HELP);
    return EXIT_CODES.ok;
  }
  if (command !== "serve" || rest.length > 0) {
    process.stderr.write(HELP);
    return EXIT_CODES.usage;
  }
  // Read by libuv when the pool is first used, which nothing has done yet: module loading does not use it.
  process.env.UV_THREADPOOL_SIZE ||= String(THREADPOOL_SIZE);
  let server: RunningServer;
  try {
    const config = loadConfig(process.env);
    const linux = process.platform === "linux";
    server = await startServer(config, {
      drivers: [new EspDriver()],
      ...(linux ? { devices: new LinuxDeviceSource({ logger: consoleLogger }) } : {}),
    });
    if (!linux) {
      consoleLogger.warn(`device detection is off: it reads Linux sysfs and udev, and this is ${process.platform}`);
    }
  } catch (error) {
    // These carry a message written for the owner; anything else is a bug or an environment problem, logged with
    // its stack (a file system without WAL mode, a port in use).
    if (error instanceof StartupError || error instanceof ConfigError || error instanceof MigrationError) {
      process.stderr.write(`boardyard: ${error.message}\n`);
    } else consoleLogger.error("boardyard could not start", error);
    return EXIT_CODES.error;
  }
  return new Promise((resolve) => {
    const stop = (signal: string) => {
      consoleLogger.info(`${signal}: shutting down`);
      server.close().then(
        () => resolve(EXIT_CODES.ok),
        (error: unknown) => {
          consoleLogger.error("shutdown failed", error);
          resolve(EXIT_CODES.error);
        },
      );
    };
    process.once("SIGTERM", () => stop("SIGTERM"));
    process.once("SIGINT", () => stop("SIGINT"));
  });
}

/**
 * True when this file is the program Node runs. `import.meta.main` exists from Node 24.2; on 24.0 and 24.1 the
 * path of the entry script (through the bin shim's symlinks) is compared with this module's instead.
 */
function isEntryPoint(): boolean {
  const main = (import.meta as { main?: boolean }).main;
  if (main !== undefined) return main;
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      consoleLogger.error("boardyard failed", error);
      process.exitCode = EXIT_CODES.error;
    },
  );
}
