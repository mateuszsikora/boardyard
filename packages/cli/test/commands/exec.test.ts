import { existsSync, realpathSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { leaseItem } from "@boardyard/server/src/db/schema.ts";
import { BoardyardError, LeaseRequestResultSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { ExecResultSchema, execOutcome, substitute } from "../../src/commands/exec.ts";
import { Interrupted } from "../../src/context.ts";
import { releasedNote } from "../../src/lease.ts";
import { by, eventually, jsonResponse, requestsTo, startFarm, tempDir } from "../helpers.ts";
import { PyClient } from "../tunnel/py-client.ts";

/** The port of the tunnel URL `by` noted on stderr, once it has. */
const portIn = (stderr: string): number | undefined => {
  const match = /rfc2217:\/\/localhost:(\d+)/.exec(stderr);
  return match === null ? undefined : Number(match[1]);
};

/** Runs `node -e script` as `by exec`'s command. */
const node = (script: string) => [process.execPath, "-e", script];

describe("by attach", () => {
  it("prints the URL, pipes a TCP client to the board, and exits 5 with the reason when the lease ends", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" });
    let port: number | undefined;
    const attached = by(farm, ["attach", lease.id], {
      onStderr: (text) => {
        port ??= portIn(text);
      },
    });
    await eventually(() => port !== undefined, 5000);
    const client = await PyClient.open(port as number);
    expect(await client.setBaud(921600)).toBe(921600);
    farm.transports.emit("/dev/ttyUSB2", "hello from the board\r\n");
    await eventually(() => client.data.includes("hello from the board"));
    client.write("to the board");
    await eventually(() => Buffer.from(farm.transports.written("/dev/ttyUSB2")).toString().endsWith("to the board"));
    // One tunnel per board: a second local client is turned away, the first keeps working.
    const second = connect(port as number, "127.0.0.1");
    second.on("error", () => {});
    await new Promise((resolve) => second.on("close", resolve));
    expect(client.closed).toBe(false);
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await attached;
    expect(result.code).toBe(5);
    expect(result.stdout).toBe(`rfc2217://localhost:${port}\n`);
    expect(result.stderr).toContain(`by: Lease ${lease.id} has ended. (released)`);
    expect(result.stderr).toContain("Refused a second local connection");
    await eventually(() => client.closed);
  });

  it("--json prints one line with the URL before it holds, and exits 5 when the lease ends unattended", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" });
    let stderr = "";
    const attached = by(farm, ["attach", lease.id, "--json"], {
      onStderr: (text) => {
        stderr = text;
      },
    });
    await eventually(() => portIn(stderr) !== undefined, 5000);
    // No local client: the lease's end is seen on the event stream.
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await attached;
    expect(result.code).toBe(5);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({
      url: `rfc2217://localhost:${portIn(stderr)}`,
      port: portIn(stderr),
      leaseId: lease.id,
      boardId: lease.items[0]?.board.id,
      tunnelInUse: false,
    });
    expect(result.stderr).not.toContain("Warning:");
  });

  it("warns before the URL when another client holds the tunnel, and still opens the port", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" });
    const boardId = lease.items[0]?.board.id as string;
    const monitor = new AbortController();
    const monitored = by(farm, ["monitor", lease.id], { signal: monitor.signal });
    await eventually(() => farm.server.engine.activity.isConnected(lease.id, boardId), 5000);
    let stderr = "";
    const attached = by(farm, ["attach", lease.id, "--json"], {
      onStderr: (text) => {
        stderr = text;
      },
    });
    await eventually(() => portIn(stderr) !== undefined, 5000);
    // Once the other client is gone, the port works.
    monitor.abort(new Interrupted("SIGINT"));
    await monitored;
    const client = await PyClient.open(portIn(stderr) as number);
    expect(await client.setBaud(921600)).toBe(921600);
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await attached;
    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject({ boardId, tunnelInUse: true });
    const warning = result.stderr.indexOf(
      `Warning: another client holds the tunnel to ${boardId}, such as a by monitor`,
    );
    expect(warning).toBeGreaterThanOrEqual(0);
    expect(warning).toBeLessThan(result.stderr.indexOf("rfc2217://"));
  });

  it("does not warn about a client that has just disconnected, which the server still counted at first", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" });
    let reads = 0;
    let stderr = "";
    const attached = by(farm, ["attach", lease.id, "--json"], {
      intercept: ({ method, path }) => {
        if (method !== "GET" || path !== `/api/v1/leases/${lease.id}` || ++reads > 1) return undefined;
        return jsonResponse(200, { ...lease, items: lease.items.map((item) => ({ ...item, tunnelConnected: true })) });
      },
      onStderr: (text) => {
        stderr = text;
      },
    });
    await eventually(() => portIn(stderr) !== undefined, 5000);
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await attached;
    expect(reads).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ tunnelInUse: false });
    expect(result.stderr).not.toContain("Warning:");
  });

  it("still opens the port, with the warning, when the second read of the lease fails", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" });
    let reads = 0;
    let stderr = "";
    const attached = by(farm, ["attach", lease.id, "--json"], {
      intercept: ({ method, path }) => {
        if (method !== "GET" || path !== `/api/v1/leases/${lease.id}`) return undefined;
        if (++reads > 1) return jsonResponse(403, new BoardyardError("forbidden").toBody());
        return jsonResponse(200, { ...lease, items: lease.items.map((item) => ({ ...item, tunnelConnected: true })) });
      },
      onStderr: (text) => {
        stderr = text;
      },
    });
    await eventually(() => portIn(stderr) !== undefined, 5000);
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await attached;
    expect(reads).toBe(2);
    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject({ tunnelInUse: true });
    expect(result.stderr).toContain("Warning: another client holds the tunnel");
  });

  it("exits 5 without a URL when the lease ends before the second read", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" });
    let reads = 0;
    const result = await by(farm, ["attach", lease.id], {
      intercept: async ({ method, path }) => {
        if (method !== "GET" || path !== `/api/v1/leases/${lease.id}`) return undefined;
        if (++reads > 1) {
          await farm.api("DELETE", `/leases/${lease.id}`, "alice");
          return undefined;
        }
        return jsonResponse(200, { ...lease, items: lease.items.map((item) => ({ ...item, tunnelConnected: true })) });
      },
    });
    expect(reads).toBe(2);
    expect(result.code).toBe(5);
    expect(result.stdout).toBe("");
  });

  it("does not warn about the tunnel of another board of the lease", async () => {
    const farm = await startFarm();
    const items = [{ chip: "esp32" }, { chip: "esp32c6" }];
    const answer = LeaseRequestResultSchema.parse((await farm.api("POST", "/leases", "alice", { items })).body);
    if (answer.kind !== "lease") throw new Error("expected a lease");
    const { lease } = answer;
    const [taken, free] = lease.items.map((item) => item.board.id) as [string, string];
    const monitor = new AbortController();
    const monitored = by(farm, ["monitor", lease.id, "--board", taken], { signal: monitor.signal });
    await eventually(() => farm.server.engine.activity.isConnected(lease.id, taken), 5000);
    let stderr = "";
    const attached = by(farm, ["attach", lease.id, "--board", free, "--json"], {
      onStderr: (text) => {
        stderr = text;
      },
    });
    await eventually(() => portIn(stderr) !== undefined, 5000);
    monitor.abort(new Interrupted("SIGINT"));
    await monitored;
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await attached;
    expect(JSON.parse(result.stdout)).toMatchObject({ boardId: free, tunnelInUse: false });
    expect(result.stderr).not.toContain("Warning:");
  });

  it("refuses an ended lease and a board outside the lease before it listens", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" });
    const wrong = await by(farm, ["attach", lease.id, "--board", "nope"]);
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain("is not part of lease");
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const ended = await by(farm, ["attach", lease.id]);
    expect(ended.code).toBe(5);
    expect(ended.stdout).toBe("");
    const port = await by(farm, ["attach", lease.id, "--port", "70000"]);
    expect(port.code).toBe(2);
  });

  it("keeps the local connection through a server restart, answers settings meanwhile and applies them after (AE4)", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" }, { idleTimeout: 1800 });
    const boardId = lease.items[0]?.board.id as string;
    let port: number | undefined;
    const attached = by(farm, ["attach", lease.id], {
      onStderr: (text) => {
        port ??= portIn(text);
      },
    });
    await eventually(() => port !== undefined, 5000);
    const client = await PyClient.open(port as number);
    expect(await client.setBaud(115200)).toBe(115200);
    farm.transports.emit("/dev/ttyUSB2", "before\r\n");
    await eventually(() => client.data.includes("before"));
    await farm.stop();
    // During the gap: a baud rate, DTR and a purge, each answered at once, as pySerial needs.
    expect(await client.setBaud(460800)).toBe(460800);
    expect(await client.request(5, [8])).toEqual([8]);
    expect(await client.request(12, [1])).toEqual([1]);
    client.write("lost in the gap");
    await farm.start();
    const item = () =>
      farm.server.repo.db
        .select()
        .from(leaseItem)
        .all()
        .find((row) => row.leaseId === lease.id && row.boardId === boardId);
    await eventually(() => item()?.baud === 460800 && item()?.dtr === true, 10_000);
    farm.transports.emit("/dev/ttyUSB2", "after\r\n");
    await eventually(() => client.data.includes("after"), 5000);
    expect(client.closed).toBe(false);
    // The answers to the replayed requests are not passed on: one answer per request the client made.
    expect(client.answers.filter((answer) => answer[0] === 101)).toHaveLength(2);
    expect(Buffer.from(farm.transports.written("/dev/ttyUSB2")).toString()).not.toContain("lost in the gap");
    expect(await client.setBaud(115200)).toBe(115200);
    expect(farm.leaseNow(lease.id)?.state).toBe("active");
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await attached;
    expect(result.code).toBe(5);
    expect(result.stderr).toMatch(/The tunnel to \S+ closed \(1001: Server shutdown\.\); reconnecting/);
    expect(result.stderr).toMatch(
      /open again; the latest baud rate and line levels were sent on; 15 bytes the client sent meanwhile were dropped\./,
    );
  }, 30_000);
});

describe("by monitor", () => {
  it("prints the board's output, sets --baud, and exits 5 when the lease ends", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" });
    let stderr = "";
    const monitored = by(farm, ["monitor", lease.id, "--baud", "74880"], {
      onStderr: (text) => {
        stderr = text;
      },
    });
    await eventually(() => stderr.includes("Monitoring"));
    await eventually(() => farm.transports.calls.some((call) => call.op === "baud" && call.baud === 74880));
    farm.transports.emit("/dev/ttyUSB2", Buffer.from([0x41, 0xff, 0x42, 0x0a]));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await monitored;
    expect(result.code).toBe(5);
    expect(Buffer.from(result.stdout, "utf8").includes("A")).toBe(true);
  });

  it("--json prints each piece of output as a base64 line, and Ctrl+C exits 130", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32c6" });
    const controller = new AbortController();
    let stderr = "";
    const monitored = by(farm, ["monitor", lease.id, "--json"], {
      signal: controller.signal,
      onStderr: (text) => {
        stderr = text;
      },
    });
    await eventually(() => stderr.includes("Monitoring"));
    await eventually(() => farm.server.engine.activity.isConnected(lease.id, lease.items[0]?.board.id as string));
    farm.transports.emit("/dev/ttyUSB2", "boot\r\n");
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort(new Interrupted("SIGINT"));
    const result = await monitored;
    expect(result.code).toBe(130);
    const data = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => Buffer.from(JSON.parse(line).data, "base64").toString())
      .join("");
    expect(data).toBe("boot\r\n");
    // Monitoring does not end the lease.
    expect(farm.leaseNow(lease.id)?.state).toBe("active");
  });
});

describe("by exec", () => {
  it("runs the command with BY_PORT, replaces $BY_PORT in its arguments, exits with its code and releases", async () => {
    const farm = await startFarm();
    const script = `
      const net = require("node:net");
      const [url] = process.argv.slice(1);
      if (url !== process.env.BY_PORT) process.exit(9);
      const socket = net.connect(Number(new URL(url.replace("rfc2217", "http")).port), "127.0.0.1");
      socket.on("data", (bytes) => {
        if (bytes.toString("latin1").includes("ready")) {
          console.log("lease " + process.env.BY_LEASE + " board " + process.env.BY_BOARD);
          process.exit(3);
        }
      });
      socket.on("connect", () => socket.write("ping"));
    `;
    const run = by(farm, ["exec", "--chip", "esp32c6", "--", ...node(script), "$BY_PORT"]);
    await eventually(() => Buffer.from(farm.transports.written("/dev/ttyUSB2")).toString().includes("ping"), 5000);
    farm.transports.emit("/dev/ttyUSB2", "ready\r\n");
    const result = await run;
    expect(result.code).toBe(3);
    const [lease] = await farm.leasesOf("alice");
    expect(result.stdout).toBe(`lease ${lease?.id} board ${lease?.items[0]?.board.id}\n`);
    expect(lease?.ended?.reason).toBe("released");
    // The last note names the board and how the command ended, so parallel sessions' stderr can be told apart.
    expect(result.stderr).toMatch(
      new RegExp(`Released lease ${lease?.id} \\(${lease?.items[0]?.board.id}\\) after \\d+s; node exited 3\\.\\n$`),
    );
  });

  it("keeps the lease while a silent command runs longer than its idle timeout", async () => {
    const farm = await startFarm();
    // 10 s of the farm's clock pass in 0.5 s; the command sleeps for 2 s, 40 s of the farm's clock.
    const result = await by(farm, [
      "exec",
      "--chip",
      "esp32c6",
      "--idle-timeout",
      "10s",
      "--json",
      "--",
      ...node("setTimeout(() => console.log('done'), 2000)"),
    ]);
    expect(result.code).toBe(0);
    const exec = ExecResultSchema.parse(JSON.parse(result.stdout));
    expect(exec).toMatchObject({ exitCode: 0, signal: null, released: true, error: null, interrupted: null });
    // With --json the command's stdout goes to stderr.
    expect(result.stderr).toContain("done\n");
    const [lease] = await farm.leasesOf("alice");
    expect(lease?.ended?.reason).toBe("released");
    expect(
      requestsTo(result, "POST", "/api/v1/leases/").filter((r) => r.path.endsWith("/renew")).length,
    ).toBeGreaterThan(2);
  });

  it("says once that the lease cannot be renewed while the farm is away, however often it tries", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["exec", "--chip", "esp32c6", "--", ...node("setTimeout(() => {}, 3500)")], {
      intercept: (request) => {
        if (request.path.endsWith("/renew"))
          throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
        return undefined;
      },
    });
    expect(result.code, result.stderr).toBe(0);
    // Two renewals at least, each sent three times.
    const renewals = requestsTo(result, "POST", "/api/v1/leases/").filter((r) => r.path.endsWith("/renew"));
    expect(renewals.length).toBeGreaterThan(3);
    expect(result.stderr.match(/Could not renew lease/g)).toHaveLength(1);
    expect(result.stderr).not.toContain("trying again (");
  });

  it("on Ctrl+C passes the signal on, releases the lease before it exits, and exits 130 (AE7)", async () => {
    const farm = await startFarm();
    const controller = new AbortController();
    let stderr = "";
    const run = by(farm, ["exec", "--chip", "esp32c6", "--", ...node("setInterval(() => {}, 1000)")], {
      signal: controller.signal,
      onStderr: (text) => {
        stderr = text;
      },
    });
    await eventually(() => stderr.includes("running"), 5000);
    controller.abort(new Interrupted("SIGINT"));
    const result = await run;
    expect(result.code).toBe(130);
    const [lease] = await farm.leasesOf("alice");
    expect(lease?.ended?.reason).toBe("released");
    expect(result.stderr).toContain("by: interrupted by SIGINT");
    // Released at once, noted when the command has ended, with the signal that ended it.
    expect(result.stderr).toMatch(
      new RegExp(
        `Released lease ${lease?.id} \\(${lease?.items[0]?.board.id}\\) after \\d+s; node was ended by SIGINT\\.`,
      ),
    );
  });

  it("stops the command with SIGTERM when the reader of by's output went away, releases and exits 141", async () => {
    const farm = await startFarm();
    const controller = new AbortController();
    // Ignores SIGPIPE, as Python and Node.js programs do.
    const script = "process.on('SIGPIPE', () => {}); console.log('ready'); setInterval(() => {}, 1000)";
    const result = await by(farm, ["exec", "--chip", "esp32c6", "--json", "--", ...node(script)], {
      signal: controller.signal,
      onStderr: (text) => {
        if (text.includes("ready\n")) controller.abort(new Interrupted("SIGPIPE"));
      },
    });
    expect(result.code).toBe(141);
    expect(ExecResultSchema.parse(JSON.parse(result.stdout))).toMatchObject({
      exitCode: null,
      signal: "SIGTERM",
      released: true,
      error: null,
      interrupted: "SIGPIPE",
    });
  });

  it("does not start the command after a Ctrl+C that came once the lease was granted, and releases", async () => {
    const farm = await startFarm();
    const controller = new AbortController();
    const marker = join(tempDir("by-exec-"), "ran");
    const result = await by(
      farm,
      [
        "exec",
        "--chip",
        "esp32c6",
        "--json",
        "--",
        ...node(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`),
      ],
      {
        signal: controller.signal,
        onStderr: (text) => {
          if (text.includes("Leased ")) controller.abort(new Interrupted("SIGINT"));
        },
      },
    );
    expect(result.code).toBe(130);
    expect(existsSync(marker)).toBe(false);
    // Never spawned: no exit code and no signal, where a command started and then stopped would have SIGINT.
    expect(ExecResultSchema.parse(JSON.parse(result.stdout))).toMatchObject({
      exitCode: null,
      signal: null,
      released: true,
      interrupted: "SIGINT",
    });
    const [lease] = await farm.leasesOf("alice");
    expect(lease?.ended?.reason).toBe("released");
  });

  it("runs the command in the working directory and keeps a signal's exit code when the release fails", async () => {
    const farm = await startFarm();
    const cwd = tempDir("by-exec-cwd-");
    const result = await by(
      farm,
      ["exec", "--chip", "esp32c6", "--", ...node('console.log(process.cwd()); process.kill(process.pid, "SIGKILL")')],
      {
        cwd,
        intercept: (request) =>
          request.method === "DELETE"
            ? jsonResponse(403, { error: { code: "lease_not_owned", message: "Not yours." } })
            : undefined,
      },
    );
    expect(result.code).toBe(128 + 9);
    expect(realpathSync(result.stdout.trim())).toBe(realpathSync(cwd));
    expect(result.stderr).toContain("Could not release lease");
  });

  it("stops the command and exits 5 when the lease ends under it", async () => {
    const farm = await startFarm();
    let stderr = "";
    const run = by(farm, ["exec", "--chip", "esp32c6", "--", ...node("setInterval(() => {}, 1000)")], {
      onStderr: (text) => {
        stderr = text;
      },
    });
    await eventually(() => stderr.includes("running"), 5000);
    const [lease] = await farm.leasesOf("alice");
    await farm.api("DELETE", `/leases/${lease?.id}`, "alice");
    const result = await run;
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("(released) Stopping");
  });

  it("exits 2 for a missing command, before and after leasing", async () => {
    const farm = await startFarm();
    const none = await by(farm, ["exec", "--chip", "esp32c6"]);
    expect(none.code).toBe(2);
    expect(none.requests).toHaveLength(0);
    const missing = await by(farm, ["exec", "--chip", "esp32c6", "--", "/nonexistent/command"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("Cannot run /nonexistent/command");
    const [lease] = await farm.leasesOf("alice");
    expect(lease?.ended?.reason).toBe("released");
  });

  it("ends with a note that names the lease, the board, the time held and how the command ended", () => {
    expect(releasedNote("l-1", "c6-a1b2c3", 134_400, execOutcome(["/usr/bin/esptool", "chip-id"], 0, null))).toBe(
      "Released lease l-1 (c6-a1b2c3) after 2m14s; esptool exited 0.",
    );
    expect(releasedNote("l-1", "c6-a1b2c3", 900, execOutcome(["sh", "-c", "sleep 9"], null, "SIGTERM"))).toBe(
      "Released lease l-1 (c6-a1b2c3) after 1s; sh was ended by SIGTERM.",
    );
    expect(releasedNote("l-1", "c6-a1b2c3", 0, execOutcome(["/nonexistent/flasher"], null, null))).toBe(
      "Released lease l-1 (c6-a1b2c3) after 0s; flasher did not run.",
    );
  });

  it("replaces $BY_PORT, $BY_LEASE and $BY_BOARD, also in braces, but not longer names", () => {
    const variables = { BY_PORT: "rfc2217://localhost:4000", BY_LEASE: "l1", BY_BOARD: "b1" };
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell form ${NAME} is what is replaced.
    expect(substitute(["$BY_PORT?timeout=30", "${BY_LEASE}x", "$BY_BOARD", "$BY_PORTS", "$OTHER"], variables)).toEqual([
      "rfc2217://localhost:4000?timeout=30",
      "l1x",
      "b1",
      "$BY_PORTS",
      "$OTHER",
    ]);
  });
});
