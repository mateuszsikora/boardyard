// The simulator transport and the RFC2217 loopback (plan U36): esptool through the agent tunnel and through the
// private driver port, chip identification, flashing, erasing and readback against one simulated board. Unlike the
// rest of the suite, it reaches into the server (the lease recording's port, the driver port) and bridges the
// tunnel itself instead of running `by`.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { parseIdleHeartbeat } from "../../packages/server/src/cleanup/idle-heartbeat.ts";
import { parseChipInfo } from "../../packages/server/src/drivers/esp/esptool.ts";
import { LeaseRequestResultSchema } from "../../packages/shared/src/index.ts";
import { chipsUnderTest, idleImage, startFarm } from "./setup.ts";

for (const chip of chipsUnderTest()) {
  test(chip, async (t) => {
    const farm = await startFarm(t, chip);
    const { server, boardId, mac, dir, token } = farm;
    const image = idleImage(chip);
    const firmware = await readFile(image);
    assert.equal(await server.sims.driverPort(boardId), undefined);
    const acquired = await farm.api("/leases", {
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
      // Node's WebSocket takes headers as a non-standard option, which the token needs.
      const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/api/v1/leases/${lease.lease.id}/tunnel`, {
        headers: { authorization: `Bearer ${token}` },
      } as unknown as string[]);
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
      // esptool reads its timeouts from ESPTOOL_CFGFILE, which startFarm sets for the whole test.
      (
        await promisify(execFile)("esptool", ["--port", `${target}?timeout=30`, "--baud", "921600", ...args], {
          timeout: 600000,
        })
      ).stdout;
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
  });
}
