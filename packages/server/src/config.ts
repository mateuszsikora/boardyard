// The server's configuration, read from the environment with defaults, so a normal install needs no file
// (plan U4). Documented in docs/features/server-user.md and docs/features/server-technical.md.

import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Defaults of the environment variables below. */
export const CONFIG_DEFAULTS = {
  dataDir: "/data",
  host: "0.0.0.0",
  port: 80,
  /** The host's systemd-timesyncd state directory, bind-mounted read-only into the container (plan KTD3). */
  timesyncDir: "/run/systemd/timesync",
} as const;

/** File name of the admin socket in the data directory (plan KTD23). */
export const ADMIN_SOCKET_FILE = "admin.sock";

/** File name of Better Auth's secret in the data directory, generated on the first start (plan KTD13). */
export const AUTH_SECRET_FILE = "auth-secret";

/** File name of the farm's Ed25519 key in the data directory, generated on the first start (src/auth/farm-key.ts). */
export const FARM_KEY_FILE = "farm-key";

/** The environment variables the server reads. */
export const ENV = {
  dataDir: "BOARDYARD_DATA_DIR",
  host: "BOARDYARD_HOST",
  port: "BOARDYARD_PORT",
  extraHosts: "BOARDYARD_EXTRA_HOSTS",
  trustedProxy: "BOARDYARD_TRUSTED_PROXY",
  idleFirmwareDir: "BOARDYARD_IDLE_FIRMWARE_DIR",
  timesyncDir: "BOARDYARD_TIMESYNC_DIR",
} as const;

/**
 * Where the idle firmware images are without BOARDYARD_IDLE_FIRMWARE_DIR: `firmware/idle/dist` of the checkout or
 * installed tree this server runs from, where `firmware/idle/build.sh` writes them.
 */
export const DEFAULT_IDLE_FIRMWARE_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "firmware",
  "idle",
  "dist",
);

export type Config = {
  /** SQLite database, its backups, the admin socket, and (later) session logs. */
  dataDir: string;
  /** Address the HTTP server listens on. */
  host: string;
  /** TCP port of the HTTP server; 0 picks a free one (tests). */
  port: number;
  /**
   * Host names the server answers to besides its own (the host name, `boardyard.local`, `localhost` and its
   * interface addresses), e.g. `boardyard.lan`; lower case, without a port (plan KTD13).
   */
  extraHosts: readonly string[];
  /**
   * Addresses of reverse proxies (Caddy) whose `X-Forwarded-For` and `X-Forwarded-Proto` the server believes; from
   * anyone else those headers are dropped (plan KTD13).
   */
  trustedProxies: readonly string[];
  /** `<dataDir>/admin.sock`. */
  adminSocket: string;
  /** `<dataDir>/auth-secret`. */
  authSecretFile: string;
  /** `<dataDir>/farm-key`. */
  farmKeyFile: string;
  /** The idle firmware images, `boardyard-idle-<chip>.bin` (plan U15). */
  idleFirmwareDir: string;
  /**
   * Where systemd-timesyncd creates its `synchronized` file once the system clock is synchronized; restart
   * recovery waits for it before it enforces deadlines from before a restart (plan KTD3, U10).
   */
  timesyncDir: string;
};

/** A configuration value the server cannot use. The entry point prints the message and exits 1. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

type Env = Readonly<Record<string, string | undefined>>;

/** The value of `name`, or undefined when it is unset or empty (`FOO=` in a compose file means unset). */
function read(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

/** A host name: letters, digits and hyphens in dot-separated labels. */
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** The comma-separated values of `name`, trimmed, without empty ones. */
function list(env: Env, name: string): string[] {
  return (read(env, name) ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "");
}

/** The data directory alone, for `boardyard admin`, which needs nothing else. */
export function dataDirFrom(env: Env): string {
  return read(env, ENV.dataDir) ?? CONFIG_DEFAULTS.dataDir;
}

/** Reads the configuration from `env`. Throws a ConfigError naming the variable when a value is invalid. */
export function loadConfig(env: Env = process.env): Config {
  const dataDir = dataDirFrom(env);
  const host = read(env, ENV.host) ?? CONFIG_DEFAULTS.host;
  const portText = read(env, ENV.port);
  let port: number = CONFIG_DEFAULTS.port;
  if (portText !== undefined) {
    port = /^\d{1,5}$/.test(portText) ? Number(portText) : Number.NaN;
    if (!(port >= 0 && port <= 65535)) {
      throw new ConfigError(`${ENV.port} must be a TCP port number from 0 to 65535; got "${portText}".`);
    }
  }
  return {
    dataDir,
    host,
    port,
    extraHosts: list(env, ENV.extraHosts).map((name) => {
      const host = name.toLowerCase().replace(/\.$/, "");
      if (!HOST_NAME.test(host) && isIP(host) === 0) {
        throw new ConfigError(
          `${ENV.extraHosts} must list host names or IP addresses without a port, separated by commas; got "${name}".`,
        );
      }
      return host;
    }),
    trustedProxies: list(env, ENV.trustedProxy).map((address) => {
      if (isIP(address) === 0) {
        throw new ConfigError(
          `${ENV.trustedProxy} must list IP addresses of reverse proxies, separated by commas; got "${address}".`,
        );
      }
      return address.toLowerCase();
    }),
    adminSocket: join(dataDir, ADMIN_SOCKET_FILE),
    authSecretFile: join(dataDir, AUTH_SECRET_FILE),
    farmKeyFile: join(dataDir, FARM_KEY_FILE),
    idleFirmwareDir: read(env, ENV.idleFirmwareDir) ?? DEFAULT_IDLE_FIRMWARE_DIR,
    timesyncDir: read(env, ENV.timesyncDir) ?? CONFIG_DEFAULTS.timesyncDir,
  };
}
