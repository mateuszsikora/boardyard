// Shared helpers of the `by` tests: a real server (packages/server) with the fake driver, a fake USB tree and fake
// serial ports whose boards print a boot log on every reset, run on a fake clock that a ticker moves 20 times
// faster than real time (200 ms every 10 ms); and `by`, which runs the CLI's main() in-process against it and keeps
// what it printed.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal, PrincipalResolver } from "@boardyard/server/src/auth/principal.ts";
import { FakeClock } from "@boardyard/server/src/clock.ts";
import { FakeDeviceSource } from "@boardyard/server/src/devices/fake-source.ts";
import type { ProbedHardware } from "@boardyard/server/src/drivers/contract.ts";
import { FakeDriver } from "@boardyard/server/src/drivers/fake.ts";
import { FakeTransports } from "@boardyard/server/src/serial/fake-transport.ts";
import { EspResetDetector } from "@boardyard/server/src/tunnel/esp-reset-detector.ts";
import { eventually, startTestServer } from "@boardyard/server/test/helpers.ts";
import { type Lease, LeaseRequestResultSchema, LeaseSchema } from "@boardyard/shared";
import { afterEach } from "vitest";
import type { FetchLike } from "../src/client.ts";
import type { Terminal } from "../src/context.ts";
import { httpFetch } from "../src/http.ts";
import { main } from "../src/main.ts";

export { eventually };

/** The ROM's banner, printed on every reset. */
export const BANNER = "rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)";
/** What the fake firmware prints when its NVS partition is blank: a first boot. */
export const FIRST_BOOT = "I (310) app: first boot: nvs initialised, phy calibrated";
/** What it prints on every later boot. */
export const WARM_BOOT = "I (310) app: warm boot";

/** Where the fake firmware keeps its NVS partition. */
export const NVS_OFFSET = 0x9000;

const tickers: NodeJS.Timeout[] = [];
afterEach(() => {
  for (const ticker of tickers.splice(0)) clearInterval(ticker);
});

/** Resolves `Authorization: Bearer <name>` to the agent token `name`; no header is the token `anonymous`. */
const bearer: PrincipalResolver = (request): Principal => {
  const name = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "anonymous";
  return { kind: "token", owner: { kind: "token", name }, scopes: new Set(["agent"]) };
};

/** A board of the farm; `revision` makes its probe read the chip's hardware with that silicon revision. */
export type FarmBoard = { usbPath: string; tty: string; chip: string; mac: string; revision?: string };

/** Two ESP32s and an ESP32-C6 (silicon revision v0.2) on CP2102 bridges in the UH720's slots 1-2:2 to 1-2:4. */
export const DEFAULT_BOARDS: FarmBoard[] = [
  { usbPath: "1-2.2", tty: "ttyUSB0", chip: "esp32", mac: "7c:df:a1:00:00:01" },
  { usbPath: "1-2.3", tty: "ttyUSB1", chip: "esp32", mac: "7c:df:a1:00:00:02" },
  { usbPath: "1-2.4", tty: "ttyUSB2", chip: "esp32c6", mac: "7c:df:a1:00:00:03", revision: "v0.2" },
];

/**
 * A running farm. Each board plays firmware that prints BANNER on a reset, then FIRST_BOOT when its NVS partition is
 * blank (it starts blank, and a flash that writes 0xFF at NVS_OFFSET blanks it again) and WARM_BOOT otherwise.
 * `restart()` stops the server and starts a new one on the same port and data directory, with the same boards
 * plugged in, as a container restart would; `server`, `devices`, `driver` and `transports` are then the new ones.
 */
/** What esptool would print about a chip of `chip` with `revision`, as the fake driver's probe answers it. */
function hardwareOf(chip: string, mac: string, revision: string): ProbedHardware {
  const model = chip.toUpperCase().replace(/^ESP32(?=.)/, "ESP32-");
  return {
    description: `${model} (QFN32) (revision ${revision})`,
    model,
    package: "QFN32",
    revision,
    features: ["Wi-Fi 6", "BT 5 (LE)"],
    crystal: "40MHz",
    usbMode: null,
    mac,
    eui64: null,
    flash: { manufacturer: "46", device: "4016", size: 4 * 1024 * 1024, type: null, voltage: null },
    esptool: "5.7.0",
  };
}

export async function startFarm(boards: FarmBoard[] = DEFAULT_BOARDS, options: { realAuth?: boolean } = {}) {
  const clock = new FakeClock();
  const nvsBlank = new Map<string, boolean>(boards.map((board) => [board.usbPath, true]));
  const dataDir = tempDir("by-farm-");

  const boot = async (port?: number) => {
    const devices = FakeDeviceSource.uh720();
    const driver = new FakeDriver();
    const transports = new FakeTransports();
    const flashesSeen = new Map<string, number>();
    for (const board of boards) {
      devices.plug({ usbPath: board.usbPath, vid: "10c4", pid: "ea60", tty: board.tty });
      driver.answer(board.usbPath, {
        chip: board.chip,
        mac: board.mac,
        flashSize: 4 * 1024 * 1024,
        hardware: board.revision === undefined ? null : hardwareOf(board.chip, board.mac, board.revision),
      });
      const detector = new EspResetDetector();
      transports.listen((call) => {
        if (call.path !== `/dev/${board.tty}` || call.op !== "lines") return;
        if (detector.change(call.lines) !== "run") return;
        const flashes = driver.callsOf("flash").filter((each) => each.usbPath === board.usbPath);
        for (const flash of flashes.slice(flashesSeen.get(board.usbPath) ?? 0)) {
          const nvs = flash.image?.parts.find(
            (part) => part.offset <= NVS_OFFSET && NVS_OFFSET < part.offset + part.data.length,
          );
          if (nvs?.data[NVS_OFFSET - nvs.offset] === 0xff) nvsBlank.set(board.usbPath, true);
        }
        flashesSeen.set(board.usbPath, flashes.length);
        const first = nvsBlank.get(board.usbPath) === true;
        nvsBlank.set(board.usbPath, false);
        transports.emit(`/dev/${board.tty}`, `ets Jun  8 2016\r\n${BANNER}\r\n${first ? FIRST_BOOT : WARM_BOOT}\r\n`);
      });
    }
    const { server } = await startTestServer({
      clock,
      devices,
      drivers: [driver],
      openTransport: transports.open,
      // Real accounts take tokens the owner made; else every Bearer value is the token of that name.
      ...(options.realAuth === true ? { realAuth: true, loginLimit: { failureDelayMs: 0 } } : { resolve: bearer }),
      dataDir,
      ...(port === undefined ? {} : { port }),
    });
    await server.boards.settled();
    return { server, devices, driver, transports };
  };

  let current = await boot();
  let running = true;
  const ticker = setInterval(() => {
    if (running) clock.advance(200);
  }, 10);
  tickers.push(ticker);

  /** A request to the server as the token `as`. */
  const api = async (method: string, path: string, as: string, body?: unknown) => {
    const response = await fetch(`${current.server.url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${as}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  };

  return {
    get server() {
      return current.server;
    },
    get devices() {
      return current.devices;
    },
    get driver() {
      return current.driver;
    },
    get transports() {
      return current.transports;
    },
    clock,
    api,
    /** Stops or restarts the fake clock's ticker. */
    pause: (paused: boolean) => {
      running = !paused;
    },
    /** Stops the server; `start()` starts it again. Between the two, nothing listens on its port. */
    stop: async () => {
      await current.server.close();
    },
    /** Starts the server again on the same port and data directory, after `stop()`. */
    start: async () => {
      current = await boot(current.server.port);
    },
    /** Leases a board for the token `as` through the API. */
    lease: async (
      as: string,
      selector: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ): Promise<Lease> => {
      const answer = LeaseRequestResultSchema.parse((await api("POST", "/leases", as, { selector, ...extra })).body);
      if (answer.kind !== "lease") throw new Error("expected a lease");
      return answer.lease;
    },
    /** The lease as the server has it now, without touching it. */
    leaseNow: (id: string) => {
      const lease = current.server.engine.getLease(id);
      return lease === undefined ? undefined : lease;
    },
    /** Every lease of the token `as`. */
    leasesOf: async (as: string): Promise<Lease[]> => {
      const { body } = await api("GET", "/leases?owner=me&limit=1000", as);
      return LeaseSchema.array().parse((body as { leases: unknown }).leases);
    },
  };
}

export type Farm = Awaited<ReturnType<typeof startFarm>>;

export type Request = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: RequestInit["body"];
};

export type ByOptions = {
  as?: string;
  /** Answers a request instead of the server, or passes it on with undefined; may wait first. */
  intercept?: (request: Request) => Promise<Response | undefined> | Response | undefined;
  signal?: AbortSignal;
  home?: string;
  env?: Record<string, string>;
  cwd?: string;
  /** Replaces the CLI's 10 s limit on releases and cancels. */
  cleanupTimeoutMs?: number;
  /** Replaces the CLI's 300 s wait for an answer (ANSWER_TIMEOUT_MS). */
  answerTimeoutMs?: number;
  /** Replaces the tunnels' reconnect pauses (50, 100, 200 ms here) and first-connect wait. */
  tunnel?: { delays?: readonly number[]; firstConnectMs?: number };
  /** What `by login` may ask and open; none by default. */
  terminal?: Terminal;
  /** Multiplies `by login`'s poll interval: 0.01 here, so 5 s is 50 ms. */
  pollScale?: number;
};

export type ByResult = {
  code: number;
  stdout: string;
  stderr: string;
  /** Every request `by` sent, in order. */
  requests: Request[];
};

export const tempDir = (prefix = "by-test-") => mkdtempSync(join(tmpdir(), prefix));

/**
 * Runs `by args` against `farm` as the token `as` (`alice` by default). `onStderr` sees stderr as it is written, so a
 * test can act when the CLI reaches a step.
 */
export async function by(
  farm: Farm | { server: { url: string } },
  args: string[],
  options: ByOptions & { onStderr?: (text: string) => void } = {},
): Promise<ByResult> {
  const stdout: Uint8Array[] = [];
  let stderr = "";
  const requests: Request[] = [];
  const fetchLike: FetchLike = async (url, init) => {
    const request: Request = {
      method: init.method ?? "GET",
      path: url.pathname + url.search,
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body,
    };
    requests.push(request);
    // An intercept that waits is cut short by the request's signal, as a real request would be.
    const signal = init.signal;
    const aborted = new Promise<never>((_, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    aborted.catch(() => {});
    const answer = await Promise.race([Promise.resolve(options.intercept?.(request)), aborted]);
    // Not intercepted: sent with by's own transport, as the bin sends it.
    return answer ?? httpFetch(url, init);
  };
  const code = await main(args, {
    stdout: (chunk) => stdout.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    stderr: (text) => {
      stderr += text;
      options.onStderr?.(stderr);
    },
    env: { BOARDYARD_SERVER: farm.server.url, BOARDYARD_TOKEN: options.as ?? "alice", ...options.env },
    cwd: options.cwd ?? process.cwd(),
    home: options.home ?? tempDir("by-home-"),
    platform: process.platform,
    signal: options.signal ?? new AbortController().signal,
    fetch: fetchLike,
    heartbeatCapMs: 200,
    tunnel: options.tunnel ?? { delays: [50, 100, 200] },
    hostname: "Laptop.local",
    pollScale: options.pollScale ?? 0.01,
    // `acquire --until DURATION` counts from the server's fake clock, as it would from a real one.
    ...("clock" in farm ? { now: () => farm.clock.now().getTime() } : {}),
    ...(options.terminal === undefined ? {} : { terminal: options.terminal }),
    ...(options.cleanupTimeoutMs === undefined ? {} : { cleanupTimeoutMs: options.cleanupTimeoutMs }),
    ...(options.answerTimeoutMs === undefined ? {} : { answerTimeoutMs: options.answerTimeoutMs }),
  });
  return { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr, requests };
}

/** The requests of one route, e.g. `DELETE /api/v1/leases/`. */
export function requestsTo(result: ByResult, method: string, pathPrefix: string): Request[] {
  return result.requests.filter((request) => request.method === method && request.path.startsWith(pathPrefix));
}

/** A JSON answer, as a fake server would send it. */
export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
