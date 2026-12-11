// The shared harness of the end-to-end suite against esp32sim (plan U19): a real server with the esp driver, the
// owner account and an agent token created the way an owner does it (first run, then a token; plan U22), one
// simulated board of the chip under test defined through the owner API with the owner's session, the `by` CLI run
// as a child process with the token, and polling of the API with the token. What the suite needs installed is in docs/features/sim-boards-technical.md.

import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { EspDriver } from "../../packages/server/src/drivers/esp/driver.ts";
import type { Logger } from "../../packages/server/src/log.ts";
import { type RunningServer, startServer } from "../../packages/server/src/main.ts";
import {
  type BoardDetail,
  BoardDetailSchema,
  ESP_CHIPS,
  type Lease,
  LeaseListSchema,
  type LogEntry,
  LogReadSchema,
  SimBoardDefinitionSchema,
} from "../../packages/shared/src/index.ts";

export type EspChip = (typeof ESP_CHIPS)[number];

/** The chips under test: `SIM_CHIP` alone (CI runs one chip per job), or all four M1 chips. */
export function chipsUnderTest(): readonly EspChip[] {
  const selected = process.env.SIM_CHIP;
  if (selected === undefined || selected === "") return ESP_CHIPS;
  const chip = ESP_CHIPS.find((each) => each === selected);
  if (chip === undefined) throw new Error(`Unknown SIM_CHIP ${selected}; one of ${ESP_CHIPS.join(", ")}`);
  return [chip];
}

/** The MAC each simulated board is defined with. */
export const MACS: Record<EspChip, string> = {
  esp32: "02:00:00:00:32:01",
  esp32s3: "02:00:00:00:53:01",
  esp32c3: "02:00:00:00:c3:01",
  esp32c6: "02:00:00:00:c6:01",
};

export const IDLE_FIRMWARE_DIR = process.env.IDLE_FIRMWARE_DIR ?? "firmware/idle/dist";

/** The idle firmware image of `chip`, a merged image: the suite uses it both as the owner's image and as the app. */
export function idleImage(chip: EspChip): string {
  return join(IDLE_FIRMWARE_DIR, `boardyard-idle-${chip}.bin`);
}

/** One heartbeat line of the idle firmware (docs/idle-heartbeat-v1.md). */
export const HEARTBEAT = /BOARDYARD-IDLE v1 [^\r\n]+/;
/** The first line the ROM prints after a reset. */
export const ROM_BANNER = /rst:0x[0-9a-f]+/;

/**
 * esptool's settings for the simulator (docs/features/sim-boards-technical.md#end-to-end-test). `connect_attempts`
 * (esptool's default is 7) because the classic ESP32's ROM in esp32sim v0.4.0 drops about half of esptool's
 * connection attempts, each with all of its SYNC packets.
 */
const ESPTOOL_CFG = "[esptool]\ntimeout = 60\nmem_end_rom_timeout = 2\nconnect_attempts = 20\n";

/**
 * The directory of the suite's sitecustomize.py, which makes pySerial's RFC2217 client poll for the server's answers
 * every millisecond instead of every 50 ms (docs/features/sim-boards-technical.md#end-to-end-test).
 */
const FAST_RFC2217_DIR = fileURLToPath(new URL("python", import.meta.url));

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** How long a cleanup of a simulated board may take: a full erase, the idle flash and the heartbeat. */
export const CLEANUP_TIMEOUT_MS = 15 * 60_000;

/** `uptime` of every heartbeat in `text`, in order. */
export function uptimes(text: string): number[] {
  return [...text.matchAll(/BOARDYARD-IDLE v1 [^\r\n]*?\buptime=(\d+)/g)].map((match) => Number(match[1]));
}

/** The lease ID of `by`'s note `Leased <board> (<chip>) as <lease>; …`, which it writes to stderr. */
export function leasedId(stderr: string, boardId: string, chip: string): string {
  const id = stderr.match(new RegExp(`Leased ${boardId} \\(${chip}\\) as ([^;.\\s]+)`))?.[1];
  assert.ok(id, `no "Leased ${boardId} (${chip}) as …" note in:\n${stderr}`);
  return id;
}

export type ByResult = { code: number; stdout: string; stderr: string };

/** A `by` started in the background: what it printed so far, and its end. */
export type ByProcess = {
  readonly child: ChildProcess;
  stdout: string;
  stderr: string;
  readonly exited: Promise<ByResult>;
  /** Resolves once stdout or stderr matches `pattern`, and fails after `timeoutMs`. */
  waitFor(stream: "stdout" | "stderr", pattern: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
};

export type Farm = {
  readonly chip: EspChip;
  readonly mac: string;
  readonly boardId: string;
  readonly dir: string;
  /** The agent token `by` and `api()` use. */
  readonly token: string;
  /** Every line the server logged, across restarts. */
  readonly logs: string[];
  /** The running server; a new one after `restart()`. */
  readonly server: RunningServer;
  url(): string;
  /** Runs `by` with `args` against the server, with the agent token, and resolves with its exit code and output. */
  by(args: readonly string[], timeoutMs?: number): Promise<ByResult>;
  /** Starts `by` with `args` in the background; it is killed when the test ends. */
  spawnBy(args: readonly string[]): ByProcess;
  /** A request to `/api/v1<path>` with the agent token. */
  api(path: string, init?: RequestInit): Promise<Response>;
  board(): Promise<BoardDetail>;
  lease(id: string): Promise<Lease>;
  /** The lines and markers of the lease's session log, from the start. */
  log(leaseId: string): Promise<LogEntry[]>;
  /** Polls the board until its status is `status`, and fails with its last state after `timeoutMs`. */
  waitForBoard(status: string, timeoutMs?: number): Promise<BoardDetail>;
  /** Stops the server and starts a new one on the same port and data directory, as a container restart would. */
  restart(): Promise<void>;
};

/** Polls `check` every 250 ms until it returns a value, and throws `describe()` after `timeoutMs`. */
export async function eventually<T>(
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs: number,
  describe: () => string | Promise<string>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(await describe());
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * Starts a server with the esp driver and defines one simulated board of `chip`, whose initial image is the chip's
 * idle firmware. Everything is stopped and removed when the test ends.
 */
export async function startFarm(t: TestContext, chip: EspChip): Promise<Farm> {
  const mac = MACS[chip];
  const firmware = await readFile(idleImage(chip));
  const dir = await mkdtemp(join(tmpdir(), "boardyard-e2e-"));
  const children: ChildProcess[] = [];
  // Assigned by the first start below; a start that throws leaves it undefined, and the cleanup still runs.
  let server: RunningServer | undefined;
  // The server's esptool inherits the environment, so the flash and the cleanup use the simulator's timeouts too.
  const cfgFile = process.env.ESPTOOL_CFGFILE;
  const pythonPath = process.env.PYTHONPATH;
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    try {
      await server?.close();
    } finally {
      restoreEnv("ESPTOOL_CFGFILE", cfgFile);
      restoreEnv("PYTHONPATH", pythonPath);
      if (process.env.E2E_KEEP !== "1") await rm(dir, { recursive: true, force: true });
    }
  });
  process.env.ESPTOOL_CFGFILE = join(dir, "esptool.cfg");
  await writeFile(process.env.ESPTOOL_CFGFILE, ESPTOOL_CFG);
  // Every Python started from here on (the server's esptool, `by exec`'s, pySerial) loads FAST_RFC2217_DIR's
  // sitecustomize.py.
  process.env.PYTHONPATH = pythonPath ? `${FAST_RFC2217_DIR}${delimiter}${pythonPath}` : FAST_RFC2217_DIR;
  const logs: string[] = [];
  const log = (line: string) => {
    logs.push(line);
    if (process.env.E2E_VERBOSE === "1") process.stderr.write(`[server] ${line}\n`);
  };
  const logger: Logger = {
    info: (message) => log(message),
    warn: (message) => log(`WARNING: ${message}`),
    error: (message, error) => log(`ERROR: ${message}${error === undefined ? "" : ` ${String(error)}`}`),
  };
  const config = {
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    extraHosts: [],
    trustedProxies: [],
    adminSocket: join(dir, "admin.sock"),
    authSecretFile: join(dir, "auth-secret"),
    farmKeyFile: join(dir, "farm-key"),
    idleFirmwareDir: IDLE_FIRMWARE_DIR,
    timesyncDir: join(dir, "timesync"),
  };
  const start = (port: number) => startServer({ ...config, port }, { drivers: [new EspDriver()], logger });
  server = await start(0);
  /** The server now; set from here on, since a failed start throws out of startFarm. */
  const current = (): RunningServer => {
    assert.ok(server, "the server is not running");
    return server;
  };
  // The owner's first run, then an agent token, as on a fresh install; the session cookie serves the owner routes.
  const origin = () => current().url;
  const created = await fetch(`${origin()}/api/v1/first-run`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: origin() },
    body: JSON.stringify({ email: "owner@example.com", password: "e2e owner password" }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const cookie = created.headers.getSetCookie().find((each) => each.startsWith("boardyard.session_token="));
  assert.ok(cookie, "first run set no session cookie");
  const session = cookie.split(";")[0] as string;
  const owner = (path: string, init: RequestInit = {}) =>
    fetch(`${origin()}${path}`, {
      ...init,
      headers: { "content-type": "application/json", origin: origin(), cookie: session, ...init.headers },
    });
  const minted = await owner("/api/v1/tokens", { method: "POST", body: JSON.stringify({ name: "e2e" }) });
  assert.equal(minted.status, 201, await minted.clone().text());
  const { key: token } = (await minted.json()) as { key: string };

  // `by` reads its server and token from the environment, and HOME keeps it off the developer's own config file.
  const byEnv = () => ({ ...process.env, BOARDYARD_SERVER: current().url, BOARDYARD_TOKEN: token, HOME: dir });
  const byArgs = (args: readonly string[]) => ["packages/cli/src/main.ts", ...args];

  await mkdir(join(dir, "sim-images"));
  await writeFile(join(dir, "sim-images", "idle.bin"), firmware);
  const defined = await owner("/api/v1/sim-boards", {
    method: "POST",
    body: JSON.stringify({ chip, mac, image: "idle.bin" }),
  });
  assert.equal(defined.status, 201, await defined.clone().text());
  const { id: boardId } = SimBoardDefinitionSchema.parse(await defined.json());

  const farm: Farm = {
    chip,
    mac,
    boardId,
    dir,
    token,
    logs,
    get server() {
      return current();
    },
    url: () => current().url,
    by: (args, timeoutMs = 20 * 60_000) =>
      new Promise((resolve) => {
        const child = execFile(
          process.execPath,
          byArgs(args),
          { env: byEnv(), timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
          (error, stdout, stderr) => {
            const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
            resolve({ code, stdout, stderr });
          },
        );
        children.push(child);
      }),
    spawnBy(args) {
      const child = spawn(process.execPath, byArgs(args), { env: byEnv(), stdio: ["ignore", "pipe", "pipe"] });
      children.push(child);
      const process_: ByProcess = {
        child,
        stdout: "",
        stderr: "",
        exited: new Promise((resolve) => {
          child.on("close", (code, signal) =>
            resolve({
              // A signal gives 128 plus its number, as a shell reports it.
              code: code ?? (signal === null ? -1 : 128 + constants.signals[signal]),
              stdout: process_.stdout,
              stderr: process_.stderr,
            }),
          );
        }),
        waitFor: (stream, pattern, timeoutMs = 60_000) =>
          eventually(
            () => process_[stream].match(pattern) ?? undefined,
            timeoutMs,
            () =>
              `by ${args.join(" ")}: no ${pattern} on ${stream}; stdout:\n${process_.stdout}\nstderr:\n${process_.stderr}`,
          ),
      };
      child.stdout.on("data", (bytes: Buffer) => {
        process_.stdout += bytes.toString("utf8");
      });
      child.stderr.on("data", (bytes: Buffer) => {
        process_.stderr += bytes.toString("utf8");
      });
      return process_;
    },
    api: (path, init = {}) =>
      fetch(`${current().url}/api/v1${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...init.headers },
      }),
    board: async () => BoardDetailSchema.parse(await (await farm.api(`/boards/${boardId}`)).json()),
    async lease(id) {
      // From the list, which, unlike `GET /leases/:id`, also returns an ended lease and is not activity on it.
      const { leases } = LeaseListSchema.parse(await (await farm.api("/leases?owner=me")).json());
      const lease = leases.find((each) => each.id === id);
      assert.ok(lease, `no lease ${id} among ${leases.map((each) => each.id).join(", ")}`);
      return lease;
    },
    async log(leaseId) {
      const entries: LogEntry[] = [];
      let since: string | undefined;
      for (;;) {
        const query = new URLSearchParams({ format: "lines", ...(since === undefined ? {} : { since }) });
        const response = await farm.api(`/leases/${leaseId}/log?${query}`);
        assert.equal(response.status, 200, await response.clone().text());
        const read = LogReadSchema.parse(await response.json());
        assert.equal(read.format, "lines");
        if (read.format !== "lines") return entries;
        entries.push(...read.entries);
        if (!read.truncated) return entries;
        since = read.cursor;
      }
    },
    async waitForBoard(status, timeoutMs = CLEANUP_TIMEOUT_MS) {
      let last: BoardDetail | undefined;
      const describe = () =>
        `board ${boardId} is ${last?.status} (${JSON.stringify(last?.unavailableReason)}), not ${status}; server log:\n${logs.slice(-30).join("\n")}`;
      return eventually(
        async () => {
          last = await farm.board();
          if (last.status === status) return last;
          // Nothing takes a simulated board out of `error` (it is not healthchecked), so there is no point in waiting.
          if (last.status === "error") throw new Error(describe());
          return undefined;
        },
        timeoutMs,
        describe,
      );
    },
    async restart() {
      const { port } = current();
      await current().close();
      server = await start(port);
    },
  };
  return farm;
}
