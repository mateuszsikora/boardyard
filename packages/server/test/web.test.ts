import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ErrorBodySchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { AllowedHosts } from "../src/auth/request-guard.ts";
import { DEFAULT_WEB_DIR, fileOf } from "../src/web.ts";
import { tempDir } from "./db/helpers.ts";
import { MemoryLogger } from "./helpers.ts";

const INDEX = '<!doctype html><script type="module" src="/assets/index-abc.js"></script>';

/** A built web UI in a temporary directory, as `vite build` lays it out. */
function builtUi(): string {
  const dir = tempDir("boardyard-web-");
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "assets", "index-abc.js"), "console.log(1);");
  writeFileSync(join(dir, "assets", "index-abc.css"), "body{}");
  writeFileSync(join(dir, "favicon.svg"), "<svg/>");
  writeFileSync(join(dir, "..", "secret.txt"), "outside");
  return dir;
}

const appFor = (dir: string, guarded = false) =>
  createApp({
    resolve: () => null,
    services: null,
    logger: new MemoryLogger(),
    web: { dir },
    ...(guarded ? { guard: { hosts: new AllowedHosts({ hostname: () => "farm" }), trustedProxies: [] } } : {}),
  });

describe("the web UI on the server's port", () => {
  it("serves index.html for every page path, without credentials and with the security headers", async () => {
    const app = appFor(builtUi());
    for (const path of ["/", "/login", "/setup", "/boards/b-1", "/boards/"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toBe("text/html; charset=utf-8");
      expect(res.headers.get("cache-control"), path).toBe("no-cache");
      expect(res.headers.get("content-security-policy"), path).toContain("default-src 'self'");
      expect(res.headers.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
      expect(await res.text(), path).toBe(INDEX);
    }
  });

  it("serves the build's files, the hashed assets for good", async () => {
    const app = appFor(builtUi());
    const script = await app.request("/assets/index-abc.js");
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(script.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await script.text()).toBe("console.log(1);");
    expect((await app.request("/assets/index-abc.css")).headers.get("content-type")).toBe("text/css; charset=utf-8");
    const icon = await app.request("/favicon.svg");
    expect(icon.headers.get("content-type")).toBe("image/svg+xml");
    expect(icon.headers.get("cache-control")).toBe("no-cache");
  });

  it("lets a browser revalidate a file with If-Modified-Since", async () => {
    const app = appFor(builtUi());
    const first = await app.request("/login");
    const modified = first.headers.get("last-modified");
    expect(modified).toMatch(/GMT$/);
    const again = await app.request("/login", { headers: { "if-modified-since": modified as string } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(again.headers.get("cache-control")).toBe("no-cache");
    const older = await app.request("/favicon.svg", {
      headers: { "if-modified-since": "Mon, 01 Jan 2001 00:00:00 GMT" },
    });
    expect(older.status).toBe(200);
    expect(await older.text()).toBe("<svg/>");
    // A build older than the browser's copy (an image rolled back): its index.html names other assets.
    const later = new Date(Date.parse(modified as string) + 60_000).toUTCString();
    const rolledBack = await app.request("/login", { headers: { "if-modified-since": later } });
    expect(rolledBack.status).toBe(200);
    expect(await rolledBack.text()).toBe(INDEX);
    const garbage = await app.request("/", { headers: { "if-modified-since": "yesterday" } });
    expect(garbage.status).toBe(200);
  });

  it("answers HEAD with the headers alone", async () => {
    const res = await appFor(builtUi()).request("/assets/index-abc.js", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("15");
    expect(await res.text()).toBe("");
  });

  it("answers a missing file, an API path and a mutation with the error format, never with the page", async () => {
    const app = appFor(builtUi());
    for (const [method, path] of [
      ["GET", "/assets/index-old.js"],
      ["GET", "/robots.txt"],
      ["GET", "/api/v1/nope"],
      ["GET", "/api"],
      ["POST", "/"],
      ["DELETE", "/login"],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(ErrorBodySchema.parse(await res.json()).error.code, `${method} ${path}`).toBe("not_found");
    }
  });

  it("never serves a file outside its directory", async () => {
    const dir = builtUi();
    expect(fileOf(dir, "/../secret.txt")).toBeNull();
    expect(fileOf(dir, "/%2e%2e/secret.txt")).toBeNull();
    expect(fileOf(dir, "/..%5csecret.txt")).toBeNull();
    expect(fileOf(dir, "/%00")).toBeNull();
    expect(fileOf(dir, "/%E0%A4%A")).toBeNull();
    expect(fileOf(dir, "/assets/index-abc.js")).toBe(join(dir, "assets", "index-abc.js"));
    const app = appFor(dir);
    for (const path of ["/..%2fsecret.txt", "/%2e%2e%2fsecret.txt", "/assets/..%2f..%2fsecret.txt"]) {
      const res = await app.request(path);
      expect(await res.text(), path).not.toBe("outside");
    }
  });

  it("names the build command while the web UI is not built", async () => {
    const res = await appFor(tempDir("boardyard-web-empty-")).request("/");
    expect(res.status).toBe(404);
    const { error } = ErrorBodySchema.parse(await res.json());
    expect(error.message).toMatch(/^The web UI is not built: .* has no index\.html\.$/);
    expect(error.hint).toContain("pnpm --filter @boardyard/web build");
  });

  it("keeps the Host check in front of the page", async () => {
    const app = appFor(builtUi(), true);
    expect((await app.request("/", { headers: { host: "farm.local" } })).status).toBe(200);
    const rebound = await app.request("/", { headers: { host: "attacker.example" } });
    expect(rebound.status).toBe(403);
  });

  it("looks for the build in packages/web/dist by default", () => {
    expect(DEFAULT_WEB_DIR.endsWith(join("packages", "web", "dist"))).toBe(true);
  });
});
