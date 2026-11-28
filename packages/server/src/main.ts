#!/usr/bin/env node
// The `boardyard` command (plan U4): `boardyard` or `boardyard serve` runs the server, `boardyard admin …` talks to
// a running one, `boardyard openapi` prints or writes the OpenAPI document. Documented in
// docs/features/server-user.md and docs/features/server-technical.md.

import { realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { EXIT_CODES } from "@boardyard/shared";
import { getRequestListener } from "@hono/node-server";
import { runAdmin } from "./admin/cli.ts";
import { type AdminSocket, listenAdminSocket } from "./admin/socket.ts";
import { openApiText } from "./api/openapi.ts";
import { SERVER_VERSION } from "./api/version.ts";
import { createApp } from "./app.ts";
import { OPEN_MODE_REFUSAL, openModeResolver, openModeWarning } from "./auth/open-mode.ts";
import { adminSocketResolver, type PrincipalResolver } from "./auth/principal.ts";
import type { Clock } from "./clock.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { openDatabase } from "./db/client.ts";
import { MigrationError } from "./db/migrate.ts";
import { Repository } from "./db/repository.ts";
import { LeaseEngine } from "./leases/engine.ts";
import { consoleLogger, type Logger } from "./log.ts";

/** A reason the server does not start, printed as `boardyard: <message>` before exiting 1. */
export class StartupError extends Error {
  override readonly name = "StartupError";
}

export type StartOptions = {
  logger?: Logger;
  clock?: Clock;
  /** Replaces open mode's resolver on the HTTP server; tests inject several principals with it. */
  resolve?: PrincipalResolver;
};

export type RunningServer = {
  /** `http://<host>:<port>` as bound; the port is the real one when the configuration said 0. */
  readonly url: string;
  readonly port: number;
  readonly adminSocket: string;
  readonly engine: LeaseEngine;
  readonly repo: Repository;
  /** Stops accepting requests, stops the engine, and closes the database. */
  close(): Promise<void>;
};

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
 * (the claim on the data directory), opens and migrates the database, starts the lease engine, then answers on the
 * admin socket as the owner and serves the app over HTTP. Logs the open-mode warning once it listens.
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
  let http: Server | undefined;
  const close = async () => {
    await Promise.all([
      admin.close(),
      http === undefined
        ? undefined
        : new Promise<void>((resolve) => {
            http?.close(() => resolve());
            http?.closeAllConnections();
          }),
    ]);
    engine?.stop();
    database?.close();
  };

  try {
    database = await openDatabase({ dataDir: config.dataDir });
    const repo = new Repository(database.db);
    engine = new LeaseEngine({
      repo,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      onError: (error) => logger.error("lease engine:", error),
    });
    engine.start();
    const services = { repo, engine };
    const app = createApp({ resolve: options.resolve ?? openModeResolver, services, logger });
    admin.serve(createApp({ resolve: adminSocketResolver, services, logger }).fetch);
    http = createServer(getRequestListener(app.fetch));
    const address = await listen(http, config.port, config.host);
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
    const url = `http://${host}:${address.port}`;
    logger.warn(openModeWarning(url));
    logger.info(`boardyard ${SERVER_VERSION} listening on ${url}; admin socket ${config.adminSocket}`);
    return { url, port: address.port, adminSocket: config.adminSocket, engine, repo, close };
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
  let server: RunningServer;
  try {
    server = await startServer(loadConfig(process.env));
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
