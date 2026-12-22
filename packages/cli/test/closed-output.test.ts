// The `by` bin when the reader of its stdout or stderr goes away, as in `by run … | head` (issue #203): a spawned
// `node src/main.ts` whose pipe the test closes.

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { eventually, type Farm, startFarm, tempDir } from "./helpers.ts";
import { appFile } from "./images.ts";

const MAIN = join(import.meta.dirname, "../src/main.ts");

/**
 * Starts `by args` against `farm` as `alice`, its stdout a pipe or the open file `stdout`; `ended` resolves once it has
 * exited and its pipes are closed.
 */
function spawnBy(farm: Farm, args: string[], stdout: "pipe" | number = "pipe") {
  const child = spawn(process.execPath, [MAIN, ...args], {
    env: { ...process.env, BOARDYARD_SERVER: farm.server.url, BOARDYARD_TOKEN: "alice", HOME: tempDir("by-home-") },
    stdio: ["ignore", stdout, "pipe"],
  }) as ChildProcessByStdio<null, Readable, Readable>;
  const output = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk: Buffer) => {
    output.stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output.stderr += chunk.toString();
  });
  const ended = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  return { child, output, ended };
}

const endReasons = async (farm: Farm) => (await farm.leasesOf("alice")).map((lease) => lease.ended?.reason);

describe("a closed stdout or stderr", { timeout: 20_000 }, () => {
  it("ends by run between rounds with 141 and releases the lease when stdout closes", async () => {
    const farm = await startFarm();
    const run = spawnBy(farm, ["run", "--chip", "esp32", appFile(), "--capture", "2s", "--repeat", "50"]);
    run.child.stdout.once("data", () => run.child.stdout.destroy());
    expect(await run.ended).toBe(141);
    expect(run.output.stderr).toMatch(
      /Released lease [\w-]+ \(\w+-[0-9a-f]{6}\) after \d+s; interrupted by SIGPIPE in round \d+\/50\.\nby: interrupted by SIGPIPE\n$/,
    );
    expect(await endReasons(farm)).toEqual(["released"]);
  });

  it("ends by run with 141 and releases the lease when stderr closes", async () => {
    const farm = await startFarm();
    const run = spawnBy(farm, ["run", "--chip", "esp32", appFile(), "--capture", "2s", "--repeat", "50", "--json"]);
    await eventually(() => run.output.stderr.includes("Round 1/50"), 10_000);
    run.child.stderr.destroy();
    expect(await run.ended).toBe(141);
    expect(JSON.parse(run.output.stdout)).toMatchObject({ interrupted: "SIGPIPE", released: true, error: null });
    expect(await endReasons(farm)).toEqual(["released"]);
  });

  it("releases the lease of by acquire when stdout closes before the lease ID is written", async () => {
    const farm = await startFarm();
    const acquire = spawnBy(farm, ["acquire", "--chip", "esp32c6"]);
    acquire.child.stdout.destroy();
    expect(await acquire.ended).toBe(141);
    expect(acquire.output.stderr).toMatch(
      /Released lease [\w-]+, granted to the interrupted request\.\nby: interrupted by SIGPIPE\n$/,
    );
    expect(await endReasons(farm)).toEqual(["released"]);
  });

  it("releases a lease by acquire got from the queue after stderr closed, and prints no ID", async () => {
    const farm = await startFarm();
    const held = await farm.lease("bob", { chip: "esp32c6" });
    const acquire = spawnBy(farm, ["acquire", "--chip", "esp32c6"]);
    await eventually(() => acquire.output.stderr.includes("Waiting in the queue"), 10_000);
    acquire.child.stderr.destroy();
    await farm.api("DELETE", `/leases/${held.id}`, "bob");
    expect(await acquire.ended).toBe(141);
    expect(acquire.output.stdout).toBe("");
    expect(await endReasons(farm)).toEqual(["released"]);
  });

  it("releases the lease and exits 1 with the error when stdout cannot be written", async () => {
    const farm = await startFarm();
    // A file open for reading only fails every write (EBADF), as a full disk would (ENOSPC).
    const file = openSync(appFile(), "r");
    try {
      const run = spawnBy(farm, ["run", "--chip", "esp32", appFile(), "--capture", "2s", "--repeat", "50"], file);
      expect(await run.ended).toBe(1);
      expect(run.output.stderr).toMatch(/Released lease .*; round \d+\/50 failed: internal_error\.\n/);
      expect(run.output.stderr).toMatch(/\nby: The output cannot be written: EBADF.*\nhint: .*\n$/);
      expect(await endReasons(farm)).toEqual(["released"]);
      const guide = spawnBy(farm, ["guide"], file);
      expect(await guide.ended).toBe(1);
      expect(guide.output.stderr).toMatch(/^by: The output cannot be written: EBADF.*\nhint: .*\n$/);
    } finally {
      closeSync(file);
    }
  });

  it("exits 141 without a stack trace when only the last write is lost, and keeps a failure's code", async () => {
    const farm = await startFarm();
    const guide = spawnBy(farm, ["guide"]);
    guide.child.stdout.destroy();
    expect(await guide.ended).toBe(141);
    expect(guide.output.stderr).toBe("");
    const unknown = spawnBy(farm, ["nosuch"]);
    unknown.child.stderr.destroy();
    expect(await unknown.ended).toBe(2);
  });
});
