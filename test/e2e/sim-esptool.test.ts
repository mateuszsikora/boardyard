import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { parseIdleHeartbeat } from "../../packages/server/src/cleanup/idle-heartbeat.ts";
import { EspDriver } from "../../packages/server/src/drivers/esp/driver.ts";
import { parseChipInfo } from "../../packages/server/src/drivers/esp/esptool.ts";
import { startServer } from "../../packages/server/src/main.ts";

import {
  BoardDetailSchema,
  ESP_CHIPS,
  FlashResultSchema,
  LeaseRequestResultSchema,
  SimBoardDefinitionSchema,
} from "../../packages/shared/src/index.ts";

const chips = ESP_CHIPS;
const selected = process.env.SIM_CHIP;
if (selected && !chips.some((chip) => chip === selected)) throw new Error("Unknown SIM_CHIP");
for (const chip of chips.filter((chip) => !selected || chip === selected)) {
  test(chip, async (t) => {
    const mac = "02:00:00:00:00:01";
    const idleFirmwareDir = process.env.IDLE_FIRMWARE_DIR ?? "firmware/idle/dist";
    const image = join(idleFirmwareDir, `boardyard-idle-${chip}.bin`);
    const firmware = await readFile(image);
    const dir = await mkdtemp(join(tmpdir(), "boardyard-sim-"));
    const server = await startServer(
      {
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        insecureOpen: true,
        adminSocket: join(dir, "admin.sock"),
        idleFirmwareDir,
        timesyncDir: join(dir, "timesync"),
      },
      { drivers: [new EspDriver()] },
    );
    t.after(async () => {
      try {
        await server.close();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
    await mkdir(join(dir, "sim-images"));
    await writeFile(join(dir, "sim-images", "idle.bin"), firmware);
    const response = await fetch(`${server.url}/api/v1/sim-boards`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chip, mac, image: "idle.bin" }),
    });
    assert.equal(response.status, 201);
    const { id: boardId } = SimBoardDefinitionSchema.parse(await response.json());
    assert.equal(await server.sims.driverPort(boardId), undefined);
    const acquired = await fetch(`${server.url}/api/v1/leases`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ selector: { family: "sim", chip }, idleTimeout: 1800 }),
    });
    assert.equal(acquired.status, 201);
    const lease = LeaseRequestResultSchema.parse(await acquired.json());
    assert.equal(lease.kind, "lease");
    const port = await server.recordings.readyPort(lease.lease.id, boardId);
    const path = await server.sims.driverPort(boardId);
    assert.ok(port && path);

    const bridge = createServer({ pauseOnConnect: true }, (socket) => {
      const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/api/v1/leases/${lease.lease.id}/tunnel`);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        socket.on("data", (bytes) => ws.send(bytes));
        socket.resume();
      };
      ws.onmessage = ({ data }) => {
        if (data instanceof ArrayBuffer) socket.write(Buffer.from(data));
      };
      ws.onerror = ws.onclose = () => socket.destroy();
      socket.on("error", () => socket.destroy());
      socket.on("close", () => ws.close());
    });
    bridge.listen(0, "127.0.0.1");
    await once(bridge, "listening");
    t.after(() => bridge.close());
    const address = bridge.address();
    assert.ok(address && typeof address !== "string");
    const agentPath = `rfc2217://127.0.0.1:${address.port}`;

    let output = "";
    port.subscribe((bytes) => {
      output = (output + Buffer.from(bytes).toString("latin1")).slice(-65536);
    });
    async function waitFor(re: RegExp) {
      const deadline = Date.now() + 15000;
      while (!re.test(output) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.match(output, re);
    }
    const heartbeat = /BOARDYARD-IDLE [^\n]+\n/;
    async function checkHeartbeat() {
      await waitFor(heartbeat);
      const parsed = parseIdleHeartbeat(output.match(heartbeat)?.[0] ?? "");
      assert.equal(parsed?.chip, chip);
      assert.equal(parsed.mac, mac);
    }
    await checkHeartbeat();
    const run = async (target: string, ...args: string[]) =>
      (
        await promisify(execFile)("esptool", ["--port", `${target}?timeout=30`, "--baud", "921600", ...args], {
          timeout: 600000,
          env: { ...process.env, ESPTOOL_CFGFILE: join(dir, "esptool.cfg") },
        })
      ).stdout;
    await writeFile(join(dir, "esptool.cfg"), "[esptool]\ntimeout = 60\nmem_end_rom_timeout = 2\n");
    const tool = (...args: string[]) => run(path, ...args);
    const id = await run(agentPath, "chip-id");
    const identity = parseChipInfo(id);
    assert.equal(identity.chip, chip);
    assert.equal(identity.mac, mac);

    // Prove the later heartbeat comes from the image written through RFC2217.
    await tool("erase-flash");
    output = "";
    port.setLines({ dtr: false, rts: true });
    port.setLines({ dtr: false, rts: false });
    await waitFor(/invalid header|no bootable|invalid magic|flash read err/i);
    assert.doesNotMatch(output, heartbeat);

    await run(agentPath, "write-flash", "0", image);
    output = "";
    await checkHeartbeat();
    const read = async (offset: string, size: string) => {
      const path = join(dir, "read.bin");
      await tool("read-flash", offset, size, path);
      return readFile(path);
    };
    assert.deepEqual(await read("0x8000", "4096"), firmware.subarray(0x8000, 0x9000));
    // The NVS partition sits between the partition table and the factory app.
    const marker = join(dir, "marker.bin");
    await writeFile(marker, Buffer.alloc(4096, 0xa5));
    // Leave the app stopped until readback: idle firmware initializes NVS at boot.
    await tool("--after", "no-reset", "write-flash", "0x9000", marker);
    await tool("--after", "no-reset", "erase-region", "0x9000", "0x6000");
    const region = await read("0x8000", "0x9000");
    assert.deepEqual(region.subarray(0, 4096), firmware.subarray(0x8000, 0x9000));
    assert.deepEqual(region.subarray(4096, 0x7000), Buffer.alloc(0x6000, 0xff));
    assert.deepEqual(region.subarray(0x8000), firmware.subarray(0x10000, 0x11000));

    // Server-side flash (plan U13): esptool through the loopback, then a reset on the open port, so the capture
    // holds the ROM's first line and the heartbeat of the image just written.
    const cfgFile = process.env.ESPTOOL_CFGFILE;
    t.after(() => {
      if (cfgFile === undefined) delete process.env.ESPTOOL_CFGFILE;
      else process.env.ESPTOOL_CFGFILE = cfgFile;
    });
    // The server's esptool inherits the environment, so it uses the simulator's timeouts too.
    process.env.ESPTOOL_CFGFILE = join(dir, "esptool.cfg");
    const form = new FormData();
    form.append("image", new Blob([firmware]), basename(image));
    form.append("offset", "0x0");
    form.append("capture", "20");
    form.append("format", "raw");
    const flashed = await fetch(`${server.url}/api/v1/leases/${lease.lease.id}/flash`, { method: "POST", body: form });
    const flashBody = await flashed.text();
    assert.equal(flashed.status, 200, flashBody);
    const result = FlashResultSchema.parse(JSON.parse(flashBody));
    const log = result.capture?.log;
    assert.ok(log?.format === "raw");
    const captured = Buffer.from(log.data, "base64").toString("latin1");
    assert.match(captured, /rst:0x/);
    assert.match(captured, heartbeat);

    const released = await fetch(`${server.url}/api/v1/leases/${lease.lease.id}`, { method: "DELETE" });
    assert.equal(released.status, 200);
    await server.engine.settled();
    assert.equal(await server.sims.driverPort(boardId), undefined);
    // The agent wrote flash through the tunnel: cleanup ran a full erase-flash, the idle firmware and its heartbeat
    // (plan U15), and the board is back in the pool.
    const cleaned = BoardDetailSchema.parse(await (await fetch(`${server.url}/api/v1/boards/${boardId}`)).json());
    assert.equal(cleaned.status, "free", JSON.stringify(cleaned.unavailableReason));
    assert.equal(cleaned.health.odometer.cleanups, 1);
    assert.equal(cleaned.health.lastSelfTest?.flash, "ok");

    // The agent's way (plan U18): `by exec` leases the board, opens its local tunnel, runs esptool against
    // $BY_PORT, and releases the lease.
    const exec = await promisify(execFile)(
      process.execPath,
      [
        "packages/cli/src/main.ts",
        "exec",
        "--server",
        server.url,
        "--family",
        "sim",
        "--chip",
        chip,
        "--",
        "esptool",
        "--port",
        "$BY_PORT?timeout=30",
        "chip-id",
      ],
      { timeout: 600000, env: { ...process.env, ESPTOOL_CFGFILE: join(dir, "esptool.cfg") } },
    );
    assert.equal(parseChipInfo(exec.stdout).mac, mac);
    assert.match(exec.stderr, /Released lease /);
  });
}
