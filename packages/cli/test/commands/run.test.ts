import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BoardyardError } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { RunResultSchema, runOutcome } from "../../src/commands/run.ts";
import { Interrupted } from "../../src/context.ts";
import { httpFetch } from "../../src/http.ts";
import {
  BANNER,
  by,
  eventually,
  FIRST_BOOT,
  jsonResponse,
  NVS_OFFSET,
  requestsTo,
  startFarm,
  tempDir,
  WARM_BOOT,
} from "../helpers.ts";
import { appFile, buildDir, mergedFile, oversizedFile, PARTITIONS } from "../images.ts";

const captureLines = (round: { capture: { log: unknown } | null }) => {
  const log = round.capture?.log as { format: string; entries: { kind: string; text?: string; marker?: string }[] };
  return log.entries;
};

describe("by run", () => {
  it("leases, flashes with a capture, prints the capture, and releases", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "10s"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(BANNER);
    expect(result.stdout).toContain(FIRST_BOOT);
    expect(result.stderr).toMatch(/Flashed \w+-[0-9a-f]{6}: 0x10000 \(4096 bytes\); verified\./);
    expect(result.stderr).toMatch(/Released lease [\w-]+ \(\w+-[0-9a-f]{6}\) after \d+s; the run completed\.\n$/);
    const [lease] = await farm.leasesOf("alice");
    expect(lease?.ended?.reason).toBe("released");
    expect(requestsTo(result, "DELETE", "/api/v1/leases/")).toHaveLength(1);
    // A single .bin that is an application image goes to 0x10000.
    expect(farm.driver.callsOf("flash")[0]?.image?.parts.map((part) => part.offset)).toEqual([0x10000]);
  });

  it("with --repeat 3, flashes once and returns three numbered captures that each start at a reset", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "5s", "--repeat", "3", "--json"]);
    expect(result.code).toBe(0);
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    expect(run.rounds.map((round) => [round.round, round.operation])).toEqual([
      [1, "flash"],
      [2, "reset"],
      [3, "reset"],
    ]);
    expect(run.rounds.map((round) => round.warning)).toEqual([null, null, null]);
    for (const round of run.rounds) {
      expect(captureLines(round)[0]).toMatchObject({ kind: "marker", marker: "reset" });
    }
    // Only the first round is a first boot.
    expect(captureLines(run.rounds[0] as never).some((entry) => entry.text === FIRST_BOOT)).toBe(true);
    expect(captureLines(run.rounds[1] as never).some((entry) => entry.text === WARM_BOOT)).toBe(true);
    expect(farm.driver.callsOf("flash")).toHaveLength(1);
    expect(requestsTo(result, "POST", "/api/v1/leases/").filter((r) => r.path.endsWith("/reset"))).toHaveLength(2);
    expect(requestsTo(result, "DELETE", "/api/v1/leases/")).toHaveLength(1);
    expect(run.released).toBe(true);
    expect(run.error).toBeNull();
    expect(result.stderr).toMatch(/Released lease [\w-]+ \(\w+-[0-9a-f]{6}\) after \d+s; 3 of 3 rounds completed\.\n$/);
  });

  it("names the failed round in the last note when the flash of round 1 fails", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "5s", "--repeat", "3", "--json"], {
      intercept: (request) =>
        request.method === "POST" && request.path.endsWith("/flash")
          ? jsonResponse(502, {
              error: {
                code: "operation_failed",
                message: "The flash failed.",
                reason: "flash_failed",
                retryable: true,
                hint: "",
              },
            })
          : undefined,
    });
    expect(result.code).toBe(6);
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    expect(run).toMatchObject({ rounds: [], released: true, error: { code: "operation_failed" } });
    expect(result.stderr).toMatch(
      /Released lease [\w-]+ \(\w+-[0-9a-f]{6}\) after \d+s; round 1\/3 failed: operation_failed\.\n/,
    );
  });

  it("says in the last note how the run ended", () => {
    const failed = new BoardyardError("operation_failed", { message: "The reset timed out." });
    expect(runOutcome(1, 1, undefined)).toBe("the run completed");
    expect(runOutcome(3, 3, undefined)).toBe("3 of 3 rounds completed");
    expect(runOutcome(1, 0, failed)).toBe("the run failed: operation_failed");
    expect(runOutcome(3, 1, failed)).toBe("round 2/3 failed: operation_failed");
    expect(runOutcome(1, 0, new Interrupted("SIGINT"))).toBe("interrupted by SIGINT");
    expect(runOutcome(3, 0, new Interrupted("SIGTERM"))).toBe("interrupted by SIGTERM in round 1/3");
  });

  it("prints each round after a separator line, or writes it to --out", async () => {
    const farm = await startFarm();
    const printed = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "2s", "--repeat", "2"]);
    expect(printed.code).toBe(0);
    expect(printed.stdout).toMatch(/^--- round 1\/2 ---\n[\s\S]*--- round 2\/2 ---\n/);
    const out = tempDir("by-out-");
    const written = await by(farm, [
      "run",
      "--chip",
      "esp32",
      appFile(),
      "--capture",
      "2s",
      "--repeat",
      "2",
      "--out",
      out,
    ]);
    expect(written.code).toBe(0);
    expect(written.stdout).toBe(`${join(out, "round-1.log")}\n${join(out, "round-2.log")}\n`);
    expect(readFileSync(join(out, "round-2.log"), "utf8")).toContain(WARM_BOOT);
  });

  it("releases the lease and reports the completed rounds when round 2 fails", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "5s", "--repeat", "3", "--json"], {
      intercept: (request) =>
        request.path.endsWith("/reset")
          ? jsonResponse(502, {
              error: {
                code: "operation_failed",
                message: "The reset timed out.",
                reason: "timeout",
                retryable: true,
                hint: "",
              },
            })
          : undefined,
    });
    expect(result.code).toBe(6);
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    expect(run.rounds.map((round) => round.round)).toEqual([1]);
    expect(run.error).toMatchObject({ code: "operation_failed", reason: "timeout" });
    expect(run.released).toBe(true);
    expect(result.stderr).toMatch(
      /Released lease [\w-]+ \(\w+-[0-9a-f]{6}\) after \d+s; round 2\/3 failed: operation_failed\.\n/,
    );
    expect(result.stderr).not.toContain("did not complete");
    expect(result.stderr).toContain("by: The reset timed out. (timeout)");
    const [lease] = await farm.leasesOf("alice");
    expect(lease?.ended?.reason).toBe("released");
  });

  it("with --repeat 2 --cold, erases the data partitions so round 2 is a first boot again", async () => {
    const farm = await startFarm();
    const result = await by(farm, [
      "run",
      "--chip",
      "esp32",
      buildDir(),
      "--capture",
      "5s",
      "--repeat",
      "2",
      "--cold",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(
      "--cold erases before every round: nvs (nvs at 0x9000), phy_init (phy at 0xf000), storage (spiffs at 0x110000).",
    );
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    expect(run.rounds.map((round) => round.operation)).toEqual(["flash", "flash"]);
    for (const round of run.rounds) {
      expect(captureLines(round).some((entry) => entry.text === FIRST_BOOT)).toBe(true);
    }
    const [first, second] = farm.driver.callsOf("flash");
    // The first flash writes the build and erases the data partitions it does not write itself.
    expect(first?.image?.parts.map((part) => part.offset)).toEqual([
      0x1000,
      0x8000,
      NVS_OFFSET,
      0xf000,
      0x10000,
      0x110000,
    ]);
    // Round 2 writes only the data partitions, erased.
    expect(second?.image?.parts.map((part) => [part.offset, part.data.length])).toEqual([
      [NVS_OFFSET, 0x6000],
      [0xf000, 0x1000],
      [0x110000, 0x10000],
    ]);
    expect(second?.image?.parts.every((part) => part.data.every((byte) => byte === 0xff))).toBe(true);
  });

  it("with --cold, writes a coprocessor's firmware in a data partition every round", async () => {
    const farm = await startFarm();
    // An ESP32-C6 image for the spiffs partition of an ESP32 build.
    const slave = Buffer.alloc(0x1000, 0x5a);
    Buffer.from("e905021036038040ee0000000d000000000000ffff000000", "hex").copy(slave);
    const path = join(tempDir("by-slave-"), "slave_fw.bin");
    writeFileSync(path, slave);
    const image = [buildDir(), "--part", `0x110000=${path}`];
    const result = await by(farm, [
      ...["run", "--chip", "esp32", ...image],
      ...["--capture", "5s", "--repeat", "2", "--cold", "--json"],
    ]);
    expect(result.stderr).not.toContain("is built for");
    expect(result.code).toBe(0);
    for (const round of RunResultSchema.parse(JSON.parse(result.stdout)).rounds) {
      expect(captureLines(round).some((entry) => entry.text === FIRST_BOOT)).toBe(true);
    }
    const [first, second] = farm.driver.callsOf("flash");
    expect(second?.image?.parts.map((part) => part.offset)).toEqual([0x8000, NVS_OFFSET, 0xf000, 0x110000]);
    for (const call of [first, second]) {
      const written = call?.image?.parts.find((part) => part.offset === 0x110000);
      expect(Buffer.from(written?.data.subarray(0, slave.length) ?? []).equals(slave)).toBe(true);
    }
  });

  it("without --cold, round 2 of the same build is a warm boot", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", buildDir(), "--capture", "5s", "--repeat", "2", "--json"]);
    expect(result.code).toBe(0);
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    expect(captureLines(run.rounds[1] as never).some((entry) => entry.text === WARM_BOOT)).toBe(true);
  });

  it("with --cold and a merged .bin, cuts the image around the data partitions and boots first every round", async () => {
    const farm = await startFarm();
    const result = await by(farm, [
      "run",
      "--chip",
      "esp32",
      mergedFile(),
      "--capture",
      "5s",
      "--repeat",
      "2",
      "--cold",
      "--json",
    ]);
    expect(result.code).toBe(0);
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    for (const round of run.rounds) {
      expect(captureLines(round).some((entry) => entry.text === FIRST_BOOT)).toBe(true);
    }
    const [first] = farm.driver.callsOf("flash");
    // 0x0 to 0x9000 and 0x10000 to 0x13000 of the image, nvs and phy_init as after a first flash, the storage erased.
    expect(first?.image?.parts.map((part) => [part.offset, part.data.length])).toEqual([
      [0x0, 0x9000],
      [NVS_OFFSET, 0x6000],
      [0xf000, 0x1000],
      [0x10000, 0x3000],
      [0x110000, 0x10000],
    ]);
  });

  it("refuses --cold before leasing when the erased partitions are larger than the server accepts", async () => {
    const farm = await startFarm();
    const huge = PARTITIONS.map((p) => (p.label === "storage" ? { ...p, size: 0x1000000 } : p));
    const result = await by(farm, ["run", "--chip", "esp32", buildDir(huge), "--capture", "5s", "--cold"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("more than the 16777216 bytes the server accepts");
    expect(requestsTo(result, "POST", "/api/v1/leases")).toEqual([]);
  });

  it("refuses an image over the server's limit before leasing", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", oversizedFile(), "--offset", "0x10000"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("The image is 16777217 bytes, more than the 16777216 bytes the server accepts.");
    expect(requestsTo(result, "POST", "/api/v1/leases")).toEqual([]);
  });

  it("writes raw captures to round-N.bin with --out", async () => {
    const farm = await startFarm();
    const out = tempDir("by-out-");
    const result = await by(farm, [
      "run",
      "--chip",
      "esp32",
      appFile(),
      "--capture",
      "2s",
      "--format",
      "raw",
      "--out",
      out,
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${join(out, "round-1.bin")}\n`);
    expect(readFileSync(join(out, "round-1.bin"), "latin1")).toContain(`${BANNER}\r\n`);
  });

  it("waits for a flash answer beyond the usual wait by the capture's duration (issue #160)", {
    timeout: 15_000,
  }, async () => {
    const farm = await startFarm();
    const flash = (request: { method: string; path: string }) =>
      request.method === "POST" && request.path.endsWith("/flash");
    // The client waits 2 s for an answer here, and the flash answers after 2.5 s: the 2 s capture covers it. The 2 s
    // also limit the acquire and the release, which must fit in them on a busy CI runner.
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "2s"], {
      answerTimeoutMs: 2000,
      intercept: (request) =>
        flash(request)
          ? sleep(2500).then(() =>
              httpFetch(new URL(request.path, farm.server.url), {
                method: request.method,
                headers: request.headers,
                body: request.body as RequestInit["body"],
              }),
            )
          : undefined,
    });
    expect(result.stderr).not.toContain("did not answer");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(BANNER);
  });

  it("reports a flash answer that does not come in time as server_timeout, without the address hint", {
    timeout: 15_000,
  }, async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "1s", "--json"], {
      // Also the limit of the acquire and the release, which must fit in it on a busy CI runner.
      answerTimeoutMs: 2000,
      intercept: (request) =>
        request.method === "POST" && request.path.endsWith("/flash") ? new Promise<Response>(() => {}) : undefined,
    });
    expect(result.code).toBe(1);
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    expect(run.error?.code).toBe("server_timeout");
    expect(run.released, result.stderr).toBe(true);
    // The wait was 2 s, plus 89 ms to write the 4096-byte image at 460800 baud, plus the 1 s capture.
    expect(result.stderr).toMatch(/did not answer \/api\/v1\/leases\/[\w-]+\/flash within 3\.089 s\./);
    expect(result.stderr).not.toContain("could not be reached");
    expect(result.stderr).not.toContain("config.toml");
    expect(result.stderr).toContain("may still be carrying it out");
  });

  it("prints its result with an error when the release does not answer in time", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "2s", "--json"], {
      cleanupTimeoutMs: 200,
      intercept: (request) =>
        request.method === "DELETE" && request.path.startsWith("/api/v1/leases/")
          ? new Promise<Response>(() => {})
          : undefined,
    });
    expect(result.code).toBe(1);
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    expect(run.released).toBe(false);
    expect(run.error?.code).toBe("server_timeout");
    expect(result.stderr).toContain("did not answer /api/v1/leases/");
    expect(result.stderr).not.toContain("unexpected failure");
  });

  it("refuses --cold after leasing when the data partitions reach past the board's flash, and releases", async () => {
    const farm = await startFarm();
    const far = PARTITIONS.map((p) => (p.label === "storage" ? { ...p, offset: 0x3f0000, size: 0x20000 } : p));
    const result = await by(farm, ["run", "--chip", "esp32", buildDir(far), "--capture", "5s", "--cold"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("end at 0x410000, past the end of");
    expect(result.stderr).toContain("4 MB flash, so --cold cannot erase them.");
    expect(farm.driver.callsOf("flash")).toEqual([]);
    const [lease] = await farm.leasesOf("alice");
    expect(lease?.ended?.reason).toBe("released");
  });

  it("names the round whose capture --out cannot write as the one that failed", async () => {
    const farm = await startFarm();
    const out = tempDir("by-run-out-");
    mkdirSync(join(out, "round-2.log"));
    const result = await by(farm, [
      "run",
      "--chip",
      "esp32",
      appFile(),
      "--capture",
      "1s",
      "--repeat",
      "3",
      "--out",
      out,
      "--json",
    ]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe("internal_error");
    expect(result.stderr).toMatch(
      /Released lease [\w-]+ \(\w+-[0-9a-f]{6}\) after \d+s; round 2\/3 failed: internal_error\.\n/,
    );
  });

  it("does not note a failed release when the lease ended for another reason", async () => {
    const ended = { error: { code: "lease_ended", message: "The lease has ended.", reason: "expired" } };
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "1s", "--repeat", "2", "--json"], {
      intercept: (request) =>
        request.path.endsWith("/reset") || request.method === "DELETE" ? jsonResponse(410, ended) : undefined,
    });
    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject({ released: false, error: { code: "lease_ended" } });
    expect(result.stderr).not.toContain("Could not release");
    expect(result.stderr).not.toContain("Released lease");
  });

  it("refuses an --out that is a file before leasing", async () => {
    const farm = await startFarm();
    const file = appFile();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "1s", "--out", file, "--json"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("cannot be used as a directory");
    expect(JSON.parse(result.stdout).error.code).toBe("invalid_request");
    expect(requestsTo(result, "POST", "/api/v1/leases")).toEqual([]);
  });

  it("refuses --repeat above 100", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "1s", "--repeat", "101"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--repeat takes 1 to 100, not 101.");
  });

  it("flashes the files of --part without IMAGE, and --cold finds the partition table among them", async () => {
    const farm = await startFarm();
    const build = buildDir();
    const result = await by(farm, [
      "run",
      "--chip",
      "esp32",
      "--part",
      `0x1000=${join(build, "bootloader", "bootloader.bin")}`,
      "--part",
      `0x8000=${join(build, "partition_table", "partition-table.bin")}`,
      "--part",
      `0x10000=${join(build, "hello.bin")}`,
      "--capture",
      "5s",
      "--repeat",
      "2",
      "--cold",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(
      `Round 1/2: flashing ${join(build, "bootloader", "bootloader.bin")} at 0x1000, ${join(build, "partition_table", "partition-table.bin")} at 0x8000, ${join(build, "hello.bin")} at 0x10000…`,
    );
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    for (const round of run.rounds) {
      expect(captureLines(round).some((entry) => entry.text === FIRST_BOOT)).toBe(true);
    }
    expect(farm.driver.callsOf("flash")[0]?.image?.parts.map((part) => part.offset)).toEqual([
      0x1000,
      0x8000,
      NVS_OFFSET,
      0xf000,
      0x10000,
      0x110000,
    ]);
  });

  it("refuses an image with neither IMAGE nor --part, and a malformed --part, before leasing", async () => {
    const farm = await startFarm();
    const none = await by(farm, ["run", "--chip", "esp32", "--capture", "5s"]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("by run needs an image: a build directory, a .bin, or --part OFFSET=FILE.");
    const malformed = await by(farm, ["run", "--chip", "esp32", "--part", "data.bin"]);
    expect(malformed.code).toBe(2);
    expect(malformed.stderr).toContain("--part takes OFFSET=FILE, e.g. --part 0x610000=data.bin, not data.bin.");
    expect(none.requests).toEqual([]);
    expect(malformed.requests).toEqual([]);
  });

  it("refuses --cold for an image without a partition table before leasing anything", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "5s", "--cold"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--cold needs the image's partition table");
    expect(requestsTo(result, "POST", "/api/v1/leases")).toEqual([]);
  });

  it("refuses --repeat without --capture", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--repeat", "2"]);
    expect(result.code).toBe(2);
    expect(result.requests).toEqual([]);
  });

  it("releases the lease before main() returns when interrupted during the flash", async () => {
    const farm = await startFarm();
    farm.pause(true);
    const controller = new AbortController();
    const result = await by(farm, ["run", "--chip", "esp32", appFile(), "--capture", "10s", "--json"], {
      signal: controller.signal,
      onStderr: (text) => {
        if (text.includes("Round 1/1: flashing") && !controller.signal.aborted) {
          setTimeout(() => controller.abort(new Interrupted("SIGINT")), 50);
        }
      },
    });
    expect(result.code).toBe(130);
    const run = RunResultSchema.parse(JSON.parse(result.stdout));
    expect(run).toMatchObject({ interrupted: "SIGINT", released: true, rounds: [] });
    expect(result.stderr).toMatch(/Released lease [\w-]+ \(\w+-[0-9a-f]{6}\) after \d+s; interrupted by SIGINT\.\n/);
    expect(requestsTo(result, "DELETE", "/api/v1/leases/")).toHaveLength(1);
    const [lease] = await farm.leasesOf("alice");
    expect(lease?.ended?.reason).toBe("released");
  });

  it("releases the lease before exiting 130 on SIGINT", async () => {
    const farm = await startFarm();
    // The capture never ends while the clock stands still, so the signal arrives during the flash.
    farm.pause(true);
    const main = join(import.meta.dirname, "../../src/main.ts");
    const child = spawn(process.execPath, [main, "run", "--chip", "esp32", appFile(), "--capture", "10s"], {
      env: { ...process.env, BOARDYARD_SERVER: farm.server.url, BOARDYARD_TOKEN: "alice", HOME: tempDir("by-home-") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    await eventually(async () => {
      const [lease] = await farm.leasesOf("alice");
      return lease?.state === "busy";
    }, 10_000);
    child.kill("SIGINT");
    expect(await exited).toBe(130);
    expect(stderr).toMatch(/Released lease [\w-]+ \(\w+-[0-9a-f]{6}\) after \d+s; interrupted by SIGINT\.\n/);
    expect(stderr).toContain("by: interrupted by SIGINT");
    const [lease] = await farm.leasesOf("alice");
    expect(lease?.ended?.reason).toBe("released");
  }, 20_000);
});
