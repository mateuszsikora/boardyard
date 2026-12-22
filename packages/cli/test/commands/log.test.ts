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

  it("prints the last lines with --tail, and continues from the cursor it printed", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    await emit(farm, lease, Array.from({ length: 50 }, (_, i) => `line ${i}\r\n`).join(""));
    await eventually(async () => (await by(farm, ["log", lease.id])).stdout.includes("line 49"), 5000);

    const last = await by(farm, ["log", lease.id, "--tail", "2"]);
    expect(last.code).toBe(0);
    expect(linesOf(last.stdout)).toEqual(["line 48", "line 49"]);
    expect(last.stderr).not.toContain("left out");
    const cursor = /Continue with --since (c_\S+)/.exec(last.stderr)?.[1] ?? "";
    expect((await by(farm, ["log", lease.id, "--since", cursor])).stdout).toBe("");

    const cut = await by(farm, ["log", lease.id, "--tail", "20", "--max-bytes", "20", "--json"]);
    expect(cut.code).toBe(0);
    expect(ReadSerialResultSchema.parse(JSON.parse(cut.stdout)).log).toMatchObject({
      entries: [{ text: "line 48" }, { text: "line 49" }],
      truncated: false,
      omitted: true,
    });
    expect(cut.stderr).toContain(
      "Some output was left out to fit --max-bytes 20; read again with a larger one to see it",
    );
  });

  it("searches past --max-bytes for --until, and prints the last bytes up to the match", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const since = lease.items[0]?.logCursor ?? "";
    await emit(farm, lease, `${"0123456789abcdef\r\n".repeat(50)}READY\r\n`);
    await eventually(async () => (await by(farm, ["log", lease.id, "--tail", "1"])).stdout.includes("READY"), 5000);
    for (const format of ["lines", "raw"]) {
      const flags = ["--since", since, "--until", "READY", "--max-bytes", "40", "--format", format];
      const found = await by(farm, ["log", lease.id, ...flags]);
      expect(found.code).toBe(0);
      expect(found.stdout).toContain("READY");
      expect(found.stdout.length).toBeLessThanOrEqual(40);
      expect(found.stderr).toContain(
        "Some output was left out to fit --max-bytes 40; read again with a larger one to see it",
      );
    }
  });

  it("ends the read right after the match when what follows does not fit in --max-bytes", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const since = lease.items[0]?.logCursor ?? "";
    const line = (i: number) => `line ${i} \u00e9\r\n`;
    const before = Array.from({ length: 100 }, (_, i) => line(i)).join("");
    const after = Array.from({ length: 100 }, (_, i) => line(i + 100)).join("");
    const long = `${"x".repeat(60)} DONE`;
    const last = `last ${"z".repeat(40)}`;
    await emit(farm, lease, `${before}READY\r\n${after}${long}\r\n${last}\r\n`);
    await eventually(async () => (await by(farm, ["log", lease.id, "--tail", "1"])).stdout.includes("last"), 5000);
    for (const format of ["lines", "raw"]) {
      const until = async (from: string, pattern: string) => {
        const flags = ["--since", from, "--until", pattern, "--max-bytes", "30", "--format", format];
        const read = await by(farm, ["log", lease.id, ...flags]);
        expect(read.code).toBe(0);
        expect(Buffer.byteLength(read.stdout)).toBeLessThanOrEqual(30);
        return { text: read.stdout.trimEnd(), cursor: /continue with --since (c_\S+)/i.exec(read.stderr)?.[1] ?? "" };
      };
      const ready = await until(since, "READY");
      expect(ready.text.endsWith("READY")).toBe(true);
      // Nothing between the match and the cursor is lost.
      const next = await by(farm, ["log", lease.id, "--since", ready.cursor, "--format", format]);
      expect(next.stdout.trimStart().startsWith("line 100 ")).toBe(true);
      // A line longer than --max-bytes is found, and the part with the match is printed.
      const done = await until(ready.cursor, "DONE");
      expect(done.text).toMatch(/^x+ DONE$/);
      const rest = await by(farm, ["log", lease.id, "--since", done.cursor, "--format", format]);
      expect(rest.stdout.trim()).toBe(last);
    }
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
      [["--tail", "0"], "--tail takes 1 to 1048576 lines"],
      [["--tail", "5", "--since", "c_1"], "--tail and --since do not go together"],
      [["--tail", "5", "--until", "x"], "--until needs --since"],
    ];
    for (const [flags, message] of cases) {
      const result = await by(farm, ["log", "l_1", ...flags]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(message);
      expect(result.requests).toEqual([]);
    }
  });
});
