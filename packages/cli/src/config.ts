// Where `by` finds its server and token (docs/spec.md, "Client"; plan U17): each from the command line, then the
// environment, then ~/.config/boardyard/config.toml, which is refused on POSIX systems when anyone but its owner
// may read or write it. Documented in docs/features/cli-technical.md.

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { BoardyardError } from "@boardyard/shared";
import { parse as parseToml } from "smol-toml";

/** The server `by` talks to when nothing names one. */
export const DEFAULT_SERVER = "boardyard.local";

/** The configuration file, relative to the home directory. */
export const CONFIG_PATH = join(".config", "boardyard", "config.toml");

/** Permission bits a configuration file may have: read and write for its owner, nothing else. */
const ALLOWED_MODE = 0o600;

export type ConfigInput = {
  /** `--server` and `--token`, when given. */
  flags: { server?: string | undefined; token?: string | undefined };
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  platform: NodeJS.Platform;
};

export type Settings = {
  /** The server's base URL, e.g. `http://boardyard.local/`. */
  server: URL;
  /** The bearer token; null when none was found, and the client then refuses every request but the version check. */
  token: string | null;
  /** Where each value came from, for messages. */
  sources: { server: Source; token: Source | null };
};

export type Source = "flag" | "env" | "config" | "default";

type FileValues = { server?: string; token?: string };

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value.trim();

const configError = (message: string, hint?: string) =>
  new BoardyardError("config_invalid", hint === undefined ? { message } : { message, hint });

/**
 * Reads the configuration file at `path`: undefined when it does not exist. Throws `config_invalid` when its mode
 * lets anyone but its owner read or write it (not checked on Windows, which has no such modes), when it is not TOML,
 * or when `server` or `token` is not a string. Other keys are ignored.
 */
export async function readConfigFile(path: string, platform: NodeJS.Platform): Promise<FileValues | undefined> {
  let mode: number;
  try {
    mode = (await stat(path)).mode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw configError(`${path} cannot be read: ${(error as Error).message}`);
  }
  if (platform !== "win32" && (mode & 0o777 & ~ALLOWED_MODE) !== 0) {
    const octal = (mode & 0o777).toString(8).padStart(4, "0");
    throw configError(
      `${path} has mode ${octal}, so other users may read the token in it; by reads it only with mode 0600 or narrower.`,
      `Run: chmod 600 ${path}`,
    );
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw configError(`${path} cannot be read: ${(error as Error).message}`);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(text);
  } catch (error) {
    throw configError(`${path} is not valid TOML: ${(error as Error).message.split("\n")[0]}`);
  }
  const values: FileValues = {};
  for (const key of ["server", "token"] as const) {
    const value = parsed[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw configError(`${key} in ${path} must be a string, e.g. ${key} = "…".`);
    const trimmed = nonEmpty(value);
    if (trimmed !== undefined) values[key] = trimmed;
  }
  return values;
}

/**
 * The server's base URL from an address as a person writes it: a host (`boardyard.local`), a host and port
 * (`boardyard.local:8080`, `[::1]:8080`), or an `http://` or `https://` URL. Throws `invalid_request` for anything
 * else, naming `source`.
 */
export function serverUrl(address: string, source: string): URL {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `http://${address}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new BoardyardError("invalid_request", {
      message: `Not a server address in ${source}: ${address}. Give a host, host:port, or an http:// URL.`,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BoardyardError("invalid_request", {
      message: `The server address in ${source} must use http or https, not ${url.protocol.slice(0, -1)}.`,
    });
  }
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  url.search = "";
  url.hash = "";
  return url;
}

/**
 * The server and token: `--server`, then `BOARDYARD_SERVER`, then `server` in the configuration file, then
 * `boardyard.local`; `--token`, then `BOARDYARD_TOKEN`, then `token` in the file, else none. The file is read only
 * when a value is still missing after the flags and the environment, so a bad file does not stop a command that
 * names both.
 */
export async function resolveSettings(input: ConfigInput): Promise<Settings> {
  let server: { value: string; source: Source } | undefined;
  let token: { value: string; source: Source } | undefined;
  const flagServer = nonEmpty(input.flags.server);
  const envServer = nonEmpty(input.env.BOARDYARD_SERVER);
  const flagToken = nonEmpty(input.flags.token);
  const envToken = nonEmpty(input.env.BOARDYARD_TOKEN);
  if (flagServer !== undefined) server = { value: flagServer, source: "flag" };
  else if (envServer !== undefined) server = { value: envServer, source: "env" };
  if (flagToken !== undefined) token = { value: flagToken, source: "flag" };
  else if (envToken !== undefined) token = { value: envToken, source: "env" };
  if (server === undefined || token === undefined) {
    const file = await readConfigFile(join(input.home, CONFIG_PATH), input.platform);
    if (server === undefined && file?.server !== undefined) server = { value: file.server, source: "config" };
    if (token === undefined && file?.token !== undefined) token = { value: file.token, source: "config" };
  }
  server ??= { value: DEFAULT_SERVER, source: "default" };
  const where = {
    flag: "--server",
    env: "BOARDYARD_SERVER",
    config: `~/${CONFIG_PATH}`,
    default: "the default",
  } as const;
  return {
    server: serverUrl(server.value, where[server.source]),
    token: token?.value ?? null,
    sources: { server: server.source, token: token?.source ?? null },
  };
}
