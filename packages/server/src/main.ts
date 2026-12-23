#!/usr/bin/env node
// The `boardyard` command (plan U4): `boardyard` or `boardyard serve` runs the server, `boardyard admin …` talks to
// a running one, `boardyard openapi` prints or writes the OpenAPI document. Documented in
// docs/features/server-user.md and docs/features/server-technical.md.

import { realpathSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { EXIT_CODES, InterfaceTypeSchema, SIM_FAMILY } from "@boardyard/shared";
import { createAdaptorServer } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { WebSocket, WebSocketServer } from "ws";
import { runAdmin } from "./admin/cli.ts";
import { stdinSecretReader } from "./admin/reset-password.ts";
import { type AdminSocket, listenAdminSocket } from "./admin/socket.ts";
import { EVENTS_CLOSE } from "./api/events.ts";
import { clearUploads } from "./api/flash.ts";
import { openApiText } from "./api/openapi.ts";
import { SERVER_VERSION } from "./api/version.ts";
import { createApp, type Services } from "./app.ts";
import { type Auth, authResolver, createAuth, credentialCheck, loadAuthSecret } from "./auth/better-auth.ts";
import { DeviceAuthService } from "./auth/device-auth.ts";
import { loadFarmKey } from "./auth/farm-key.ts";
import { adminSocketResolver, nobodyResolver, type PrincipalResolver } from "./auth/principal.ts";
import { LoginLimiter, type LoginLimitOptions } from "./auth/rate-limit.ts";
import { AllowedHosts } from "./auth/request-guard.ts";
import { TokenService, tokenExpiry, tokenOwnerCheck } from "./auth/tokens.ts";
import { WsRegistry } from "./auth/ws-registry.ts";
import { activeLeaseOf, BoardRegistry } from "./boards/registry.ts";
import { BoardActions } from "./cleanup/board-actions.ts";
import { countLeases } from "./cleanup/flash-health.ts";
import { FreeBoardHealthcheck } from "./cleanup/healthcheck.ts";
import { IDLE_BAUD } from "./cleanup/idle-console.ts";
import { type IdleImages, idleImagesIn } from "./cleanup/idle-firmware.ts";
import { type CleanupBoards, CleanupPipeline } from "./cleanup/pipeline.ts";
import { type Clock, systemClock } from "./clock.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { openDatabase } from "./db/client.ts";
import { MigrationError } from "./db/migrate.ts";
import { Repository } from "./db/repository.ts";
import { board } from "./db/schema.ts";
import { LinuxDeviceSource } from "./devices/linux-source.ts";
import { LeasedSimBoards, simDeadlineMs } from "./devices/sim/leased-boards.ts";
import { type DeviceSource, describeEvent } from "./devices/source.ts";
import type { SerialDevice } from "./devices/topology.ts";
import { type UsbReset, usbReset } from "./devices/usb-reset.ts";
import { type Driver, DriverError, withDeadline } from "./drivers/contract.ts";
import { ESP_FAMILY, EspDriver } from "./drivers/esp/driver.ts";
import type { ResetKind } from "./drivers/esp/reset.ts";
import { DriverRegistry } from "./drivers/registry.ts";
import { EventBus } from "./events/bus.ts";
import { HostHealth, type HostHealthOptions } from "./events/host-health.ts";
import { VersionCheck } from "./events/version-check.ts";
import { BoardOperations, resetLinesOf } from "./leases/board-operations.ts";
import type { CleanupHandler } from "./leases/cleanup.ts";
import { LeaseEngine } from "./leases/engine.ts";
import { RestartRecovery } from "./leases/recovery.ts";
import { consoleLogger, type Logger } from "./log.ts";
import { PowerService } from "./power/service.ts";
import { findUhubctl, type PortSwitch } from "./power/uhubctl.ts";
import { PowerVerifier } from "./power/verification.ts";
import { sleep } from "./serial/capture.ts";
import { LeaseRecordings } from "./serial/lease-recordings.ts";
import type { LogicalPort } from "./serial/logical-port.ts";
import { SerialPreview } from "./serial/preview.ts";
import { openSerialportTransport } from "./serial/serialport-transport.ts";
import type { TransportOpener } from "./serial/transport.ts";
import { DEFAULT_WEB_DIR } from "./web.ts";

/** A reason the server does not start, printed as `boardyard: <message>` before exiting 1. */
export class StartupError extends Error {
  override readonly name = "StartupError";
}

export type StartOptions = {
  openTransport?: TransportOpener;
  logger?: Logger;
  clock?: Clock;
  /**
   * Replaces Better Auth's resolver on the TCP port (sessions and agent tokens); tests of other features inject
   * principals with it. The request guard and the account routes stay.
   */
  resolve?: PrincipalResolver;
  /** Replaces the sign-in limit's defaults (LOGIN_LIMIT); tests shorten the delay after a failure. */
  loginLimit?: Partial<LoginLimitOptions>;
  /** Replaces the limit of wrong sign-in codes the owner may enter (LOOKUP_LIMIT of src/auth/device-auth.ts). */
  lookupLimit?: Partial<LoginLimitOptions>;
  /** Where USB devices come from; `boardyard serve` passes the Linux source. Without one, no device is seen. */
  devices?: DeviceSource;
  /**
   * The drivers, most specific first; generic-serial is always added last. None by default, so every tty becomes a
   * generic-serial board; `boardyard serve` passes the esp driver, and tests the fake driver.
   */
  drivers?: readonly Driver[];
  /** The idle firmware images cleanup flashes; by default the files in `config.idleFirmwareDir`. */
  idleImages?: IdleImages;
  /** Starts the healthcheck of free boards (default true); tests that drive it by hand turn it off. */
  healthcheck?: boolean;
  /**
   * Replaces the cleanup pipeline as the engine's cleanup handler (a simulated board's simulator is still released
   * after it); tests of other features pass `resetOnlyCleanup()`. Board actions still go through the pipeline.
   */
  cleanup?: CleanupHandler;
  /** The built web UI the TCP port serves (plan U24); DEFAULT_WEB_DIR, packages/web/dist, by default. */
  webDir?: string;
  /**
   * The `fetch` of the daily version check (plan U28); global `fetch` by default. Tests pass one that fails, so no
   * test asks GitHub.
   */
  fetch?: typeof fetch;
  /** Replaces the host's readings (plan U28); tests pass fixed ones. */
  hostReadings?: Pick<HostHealthOptions, "diskUsage" | "temperature">;
  /**
   * Switches hub port power (plan U29): `boardyard serve` passes uhubctl when it is installed. Without one, no slot's power is verified
   * and no port is ever switched, so no test can switch a real hub's port.
   */
  portSwitch?: PortSwitch;
  /**
   * Resets from the host a USB device that stopped answering (#194), for the ports of leases; `boardyard serve` passes
   * `usbReset` here and to the esp driver. Without one, no device is ever reset, so no test can reset a real one.
   */
  usbReset?: UsbReset;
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
  /** The post-lease cleanup (plan U15). */
  readonly cleanup: CleanupPipeline;
  readonly healthcheck: FreeBoardHealthcheck;
  /** The automatic power verification of slots (plan U29); null without a port switch. */
  readonly powerVerifier: PowerVerifier | null;
  /** The owner's serial preview of boards (plan U25). */
  readonly preview: SerialPreview;
  /** Restart recovery (plan U10): the restart grace, the clock watch, and leases whose board is missing. */
  readonly recovery: RestartRecovery;
  /** The live events of `WS /events`. */
  readonly events: EventBus;
  /** Every open WebSocket by the session or token that opened it (plan KTD13). */
  readonly sockets: WsRegistry;
  /** Better Auth: the owner's account, sessions and agent tokens (plan U22). */
  readonly auth: Auth;
  /** The owner's agent tokens and their expiry schedule (plan U23). */
  readonly tokens: TokenService;
  /**
   * Closes the WebSockets, stops accepting requests, stops the device source and the engine, and closes the
   * database; runs once, however often it is called.
   */
  close(): Promise<void>;
};

/**
 * The libuv thread pool size `boardyard serve` sets when `UV_THREADPOOL_SIZE` is unset: serial writes and control
 * calls of up to seven boards, session log writes and SQLite backups share the pool, whose default is 4 threads. The
 * serial reads run in the tty reader thread (serial/read-worker.ts).
 */
export const THREADPOOL_SIZE = 16;

/**
 * How long a cleanup waits for its board's interface, as after a restart, before its first step fails; a probe
 * that may still link the board extends the wait until it has ended.
 */
export const CLEANUP_PRESENCE_WAIT_MS = 30_000;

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
 * Starts the server: binds the admin socket (the claim on the data directory), opens and migrates the database,
 * sets up accounts (Better Auth with its secret from the data directory), starts the lease engine, then the device
 * source, whose events are logged and handed to the board registry, which reconciles the boards with the first
 * scan; then answers on the admin socket as the owner and serves the app over HTTP, where every request needs an
 * allowed Host and every route but the public ones a session or a token.
 */
export async function startServer(config: Config, options: StartOptions = {}): Promise<RunningServer> {
  const logger = options.logger ?? consoleLogger;
  // First, before the database: a second server on the same data directory must not start a lease engine on it.
  let admin: AdminSocket;
  try {
    admin = await listenAdminSocket(config.adminSocket);
  } catch (error) {
    throw new StartupError(error instanceof Error ? error.message : String(error), { cause: error });
  }

  let database: Awaited<ReturnType<typeof openDatabase>> | undefined;
  let engine: LeaseEngine | undefined;
  let recovery: RestartRecovery | undefined;
  let devices: DeviceSource | undefined;
  let boards: BoardRegistry | undefined;
  let sims: LeasedSimBoards | undefined;
  let recordings: LeaseRecordings | undefined;
  let power: PowerService | undefined;
  let operations: BoardOperations | undefined;
  let pipeline: CleanupPipeline | undefined;
  let healthcheck: FreeBoardHealthcheck | undefined;
  let verifier: PowerVerifier | undefined;
  let preview: SerialPreview | undefined;
  let events: EventBus | undefined;
  let hostHealth: HostHealth | undefined;
  let versionCheck: VersionCheck | undefined;
  let http: Server | undefined;
  let tokens: TokenService | undefined;
  // `@hono/node-server` closes it when the HTTP server closes; shutdown closes its clients first.
  const sockets = new WebSocketServer({ noServer: true });
  const credentials = new WsRegistry();
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= shutdown();
    return closing;
  };
  const shutdown = async () => {
    // WebSockets first: the HTTP server's close waits for them, and `closeAllConnections` does not reach them.
    credentials.stop();
    tokens?.stop();
    hostHealth?.stop();
    versionCheck?.stop();
    await operations?.close();
    await power?.close();
    events?.close();
    // The previews close their sockets with 1001 and give their consoles back before the healthcheck stops.
    preview?.close();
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

    // Every cleanup ends `aborted` from here on, which the engine never applies, so the order below does not matter
    // to the boards being cleaned: they keep `cleaning` with `needs_cleanup` and are cleaned after the next start.
    pipeline?.stop();
    // A running test switches its port back on before it returns.
    await verifier?.stop();
    await healthcheck?.stop();
    await devices?.stop();
    // The registry's aborted probes and eFuse reads return before the engine and the database close.
    boards?.stop();
    await boards?.settled();
    recovery?.stop();
    engine?.stop();
    // Aborted cleanups release their boards and simulators before the database closes.
    await engine?.settled();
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
      // A source without `scan` delivers every change at once, so it is always up to date.
      refresh: async () => (await options.devices?.scan?.()) ?? true,
      switchesPorts: options.portSwitch !== undefined,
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
      // A simulated board's port is not a tty: opening it asserts no line.
      openLines: (boardId, device) =>
        device.tty.startsWith("sim:") ? null : (driverOf(boardId).openLines?.(device.interfaceType) ?? null),
      usbReset: async (boardId, { tty, usbPath }, signal) => {
        const device = registry.interfaceOf(boardId, "usb-serial-jtag");
        if (device === undefined || device.tty !== tty || device.usbPath !== usbPath) return false;
        const outcome = (await options.usbReset?.(device, signal)) ?? "unchanged";
        if (outcome === "unchanged") return false;
        if (outcome === "reset") {
          // The same device number, and often the same tty: unless a scan fell into the 0.3 s without the tty, the
          // device source reports nothing, so the port is told here. One that has its device already ignores it.
          await registry.rescan("a USB reset");
          const back = registry.interfaceOf(boardId, "usb-serial-jtag");
          if (back !== undefined) recordings?.interfaceChanged(boardId, back, true);
        }
        return true;
      },
      // A grant aborts the healthcheck's console (a check, identify, the owner's serial preview), but closing it takes
      // a moment: the lease's port opens once it is closed, not into the tty's lock.
      released: async (boardId) => {
        await healthcheck?.release(boardId);
      },
    });
    recordings = serial;
    const leasePort = async (id: string, boardId: string) => {
      const port = await serial.readyPort(id, boardId);
      const leaseSignal = serial.leaseSignal(id, boardId);
      if (!port || !leaseSignal) throw new Error("The lease has no serial port.");
      return { port, leaseSignal };
    };
    /** Resets through the driver (esptool) with the port lent to it. */
    const driverReset = (
      port: LogicalPort,
      leaseSignal: AbortSignal,
      boardId: string,
      kind: ResetKind,
      abort?: AbortSignal,
      slotId?: string,
    ) =>
      port.yieldTo(
        () =>
          registry.operate(
            boardId,
            "reset",
            30_000,
            (driver, preferred, call) => {
              if (slotId) return driver.reset(preferred, call);
              // The port's USB interface, by USB path and interface number: a board that re-enumerated while the
              // reset waited for it is on a new tty, which the port may not have taken yet.
              const device = registry.interfaceOf(boardId, port.device.interfaceType);
              if (
                !device ||
                device.usbPath !== port.device.usbPath ||
                device.interfaceNumber !== port.device.interfaceNumber
              )
                throw new Error("The tunnel interface disappeared.");
              const target = { port: device.tty, device };
              return kind === "bootloader" ? driver.enterBootloader(target, call) : driver.reset(target, call);
            },
            abort ? AbortSignal.any([abort, leaseSignal]) : leaseSignal,
            { slotId },
          ),
        { kind: "reset", detail: kind },
      );
    const powerService = new PowerService(
      engine,
      {
        present: (boardId) => registry.preferredInterface(boardId) !== undefined,
        // An emulated cycle is the reset `by reset` does: with the driver's line sequence on the open port when it has
        // one for the port's interface, so the log holds the boot from its first byte; else through the driver.
        reset: async (id, boardId, signal, slotId, begin) => {
          const { port, leaseSignal } = await leasePort(id, boardId);
          const lines = resetLinesOf(driverOf(boardId), port, "run");
          // A port whose device left after the route let the cycle in (the lease is reenumerating then, which the route
          // refuses) has nothing to set the lines on: the driver's run waits for the device to come back.
          if (lines === null || port.state !== "open") {
            begin?.();
            await driverReset(port, leaseSignal, boardId, "run", signal, slotId);
            return false;
          }
          const slotDevice = registry.powerInterface(boardId, slotId)?.key;
          const portDevice = port.device;
          const stop = AbortSignal.any([signal, leaseSignal]);
          await port.pulse(lines, (ms) => sleep(clock, ms, stop), "run", begin);
          // Only a scan that read the devices can tell they stayed: after a failed or late one the board is checked.
          const scanned = await registry.rescan("an emulated power cycle");
          await port.settled();
          // The USB device in the slot is the one from before the reset (its key holds the USB device number, which a
          // re-enumeration changes), and so is the port's (a port takes a new device object each time its interface
          // comes back): the same board, as after `by reset`.
          return (
            scanned &&
            slotDevice !== undefined &&
            registry.powerInterface(boardId, slotId)?.key === slotDevice &&
            port.state === "open" &&
            port.device === portDevice
          );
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
        cursor: serial.cursor.bind(serial),
        capturePort: (id, boardId) => serial.readyPort(id, boardId),
        read: (read) => serial.read(read),
      },
      logger,
      options.portSwitch,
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
      operate: (boardId, operation, timeoutMs, run, signal, followLeased) => {
        const sim = simulated.device(boardId);
        if (sim === undefined) return registry.operate(boardId, operation, timeoutMs, run, signal, { followLeased });
        // esptool reaches a simulated board through its RFC2217 loopback (plan KTD16), which is slower per command.
        return withDeadline(
          clock,
          operation,
          simDeadlineMs(timeoutMs),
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
      reserve: (boardId, kind, run) => powerService.withBoard(boardId, kind, run),
    });
    // A reset the tunnel recognised on a UART bridge runs the driver's line sequence on the open port, as
    // `POST /leases/:id/reset` does: the port keeps the agent's writes and the ROM's answers, where an esptool run
    // would hold the tty for a second or more and drop the agent's first SYNCs. On native USB it stays a driver
    // reset, also where the driver has a sequence (`run` on USB-Serial/JTAG): such a reset can come while the board
    // is away in its re-enumeration window, which only the driver waits out.
    const tunnelReset = async (id: string, boardId: string, kind: ResetKind) => {
      const { port, leaseSignal } = await leasePort(id, boardId);
      const lines = port.device.interfaceType === "uart" ? resetLinesOf(driverOf(boardId), port, kind) : null;
      if (lines === null) return driverReset(port, leaseSignal, boardId, kind);
      return port.pulse(lines, (ms) => sleep(clock, ms, leaseSignal), kind);
    };
    const tunnel = {
      port: serial.readyPort.bind(serial),
      leaseSignal: serial.leaseSignal.bind(serial),
      reset: (id: string, boardId: string, kind: ResetKind) =>
        powerService.withBoard(boardId, "tunnel_reset", () => tunnelReset(id, boardId, kind)),
    };
    // Post-lease cleanup (plan U15). A simulated board is reached through its simulator's driver port and
    // console; a USB board through the registry's interfaces.
    const openPort = options.openTransport ?? openSerialportTransport;
    const isSim = (boardId: string) => simulated.definition(boardId) !== undefined;
    const cleanupBoards: CleanupBoards = {
      async operate(boardId, operation, timeoutMs, run, signal) {
        if (!isSim(boardId)) return registry.operate(boardId, operation, timeoutMs, run, signal);
        const driver = drivers.byFamily(ESP_FAMILY);
        const port = await simulated.driverPort(boardId);
        if (driver === undefined || port === undefined) {
          throw new DriverError("failed", operation, `simulated board ${boardId} has no driver port`);
        }
        const device: SerialDevice = {
          key: `sim:${boardId}`,
          slot: "sim",
          hubPath: "",
          port: 0,
          usbPath: boardId,
          interfaceNumber: 0,
          interfaceType: "uart",
          vid: "0000",
          pid: "0000",
          serial: null,
          product: null,
          manufacturer: null,
          driver: null,
          tty: port,
          busnum: 0,
          devnum: 0,
        };
        return withDeadline(
          clock,
          operation,
          simDeadlineMs(timeoutMs),
          (call) => run(driver, { port, device }, call),
          signal,
        );
      },
      console: (boardId) => async (handlers) => {
        if (isSim(boardId)) return simulated.open({ path: `sim:${boardId}`, baud: IDLE_BAUD }, handlers);
        const device = registry.preferredInterface(boardId);
        if (device === undefined) throw new Error(`board ${boardId} has no interface present`);
        const transport = await openPort({ path: device.tty, baud: IDLE_BAUD }, handlers);
        // Opening the tty asserted DTR and RTS; an auto-reset circuit that holds EN low on RTS keeps the chip in
        // reset until the driver's lines release them (on such a board that is one reset).
        const lines = driverOf(boardId).openLines?.(device.interfaceType) ?? null;
        if (lines !== null) {
          try {
            await transport.setLines(lines);
          } catch (error) {
            await transport.close().catch(() => {});
            throw error;
          }
        }
        return transport;
      },
      async begin(boardId) {
        await serial.released(boardId);
        // A heartbeat check or an identify may hold the port of a board the owner asked to clean.
        await healthcheck?.release(boardId);
        if (isSim(boardId)) {
          await simulated.ensure(boardId);
          return () => simulated.release(boardId);
        }
        // A cleanup a restart left starts before the first device scan: wait for the board's interface, unless
        // reconcile() took the board out of `cleaning` (it is not plugged in), which makes the cleanup void. A
        // board the scan's descriptors do not prove (a CH340 without a serial number) is linked by its probe, which
        // may wait in the probe queue past the deadline: the cleanup waits for it as long as it may find the board.
        // A shutdown ends the wait once it has stopped the registry (after the pipeline, which then runs no step):
        // the cleanup runs again after the next start.
        const waitUntil = clock.monotonic() + CLEANUP_PRESENCE_WAIT_MS;
        while (
          !registry.isStopped() &&
          registry.preferredInterface(boardId) === undefined &&
          (clock.monotonic() < waitUntil || registry.awaitsProbe(boardId))
        ) {
          if (
            repo.db.select({ status: board.status }).from(board).where(eq(board.id, boardId)).get()?.status !==
            "cleaning"
          )
            break;
          await new Promise<void>((resolve) => clock.setTimeout(resolve, 250));
        }
        const done = registry.busy(boardId);
        return async () => done();
      },
      replaced: (boardId) => registry.replaceBoard(boardId),
    };
    const images = options.idleImages ?? idleImagesIn(config.idleFirmwareDir);
    const cleanup = new CleanupPipeline({ repo, engine, boards: cleanupBoards, images, clock, logger });
    pipeline = cleanup;
    const replacement = options.cleanup;
    engine.setCleanupHandler(
      replacement === undefined
        ? cleanup
        : {
            async clean(request) {
              try {
                return await replacement.clean(request);
              } finally {
                if (isSim(request.boardId)) await simulated.release(request.boardId);
              }
            },
          },
    );
    countLeases(engine);
    const checks = new FreeBoardHealthcheck({
      repo,
      engine,
      pipeline: cleanup,
      boards: cleanupBoards,
      images,
      present: (boardId) => !isSim(boardId) && registry.preferredInterface(boardId) !== undefined,
      clock,
      logger,
    });
    healthcheck = checks;
    // The automatic power verification (plan U29) runs only with a port switch.
    const portSwitch = options.portSwitch;
    const powerVerifier =
      portSwitch === undefined
        ? undefined
        : new PowerVerifier({
            repo,
            engine,
            ports: portSwitch,
            boards: {
              interfacesOf: (boardId) =>
                isSim(boardId)
                  ? []
                  : InterfaceTypeSchema.options.flatMap((type) => {
                      const device = registry.interfaceOf(boardId, type);
                      return device === undefined ? [] : [{ slot: device.slot, type, usbPath: device.usbPath }];
                    }),
              console: (boardId) => cleanupBoards.console(boardId),
              withConsole: (boardId, use) => checks.withConsole(boardId, use),
              busy: (boardId) => registry.busy(boardId),
            },
            images,
            clock,
            logger,
          });
    verifier = powerVerifier;
    // The owner's serial preview (plan U25): the lease's logical port while a lease holds the board, else the
    // board's console through the healthcheck, which gives it up to whoever needs the port.
    const serialPreview = new SerialPreview({
      clock,
      engine,
      leasePort: (leaseId, boardId) => serial.readyPort(leaseId, boardId),
      console: (boardId, handlers, signal, allowed) => checks.preview(boardId, handlers, signal, allowed),
      board: (boardId) => {
        const row = repo.db
          .select({ status: board.status, needsCleanup: board.needsCleanup, family: board.family })
          .from(board)
          .where(eq(board.id, boardId))
          .get();
        if (row === undefined) return undefined;
        return {
          ...row,
          present: isSim(boardId) || registry.preferredInterface(boardId) !== undefined,
          blinking: checks.isBlinking(boardId),
        };
      },
    });
    preview = serialPreview;
    const boardActions = new BoardActions({
      repo,
      engine,
      pipeline: cleanup,
      healthcheck: checks,
      boards: cleanupBoards,
      images,
      clock,
    });

    // Restart recovery starts the engine: leases and tickets come back with the restart grace, and deadlines from
    // before the restart wait for the clock (plan U10, KTD3).
    const restart = new RestartRecovery({
      engine,
      timesyncDir: config.timesyncDir,
      present: (boardId) => registry.isPresent(boardId),
      logger,
    });
    recovery = restart;
    restart.start();
    if (options.devices !== undefined) {
      devices = options.devices;
      await devices.start((event) => {
        logger.info(describeEvent(event));
        registry.handle(event);
        if (event.type === "removed") powerVerifier?.deviceRemoved(event.device);
        else if (event.type === "hub-added") powerVerifier?.hubAdded(event.hub.path);
      });
    }
    registry.reconcile();
    restart.checkBoards();
    power.recover(logger);
    operations.recover();
    if (options.healthcheck !== false) checks.start();
    // A port a test left off when the server died comes back on before anything else uses the hub.
    await powerVerifier?.recover();
    powerVerifier?.start();
    events = new EventBus(engine.scheduler, repo.db, (error) => logger.error("events:", error));
    // Notifications of the host's disk and temperature, and of new releases (plan U28).
    hostHealth = new HostHealth({
      scheduler: engine.scheduler,
      clock,
      dataDir: config.dataDir,
      logger,
      ...options.hostReadings,
    });
    hostHealth.start();
    versionCheck = new VersionCheck({
      scheduler: engine.scheduler,
      clock,
      current: SERVER_VERSION,
      logger,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    versionCheck.start();

    // Accounts and tokens (plan U22, KTD13).
    const auth = createAuth({ db: repo.db, secret: loadAuthSecret(config.authSecretFile), logger });
    // Who the farm is, for `GET /api/version` and a new token's command (docs/decisions/auth.md).
    const farmKey = loadFarmKey(config.farmKeyFile);
    credentials.start(
      clock,
      credentialCheck(repo.db, () => clock.now()),
      (error) => logger.error("credential sweep:", error),
    );
    // Tokens that expired while the server was down end here, before the first request (plan U23).
    const tokenService = new TokenService({
      db: repo.db,
      auth,
      engine,
      sockets: credentials,
      clock,
      farmId: farmKey.id,
      onError: (error) => logger.error("token expiry:", error),
    });
    tokens = tokenService;
    // A token's request authenticated just before the token ended creates no lease or ticket after it. Not with an
    // injected resolver: its token principals (tests of other features) have no key.
    if (options.resolve === undefined) engine.setOwnerCheck(tokenOwnerCheck);
    // A long lease's until may not pass its token's expiry (plan U27).
    engine.setOwnerExpiry(tokenExpiry);
    tokenService.start();
    let boundPort = config.port;

    const services: Services = {
      dataDir: config.dataDir,
      power,
      ...(powerVerifier === undefined ? {} : { powerVerifier }),
      operations,
      readLog: (read) => serial.read(read),
      tunnel,
      repo,
      engine,
      events,
      retention: serial.retention,
      logCursor: serial.cursor.bind(serial),
      presence: registry,
      boardActions,
      preview: serialPreview,
      host: hostHealth,
      versionCheck,
      auth: {
        auth,
        limiter: new LoginLimiter(clock, options.loginLimit),
        sockets: credentials,
        clock,
        tokens: tokenService,
        deviceAuth: new DeviceAuthService({
          clock,
          tokens: tokenService,
          ...(options.lookupLimit === undefined ? {} : { lookupLimit: options.lookupLimit }),
        }),
        port: () => boundPort,
      },
    };
    const app = createApp({
      resolve: options.resolve ?? authResolver(auth, repo.db),
      services,
      farm: farmKey,
      logger,
      guard: {
        hosts: new AllowedHosts({ extraHosts: config.extraHosts }),
        trustedProxies: config.trustedProxies,
      },
      web: { dir: options.webDir ?? DEFAULT_WEB_DIR },
    });
    admin.serve(createApp({ resolve: adminSocketResolver, services, logger }).fetch);
    // WebSocket upgrades (`WS /events`) go through the same app; `upgradeWebSocket` hands them to `sockets`.
    http = createAdaptorServer({
      fetch: app.fetch,
      websocket: { server: sockets },
    }) as Server;
    const address = await listen(http, config.port, config.host);
    boundPort = address.port;
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
    const url = `http://${host}:${address.port}`;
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
      cleanup,
      healthcheck: checks,
      powerVerifier: powerVerifier ?? null,
      preview: serialPreview,
      recovery: restart,
      events,
      sockets: credentials,
      auth,
      tokens: tokenService,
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
    // stdin is read only by reset-password, and only once it asks.
    let secrets: ReturnType<typeof stdinSecretReader> | undefined;
    const reader = () => {
      secrets ??= stdinSecretReader(process.stdin, process.stderr);
      return secrets;
    };
    try {
      return await runAdmin(rest, {
        env: process.env,
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
        readSecret: (prompt) => reader().read(prompt),
        interactive: process.stdin.isTTY === true,
      });
    } finally {
      secrets?.close();
    }
  }
  if (command === "openapi") {
    const text = openApiText(createApp({ resolve: nobodyResolver, services: null }));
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
    // Hub ports are switched only when uhubctl is installed: without it no slot's power is tested.
    const portSwitch = linux ? await findUhubctl() : undefined;
    if (linux && portSwitch === undefined) {
      consoleLogger.warn("uhubctl is not installed: the power of the slots is not verified, and no port is switched");
    }
    const resetUsb = linux ? usbReset({ logger: consoleLogger }) : undefined;
    server = await startServer(config, {
      drivers: [new EspDriver(resetUsb === undefined ? {} : { usbReset: resetUsb })],
      ...(resetUsb === undefined ? {} : { usbReset: resetUsb }),
      ...(linux ? { devices: new LinuxDeviceSource({ logger: consoleLogger }) } : {}),
      ...(portSwitch === undefined ? {} : { portSwitch }),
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
