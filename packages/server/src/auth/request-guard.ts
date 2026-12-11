// The network checks in front of every HTTP request and WebSocket upgrade on the TCP port (plan U22, KTD13): the
// `Host` must be one of the farm's own names (a DNS-rebinding guard), the client address is the socket's (proxy
// headers count only from trusted proxies), and cookie-authenticated mutations, sign-in and first run need a
// same-origin `Origin` (CSRF protection). The admin socket has none of this. Documented in
// docs/features/auth-technical.md.

import { isIP } from "node:net";
import { networkInterfaces, hostname as osHostname } from "node:os";
import { BoardyardError } from "@boardyard/shared";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../app.ts";
import { ENV } from "../config.ts";

/**
 * The header that carries the client address to Better Auth (its `ipAddressHeaders`). The guard always replaces
 * whatever a client sent in it, so Better Auth records the address the server saw.
 */
export const CLIENT_IP_HEADER = "x-boardyard-client-ip";

/** Headers a client could forge to look like another address, protocol or host; dropped unless a trusted proxy sent them. */
const FORWARDED_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-real-ip",
  "forwarded",
];

/** The name every farm answers to (docs/spec.md, "Client"). */
export const DEFAULT_HOST_NAME = "boardyard.local";

/** How often a `Host` outside the list may rebuild it from the interface addresses (plan KTD13). */
export const HOSTS_REBUILD_MS = 1000;

/** What the guard learned about a request, as `c.var.client`. */
export type ClientInfo = {
  /** The client's address: the socket's, or the first untrusted one a trusted proxy forwarded. */
  readonly ip: string | null;
  /** True when a trusted proxy says the client reached it over TLS (`X-Forwarded-Proto: https`). */
  readonly tls: boolean;
  /**
   * True when the request carried proxy headers (`X-Forwarded-For` and the like) that were dropped because the
   * socket is not a trusted proxy: `ip` is then the socket's, maybe a proxy BOARDYARD_TRUSTED_PROXY does not list.
   */
  readonly forwardedIgnored?: boolean;
  /** The request's headers without forged proxy headers and with CLIENT_IP_HEADER set: what Better Auth sees. */
  readonly headers: Headers;
  /** The socket's own address, before any proxy header (null when unknown). */
  readonly socketIp?: string | null;
  /** The local port the request arrived on (null when unknown). */
  readonly localPort?: number | null;
  /** True when the socket is a trusted proxy. */
  readonly fromProxy?: boolean;
  /** `X-Forwarded-Port` from a trusted proxy, if it sent one. */
  readonly forwardedPort?: string | null;
};

/** `::ffff:192.168.1.5` as `192.168.1.5`; addresses in lower case. */
export function normalizeAddress(address: string): string {
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  return mapped?.[1] ?? lower;
}

/**
 * The host name of a `Host` header (or an origin's host): lower case, without the port, the brackets of an IPv6
 * address, or a trailing dot. Null when it does not parse as a host.
 */
export function hostnameOf(host: string): string | null {
  if (host === "" || /[\s/?#@\\]/.test(host)) return null;
  try {
    const name = new URL(`http://${host}`).hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
    return name === "" ? null : name.toLowerCase();
  } catch {
    return null;
  }
}

export type AllowedHostsOptions = {
  extraHosts?: readonly string[];
  /** The machine's host name; `os.hostname()` by default. */
  hostname?: () => string;
  /** The interface addresses; those of `os.networkInterfaces()` by default. */
  addresses?: () => readonly string[];
  /** Milliseconds on a monotonic clock, for the rebuild throttle; `performance.now()` by default. */
  now?: () => number;
};

function interfaceAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .flatMap((each) => (each === undefined ? [] : [normalizeAddress(each.address.replace(/%.*$/, ""))]));
}

/**
 * The host names a request may name in `Host` (plan KTD13): the machine's host name and `<hostname>.local`,
 * `boardyard.local`, `localhost`, every interface address, and BOARDYARD_EXTRA_HOSTS. The list is rebuilt when a
 * request names a host outside it, at most once per HOSTS_REBUILD_MS, so an address the machine gained (DHCP, a new
 * interface) is accepted without a restart.
 */
export class AllowedHosts {
  readonly #options: Required<AllowedHostsOptions>;
  #hosts: Set<string>;
  #builtAt: number;

  constructor(options: AllowedHostsOptions = {}) {
    this.#options = {
      extraHosts: options.extraHosts ?? [],
      hostname: options.hostname ?? osHostname,
      addresses: options.addresses ?? interfaceAddresses,
      now: options.now ?? (() => performance.now()),
    };
    this.#hosts = this.#build();
    this.#builtAt = this.#options.now();
  }

  #build(): Set<string> {
    const name = this.#options.hostname().toLowerCase();
    const short = name.split(".")[0] ?? name;
    return new Set(
      [
        name,
        short,
        `${short}.local`,
        DEFAULT_HOST_NAME,
        "localhost",
        "127.0.0.1",
        "::1",
        ...this.#options.addresses(),
        ...this.#options.extraHosts,
      ].filter((host) => host !== ""),
    );
  }

  /** The names allowed now, sorted. */
  list(): string[] {
    return [...this.#hosts].sort();
  }

  /** True when `hostname` (as hostnameOf returns it) is allowed, rebuilding the list once if it is not in it. */
  allows(hostname: string): boolean {
    if (this.#hosts.has(hostname)) return true;
    const now = this.#options.now();
    if (now - this.#builtAt < HOSTS_REBUILD_MS) return false;
    this.#hosts = this.#build();
    this.#builtAt = now;
    return this.#hosts.has(hostname);
  }
}

/** True when `origin` (an `Origin` header) names the same host and port as the request's `Host`. */
export function sameOrigin(origin: string | null | undefined, host: string | null | undefined): boolean {
  if (!origin || !host || origin === "null") return false;
  try {
    const url = new URL(origin);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin.toLowerCase()) return false;
    // The Host parsed with the origin's scheme, so a default port (`:80` for http) compares equal to none.
    return url.host === new URL(`${url.protocol}//${host}`).host;
  } catch {
    return false;
  }
}

/** The socket's remote address, or null outside the Node adapter (a test calling `app.request`). */
function socketAddress(c: Context): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const address = env?.incoming?.socket?.remoteAddress;
  return address === undefined ? null : normalizeAddress(address);
}

function socketLocalPort(c: Context): number | null {
  const env = c.env as { incoming?: { socket?: { localPort?: number } } } | undefined;
  return env?.incoming?.socket?.localPort ?? null;
}

/**
 * The client address: the socket's, or, when the socket is a trusted proxy, the rightmost address of
 * `X-Forwarded-For` that is not a trusted proxy itself.
 */
export function clientAddress(
  remote: string | null,
  forwardedFor: string | null | undefined,
  trusted: ReadonlySet<string>,
): string | null {
  if (remote === null || !trusted.has(remote) || !forwardedFor) return remote;
  const hops = forwardedFor
    .split(",")
    .map((hop) => normalizeAddress(hop.trim()))
    .filter((hop) => isIP(hop) !== 0);
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i] as string;
    if (!trusted.has(hop)) return hop;
  }
  return hops[0] ?? remote;
}

export type GuardOptions = {
  hosts: AllowedHosts;
  /** BOARDYARD_TRUSTED_PROXY. */
  trustedProxies: readonly string[];
};

/**
 * Checks the `Host` of every request (forbidden, naming BOARDYARD_EXTRA_HOSTS, when it is not allowed) and stores
 * the client as `c.var.client`. Runs first, before the principal is resolved.
 */
export function requestGuard(options: GuardOptions) {
  const trusted = new Set(options.trustedProxies.map(normalizeAddress));
  return createMiddleware<AppEnv>(async (c, next) => {
    const host = c.req.header("host") ?? "";
    const name = hostnameOf(host);
    if (name === null || !options.hosts.allows(name)) {
      throw new BoardyardError("forbidden", {
        message:
          name === null
            ? "The request has no valid Host header."
            : `This boardyard server does not answer to the host name ${name}.`,
        hint: `Reach it as ${DEFAULT_HOST_NAME} or by its address, or add the name to ${ENV.extraHosts} in the server's environment.`,
      });
    }
    const remote = socketAddress(c);
    const fromProxy = remote !== null && trusted.has(remote);
    const headers = new Headers(c.req.raw.headers);
    const forwardedFor = headers.get("x-forwarded-for");
    const tls = fromProxy && headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https";
    const forwardedIgnored = !fromProxy && FORWARDED_HEADERS.some((header) => headers.has(header));
    const forwardedPort = fromProxy ? (headers.get("x-forwarded-port")?.split(",")[0]?.trim() ?? null) : null;
    for (const header of FORWARDED_HEADERS) headers.delete(header);
    const ip = clientAddress(remote, forwardedFor, trusted);
    headers.delete(CLIENT_IP_HEADER);
    if (ip !== null) headers.set(CLIENT_IP_HEADER, ip);
    c.set("client", {
      ip,
      tls,
      headers,
      forwardedIgnored,
      socketIp: remote,
      localPort: socketLocalPort(c),
      fromProxy,
      forwardedPort,
    });
    await next();
  });
}

/**
 * `Set-Cookie` values with `Secure` added when the client reached the farm over TLS (through a trusted proxy). Every
 * cookie the server sends goes through it: Better Auth's own `Secure` is off, because v1 serves plain HTTP.
 */
export function withSecureCookies(cookies: readonly string[], tls: boolean): string[] {
  return cookies.map((cookie) => (tls && !/;\s*secure\s*(;|$)/i.test(cookie) ? `${cookie}; Secure` : cookie));
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The public POSTs `by login` sends, which carry no `Origin` because no browser sends them: they need none when they
 * have none. They use no cookie, so a request without `Origin` gains nothing from the owner's session; one with a
 * foreign `Origin` comes from another site's page in a browser and is still refused.
 */
const CLI_POSTS = new Set(["startDeviceAuth", "pollDeviceAuth"]);

/**
 * CSRF protection (plan KTD13), after the scope check: a request needs an `Origin` naming this server's own origin
 * when it is a public POST (sign-in, first run), or when it comes with the owner's session cookie and is a mutation
 * or a WebSocket upgrade. Bearer tokens are not sent by browsers on their own, so token requests need none. The
 * public POSTs of `by login` (CLI_POSTS) need none when they carry none.
 */
export function originGuard() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const operation = c.var.operation;
    const principal = c.var.principal;
    const upgrade = c.req.header("upgrade")?.toLowerCase() === "websocket";
    const unsafe = !SAFE_METHODS.has(c.req.method);
    const exempt = operation !== undefined && CLI_POSTS.has(operation.id) && c.req.header("origin") === undefined;
    const needed =
      !exempt && ((operation?.scope === "public" && unsafe) || (principal?.kind === "session" && (unsafe || upgrade)));
    if (needed) {
      const origin = c.req.header("origin");
      if (!sameOrigin(origin, c.req.header("host"))) {
        throw new BoardyardError("forbidden", {
          message:
            origin === undefined
              ? "This request needs an Origin header naming this server (CSRF protection)."
              : `The request comes from ${origin}, which is not this server (CSRF protection).`,
          hint: "Send it from a page this server serves; agents use a token instead of the owner's session.",
        });
      }
    }
    await next();
  });
}
