import { type Lease, LeaseRequestResultSchema, ResetResultSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { Interrupted } from "../../src/context.ts";
import { ReadSerialResultSchema } from "../../src/mcp/tools/serial.ts";
import { BANNER, by, DEFAULT_BOARDS, eventually, type Farm, FIRST_BOOT, startFarm } from "../helpers.ts";

/** The tty of a lease's board, by its slot. */
const ttyOf = (lease: Lease, index: number) => {
  const slot = lease.items[index]?.board.slot ?? "";
  const board = DEFAULT_BOARDS.find((each) => `1-2:${each.usbPath.split(".").at(-1)}` === slot);
  if (board === undefined) throw new Error(`no board in slot ${slot}`);
  return `/dev/${board.tty}`;
};

/** Emits `text` from the lease's board once the server has its serial port open. */
async function emit(farm: Farm, lease: Lease, text: string, index = 0) {
  const tty = ttyOf(lease, index);
  await eventually(() => farm.transports.isOpen(tty), 5000);
  farm.transports.emit(tty, text);
}

const linesOf = (stdout: string) => stdout.split("\n").filter((line) => line !== "");

describe("by log", () => {
  it("prints the log from the lease's start, and continues from the cursor it printed", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    await emit(farm, lease, "one\r\ntwo\r\n");
    await eventually(async () => (await by(farm, ["log", lease.id])).stdout.includes("two"), 5000);

    const first = await by(farm, ["log", lease.id, "--json"]);
    expect(first.code).toBe(0);
    const read = ReadSerialResultSchema.parse(JSON.parse(first.stdout));
    expect(read.matched).toBeNull();
    expect(read.log.truncated).toBe(false);
    expect(first.stderr).toContain(`Continue with --since ${read.log.cursor}`);

    await emit(farm, lease, "three\r\n");
    await eventually(async () => (await by(farm, ["log", lease.id, "--since", read.log.cursor])).stdout !== "", 5000);
    const next = await by(farm, ["log", lease.id, "--since", read.log.cursor]);
    expect(next.code).toBe(0);
    expect(linesOf(next.stdout)).toEqual(["three"]);
  });

  it("waits until --until appears, and exits 1 when it does not before --timeout", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const since = lease.items[0]?.logCursor ?? "";

    const waiting = by(farm, ["log", lease.id, "--since", since, "--until", "READY|panic", "--json"]);
    await emit(farm, lease, "booting\r\n");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await emit(farm, lease, "READY\r\nafter\r\n");
    const matched = await waiting;
    expect(matched.code).toBe(0);
    const read = ReadSerialResultSchema.parse(JSON.parse(matched.stdout));
    expect(read.matched).toBe(true);
    const lines =
      read.log.format === "lines" ? read.log.entries.flatMap((e) => (e.kind === "line" ? [e.text] : [])) : [];
    expect(lines).toContain("READY");

    const missing = await by(farm, [
      "log",
      lease.id,
      "--since",
      read.log.cursor,
      "--until",
      "DONE",
      "--timeout",
      "0.5s",
    ]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/by: --until "DONE" did not match within 0\.5s; continue with --since c_/);
  });

  it("exits 1 naming --max-bytes when the byte limit runs out before --until matches", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const since = lease.items[0]?.logCursor ?? "";
    await emit(farm, lease, "0123456789abcdef\r\nREADY\r\n");
    await eventually(async () => (await by(farm, ["log", lease.id, "--since", since])).stdout.includes("READY"), 5000);
    const cut = await by(farm, ["log", lease.id, "--since", since, "--until", "READY", "--max-bytes", "8", "--json"]);
    expect(cut.code).toBe(1);
    expect(ReadSerialResultSchema.parse(JSON.parse(cut.stdout))).toMatchObject({
      matched: false,
      log: { truncated: true },
    });
    expect(cut.stderr).toMatch(/by: --until "READY" did not match within --max-bytes 8; continue with --since c_/);
    expect(cut.stderr).not.toContain("More output follows");
  });

  it("exits 130 with nothing on stdout when Ctrl+C stops a wait for --until", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const since = lease.items[0]?.logCursor ?? "";
    const controller = new AbortController();
    const waiting = by(farm, ["log", lease.id, "--since", since, "--until", "NEVER", "--timeout", "30s", "--json"], {
      signal: controller.signal,
      intercept: (request) => {
        if (request.path.includes("/log?")) setTimeout(() => controller.abort(new Interrupted("SIGINT")), 100);
        return undefined;
      },
    });
    const result = await waiting;
    expect(result.code).toBe(130);
    expect(result.stdout).toBe("");
  });

  it("matches a prompt without a line ending with --format raw", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const since = lease.items[0]?.logCursor ?? "";
    await emit(farm, lease, "esp32> ");
    const raw = await by(farm, [
      "log",
      lease.id,
      "--since",
      since,
      "--until",
      "esp32> ",
      "--format",
      "raw",
      "--timeout",
      "5s",
    ]);
    expect(raw.code).toBe(0);
    expect(raw.stdout).toContain("esp32> ");
  });

  it("stops at --max-bytes and says how to read on", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const reset = ResetResultSchema.parse(
      JSON.parse((await by(farm, ["reset", lease.id, "--capture", "1s", "--json"])).stdout),
    );
    expect(reset.capture).not.toBeNull();
    const cut = await by(farm, ["log", lease.id, "--max-bytes", "10", "--format", "raw", "--json"]);
    expect(cut.code).toBe(0);
    const read = ReadSerialResultSchema.parse(JSON.parse(cut.stdout));
    expect(read.log.truncated).toBe(true);
    expect(read.log.format === "raw" ? Buffer.from(read.log.data, "base64").length : 0).toBe(10);
    expect(cut.stderr).toContain(`More output follows; continue with --since ${read.log.cursor}`);

    const all = await by(farm, ["log", lease.id, "--since", reset.logCursor]);
    expect(all.stdout).toContain(BANNER);
    expect(all.stdout).toContain(FIRST_BOOT);
  });

  it("exits 5 for an ended lease", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await by(farm, ["log", lease.id]);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("(released)");
  });

  it("reads the board named with --board of a lease that holds several", async () => {
    const farm = await startFarm();
    const answer = await farm.api("POST", "/leases", "alice", { items: [{ chip: "esp32" }, { chip: "esp32" }] });
    const result = LeaseRequestResultSchema.parse(answer.body);
    if (result.kind !== "lease") throw new Error("expected a lease");
    const lease = result.lease;
    await emit(farm, lease, "from the first\r\n", 0);
    await emit(farm, lease, "from the second\r\n", 1);
    const second = lease.items[1]?.board.id ?? "";

    const without = await by(farm, ["log", lease.id]);
    expect(without.code).toBe(2);
    await eventually(
      async () => (await by(farm, ["log", lease.id, "--board", second])).stdout.includes("from the second"),
      5000,
    );
    const read = await by(farm, ["log", lease.id, "--board", second]);
    expect(read.stdout).not.toContain("from the first");
  });

  it("refuses --until without --since, --timeout without --until, and a bad pattern, before any request", async () => {
    const farm = await startFarm();
    const cases: [string[], string][] = [
      [["--until", "READY"], "--until needs --since"],
      [["--since", "c_1", "--timeout", "5s"], "--timeout needs --until"],
      [["--since", "c_1", "--until", "("], "--until is not a regular expression"],
      [["--since", "yesterday"], "--since takes a log cursor"],
      [["--max-bytes", "0"], "--max-bytes takes 1 to 1048576"],
      [["--since", "c_1", "--until", "x", "--timeout", "301s"], "--timeout takes more than 0s and at most 300s"],
      [["--format", "hex"], "--format takes lines or raw"],
    ];
    for (const [flags, message] of cases) {
      const result = await by(farm, ["log", "l_1", ...flags]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(message);
      expect(result.requests).toEqual([]);
    }
  });
});
