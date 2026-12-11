// Where `by` finds its server and token (docs/spec.md, "Client"; plan U17): each from the command line, then the
// environment, then ~/.config/boardyard/config.toml, which is refused on POSIX systems when anyone but its owner
// may read or write it. `by login` and `by logout` change the file (`updateConfigFile`): a temporary file of mode
// 0600 renamed over it. Documented in docs/features/cli-technical.md.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BoardyardError } from "@boardyard/shared";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

/** The server `by` talks to when nothing names one. */
export const DEFAULT_SERVER = "boardyard.local";

/** The configuration file, relative to the home directory. */
export const CONFIG_PATH = join(".config", "boardyard", "config.toml");

/** The configuration file as messages name it. */
export const CONFIG_SHOWN = "~/.config/boardyard/config.toml";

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
  sources: { server: Source; token: TokenSource | null };
  /** The file's `server` and `token` when the file was read and exists. */
  file?: FileValues;
};

export type Source = "flag" | "env" | "config" | "default";

/** Where a token came from: there is no default token. */
export type TokenSource = Exclude<Source, "default">;

/** `farm` is the ID of the farm the token belongs to (src/farm.ts), which `by login` saves. */
export type FileValues = { server?: string; token?: string; farm?: string };

/** Where a value came from, as messages name it. */
export const SOURCE_NAMES = {
  flag: "--server",
  env: "BOARDYARD_SERVER",
  config: CONFIG_SHOWN,
  default: "the default",
} as const;

/** Where a token came from, as messages name it. */
export const TOKEN_SOURCE_NAMES = { flag: "--token", env: "BOARDYARD_TOKEN", config: CONFIG_SHOWN } as const;

/** `value` trimmed, or undefined when it is missing or blank. */
export const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value.trim();

const configError = (message: string, hint?: string) =>
  new BoardyardError("config_invalid", hint === undefined ? { message } : { message, hint });

/**
 * Reads the configuration file at `path`: undefined when it does not exist. Throws `config_invalid` when its mode
 * lets anyone but its owner read or write it (not checked on Windows, which has no such modes), when it is not TOML,
 * or when `server`, `token` or `farm` is not a string. Other keys are ignored.
 */
export async function readConfigFile(
  path: string,
  platform: NodeJS.Platform,
  options: { checkMode?: boolean } = {},
): Promise<FileValues | undefined> {
  const table = await readConfigTable(path, platform, options);
  if (table === undefined) return undefined;
  const values: FileValues = {};
  for (const key of ["server", "token", "farm"] as const) {
    const value = table[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw configError(`${key} in ${path} must be a string, e.g. ${key} = "…".`);
    const trimmed = nonEmpty(value);
    if (trimmed !== undefined) values[key] = trimmed;
  }
  return values;
}

/**
 * Every key of the configuration file at `path`; undefined when it does not exist. `checkMode: false` skips the
 * mode check, for `by login`, which writes a file of mode 0600 in its place anyway.
 */
async function readConfigTable(
  path: string,
  platform: NodeJS.Platform,
  options: { checkMode?: boolean },
): Promise<Record<string, unknown> | undefined> {
  let mode: number;
  try {
    mode = (await stat(path)).mode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw configError(`${path} cannot be read: ${(error as Error).message}`);
  }
  if (options.checkMode !== false && platform !== "win32" && (mode & 0o777 & ~ALLOWED_MODE) !== 0) {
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
  try {
    return parseToml(text);
  } catch (error) {
    throw configError(`${path} is not valid TOML: ${(error as Error).message.split("\n")[0]}`);
  }
}

/**
 * Sets (a string) or removes (null) `server`, `token` and `farm` in the configuration file under `home`, keeping its other
 * keys; comments and the order of keys are not kept. The directory is created when missing, and the file is written
 * as a temporary file of mode 0600 beside it, then renamed over it, so a reader never sees half a file and the token
 * is never readable by others. Throws `config_invalid` when that fails or the file is not TOML.
 */
export async function updateConfigFile(
  home: string,
  platform: NodeJS.Platform,
  changes: { server?: string | null; token?: string | null; farm?: string | null },
): Promise<string> {
  const path = join(home, CONFIG_PATH);
  const table = (await readConfigTable(path, platform, { checkMode: false })) ?? {};
  for (const key of ["server", "token", "farm"] as const) {
    const value = changes[key];
    if (value === null) delete table[key];
    else if (value !== undefined) table[key] = value;
  }
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temporary, stringifyToml(table), { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw configError(`${path} cannot be written: ${(error as Error).message}`);
  }
  return path;
}

/**
 * Throws `config_invalid` unless the configuration file's directory under `home` exists or can be created, and can
 * be written: `by login` checks this before the owner approves anything.
 */
export async function checkConfigWritable(home: string): Promise<void> {
  const dir = dirname(join(home, CONFIG_PATH));
  const probe = join(dir, `.by-login-${randomBytes(4).toString("hex")}.tmp`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(probe, "", { mode: 0o600 });
  } catch (error) {
    throw configError(
      `${dir} cannot be written, so by login could not save the token: ${(error as Error).message}`,
      "Make the directory writable, or create a token in the farm's web UI (Tokens) and pass it in BOARDYARD_TOKEN.",
    );
  } finally {
    await rm(probe, { force: true }).catch(() => {});
  }
}

/** True when `a` and `b` name the same farm (docs/decisions/cli.md): the same address once normalized by serverUrl. */
export const sameFarm = (a: URL, b: URL): boolean => a.href === b.href;

/** The farm the configuration file's token belongs to: its `server`, else the default. */
export const fileFarm = (file: FileValues): URL => serverUrl(file.server ?? DEFAULT_SERVER, CONFIG_SHOWN);

/** `fileFarm`, or null when the file's `server` is not an address: then the token is no farm's that `by` can name. */
export function farmOfFile(file: FileValues): URL | null {
  try {
    return fileFarm(file);
  } catch {
    return null;
  }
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
  let token: { value: string; source: TokenSource } | undefined;
  const flagServer = nonEmpty(input.flags.server);
  const envServer = nonEmpty(input.env.BOARDYARD_SERVER);
  const flagToken = nonEmpty(input.flags.token);
  const envToken = nonEmpty(input.env.BOARDYARD_TOKEN);
  if (flagServer !== undefined) server = { value: flagServer, source: "flag" };
  else if (envServer !== undefined) server = { value: envServer, source: "env" };
  if (flagToken !== undefined) token = { value: flagToken, source: "flag" };
  else if (envToken !== undefined) token = { value: envToken, source: "env" };
  let file: FileValues | undefined;
  if (server === undefined || token === undefined) {
    file = await readConfigFile(join(input.home, CONFIG_PATH), input.platform);
    if (server === undefined && file?.server !== undefined) server = { value: file.server, source: "config" };
    if (token === undefined && file?.token !== undefined) token = { value: file.token, source: "config" };
  }
  server ??= { value: DEFAULT_SERVER, source: "default" };
  return {
    server: serverUrl(server.value, SOURCE_NAMES[server.source]),
    token: token?.value ?? null,
    sources: { server: server.source, token: token?.source ?? null },
    ...(file === undefined ? {} : { file }),
  };
}
