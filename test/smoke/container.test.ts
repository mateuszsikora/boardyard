// The container smoke test (plan U20, U22, U24): starts the built image with an empty volume and checks what a farm
// needs before any board is plugged in: it serves /healthz and /api/version with the repository's version, asks for
// the owner account (first run) and refuses the API without credentials, serves the web UI and its script, creates
// the account and a token and deletes the token the way the user document says, carries esptool 5 and the four idle
// images, keeps its auth secret in /data, and answers `boardyard admin`. Run with
// `BOARDYARD_IMAGE=<image> pnpm test:smoke`; without BOARDYARD_IMAGE it is skipped.
// Described in docs/guides/install.md and docs/guides/development.md.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { promisify } from "node:util";
import serverPackage from "../../packages/server/package.json" with { type: "json" };
import { ESP_CHIPS, HealthResponseSchema, VersionResponseSchema } from "../../packages/shared/src/index.ts";

const run = promisify(execFile);
const IMAGE = process.env.BOARDYARD_IMAGE ?? "";
const skip = IMAGE === "" ? "set BOARDYARD_IMAGE to the image to test" : false;
/**
 * Each request gives up after this long, and the server gets this long to answer at all: generous, because the release
 * workflow runs the arm64 image under QEMU on an x64 runner, and the limits are there only to catch a hang.
 */
const REQUEST_TIMEOUT_MS = 10_000;
const STARTUP_TIMEOUT_MS = 180_000;

type Result = { code: number; stdout: string; stderr: string };

/** Runs `docker` with `args` and resolves with its exit code and output, also when it fails. */
async function docker(args: readonly string[], timeoutMs = 120_000): Promise<Result> {
  try {
    const { stdout, stderr } = await run("docker", args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string };
    if (typeof failed.code !== "number") throw error;
    return { code: failed.code, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

async function dockerOk(args: readonly string[]): Promise<string> {
  const result = await docker(args);
  assert.equal(result.code, 0, `docker ${args.join(" ")} failed:\n${result.stderr}`);
  return result.stdout;
}

test("the image starts on an empty volume and serves /healthz and /api/version", { skip }, async (t) => {
  const name = `boardyard-smoke-${randomUUID().slice(0, 8)}`;
  await dockerOk(["volume", "create", name]);
  t.after(async () => {
    await docker(["rm", "--force", "--volumes", name]);
    await docker(["volume", "rm", "--force", name]);
  });
  // A published port on the loopback address instead of the host network of docker-compose.yml, so the test needs
  // neither port 80 nor a free port on the machine that runs it.
  await dockerOk([
    ...["run", "--detach", "--name", name],
    ...["--volume", `${name}:/data`, "--publish", "127.0.0.1::80", IMAGE],
  ]);
  const mapped = (await dockerOk(["port", name, "80/tcp"])).trim().split("\n")[0] ?? "";
  const base = `http://${mapped}`;

  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let health: Response | undefined;
  while (health === undefined) {
    health = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(() => undefined);
    if (health !== undefined) break;
    if (Date.now() > deadline) {
      const logs = await docker(["logs", name]);
      assert.fail(
        `no answer on ${base}/healthz within ${STARTUP_TIMEOUT_MS / 1000} s; container log:\n${logs.stdout}${logs.stderr}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(health.status, 200);
  assert.deepEqual(HealthResponseSchema.parse(await health.json()), { status: "ok" });

  const version = await fetch(`${base}/api/version`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  assert.equal(version.status, 200);
  assert.equal(VersionResponseSchema.parse(await version.json()).server, serverPackage.version);

  // A fresh install: the owner account is still to be created, and the API needs a session or a token.
  const firstRun = await fetch(`${base}/api/v1/first-run`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  assert.deepEqual(await firstRun.json(), { needed: true });
  const boards = await fetch(`${base}/api/v1/boards`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  assert.equal(boards.status, 401);
  assert.equal(((await boards.json()) as { error: { code: string } }).error.code, "unauthorized");

  // The web UI (plan U24): its page on every page path, and the script it loads, under the security headers.
  for (const path of ["/", "/login"]) {
    const page = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    assert.equal(page.status, 200, path);
    assert.match(page.headers.get("content-type") ?? "", /^text\/html/, path);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/, path);
    const html = await page.text();
    const script = /<script type="module" crossorigin src="(\/assets\/[^"]+\.js)">/.exec(html)?.[1];
    assert.ok(script, `${path} names no script: ${html}`);
    const asset = await fetch(`${base}${script}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    assert.equal(asset.status, 200, script);
    assert.match(asset.headers.get("cache-control") ?? "", /immutable/, script);
  }

  const esptool = await dockerOk(["exec", name, "esptool", "version"]);
  assert.match(esptool, /^5\.\d+\.\d+/m);
  await dockerOk(["exec", name, "espefuse", "--help"]);
  await dockerOk(["exec", name, "udevadm", "--version"]);

  const images = (await dockerOk(["exec", name, "ls", "/app/firmware/idle/dist"])).split("\n");
  for (const chip of ESP_CHIPS) assert.ok(images.includes(`boardyard-idle-${chip}.bin`), `no idle image for ${chip}`);

  // The owner account and a token, then its revocation (docs/features/auth-user.md, "Agent tokens").
  const timeout = () => AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const created = await fetch(`${base}/api/v1/first-run`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ email: "owner@example.com", password: "smoke test password" }),
    signal: timeout(),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const cookie = (created.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
  const minted = await fetch(`${base}/api/v1/tokens`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, cookie },
    body: JSON.stringify({ name: "laptop-claude" }),
    signal: timeout(),
  });
  assert.equal(minted.status, 201, await minted.clone().text());
  const { key, token } = (await minted.json()) as { key: string; token: { id: string } };
  const withToken = () =>
    fetch(`${base}/api/v1/boards`, { headers: { authorization: `Bearer ${key}` }, signal: timeout() });
  assert.equal((await withToken()).status, 200);
  const revoked = await fetch(`${base}/api/v1/tokens/${token.id}`, {
    method: "DELETE",
    headers: { origin: base, cookie },
    signal: timeout(),
  });
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal((await withToken()).status, 401);

  const status = await dockerOk(["exec", name, "boardyard", "admin", "status"]);
  assert.match(status, new RegExp(`^boardyard ${serverPackage.version.replaceAll(".", "\\.")}: 0 active leases`));
  const data = await dockerOk(["exec", name, "ls", "/data"]);
  assert.match(data, /admin\.sock/);
  assert.match(data, /auth-secret/);
});
