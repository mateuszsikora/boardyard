// The web UI on the server's port (plan U24): the files `vite build` wrote to packages/web/dist, and index.html for
// every other page path, so the SPA's own routes (`/login`, `/boards/…`) load on a reload too. Runs after the
// request guard, the principal and the scope check, for GET and HEAD outside the API only; the API keeps its own
// not_found. Documented in docs/features/server-technical.md.

import { readFile, stat } from "node:fs/promises";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BoardyardError } from "@boardyard/shared";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "./app.ts";
import { isApiPath } from "./auth/scope.ts";

/** Where `pnpm --filter @boardyard/web build` writes the web UI, next to this server's source tree. */
export const DEFAULT_WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "dist");

/** Content types of the files a Vite build holds. */
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** Vite names the files under `assets/` by their content hash, so a browser may keep them for good. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/** The web UI is not in `dir`: a server run from a checkout without `pnpm --filter @boardyard/web build`. */
export function webNotBuilt(dir: string): BoardyardError {
  return new BoardyardError("not_found", {
    message: `The web UI is not built: ${dir} has no index.html.`,
    hint: "Run pnpm --filter @boardyard/web build in the repository, or run the container image, which holds the web UI.",
  });
}

/**
 * The file of `dir` that `path` names, or null when the path leaves `dir` (`..`, an encoded separator, a NUL) or
 * does not decode.
 */
export function fileOf(dir: string, path: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const root = resolve(dir);
  const file = resolve(root, `.${decoded}`);
  return file.startsWith(root + sep) ? file : null;
}

/** The modification time of `file` when it is a regular file, else null. */
async function regularFile(file: string): Promise<Date | null> {
  try {
    const info = await stat(file);
    return info.isFile() ? info.mtime : null;
  } catch {
    return null;
  }
}

/**
 * True when `ifModifiedSince` (an HTTP date) equals `modified`, to the second HTTP dates carry. Only equality: a
 * file older than the browser's copy is another build too (an image rolled back to an older version), and its
 * index.html names other assets.
 */
export function notModified(ifModifiedSince: string | undefined, modified: Date): boolean {
  if (ifModifiedSince === undefined) return false;
  const since = Date.parse(ifModifiedSince);
  return !Number.isNaN(since) && Math.floor(modified.getTime() / 1000) * 1000 === since;
}

export type WebOptions = {
  /** The built web UI: index.html and assets/. */
  dir: string;
};

/**
 * Serves the web UI from `options.dir` for GET and HEAD requests outside the API (`isApiPath`): a file that exists
 * as itself, with a year-long `Cache-Control` under `/assets/` and `no-cache` elsewhere; a missing path with a file
 * extension as `not_found`, so a missing script is never answered with HTML; any other path as index.html, which
 * the SPA's router renders. Without index.html, page paths answer `not_found` naming the build command. Every file
 * carries `Last-Modified`, and a request whose `If-Modified-Since` names that same time gets `304` without a body.
 */
export function webUi(options: WebOptions) {
  const dir = resolve(options.dir);
  return createMiddleware<AppEnv>(async (c, next) => {
    const method = c.req.method;
    const path = c.req.path;
    if ((method !== "GET" && method !== "HEAD") || isApiPath(path)) {
      await next();
      return;
    }
    const asked = fileOf(dir, path);
    const askedModified = asked === null ? null : await regularFile(asked);
    let file: string;
    let cache: string;
    let modified: Date | null;
    if (asked !== null && askedModified !== null) {
      file = asked;
      modified = askedModified;
      cache = path.startsWith("/assets/") ? IMMUTABLE : "no-cache";
    } else if (extname(path) !== "") {
      await next();
      return;
    } else {
      file = resolve(dir, "index.html");
      cache = "no-cache";
      modified = await regularFile(file);
      if (modified === null) throw webNotBuilt(dir);
    }
    c.header("content-type", CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
    c.header("cache-control", cache);
    c.header("last-modified", modified.toUTCString());
    if (notModified(c.req.header("if-modified-since"), modified)) return c.body(null, 304);
    const body = await readFile(file);
    c.header("content-length", String(body.byteLength));
    return method === "HEAD" ? c.body(null, 200) : c.body(new Uint8Array(body), 200);
  });
}
