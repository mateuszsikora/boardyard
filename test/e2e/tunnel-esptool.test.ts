// `by exec` with esptool through the CLI's local RFC2217 port and the lease tunnel (plan U19, U18).

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseChipInfo } from "../../packages/server/src/drivers/esp/esptool.ts";
import { chipsUnderTest, leasedId, startFarm } from "./setup.ts";

for (const chip of chipsUnderTest()) {
  test(`${chip}: by exec runs esptool chip-id against $BY_PORT`, async (t) => {
    const farm = await startFarm(t, chip);
    const exec = await farm.by([
      "exec",
      "--family",
      "sim",
      "--chip",
      chip,
      "--",
      "esptool",
      "--port",
      // pyserial's RFC2217 client waits 3 s for each answer by default; a busy CI host needs longer.
      "$BY_PORT?timeout=30",
      "chip-id",
    ]);
    assert.equal(exec.code, 0, `${exec.stdout}\n${exec.stderr}`);
    const identity = parseChipInfo(exec.stdout);
    assert.equal(identity.chip, chip);
    assert.equal(identity.mac, farm.mac);
    assert.match(exec.stdout, /Connected to ESP32/);
    const leaseId = leasedId(exec.stderr, farm.boardId, chip);
    assert.match(
      exec.stderr,
      new RegExp(`Released lease ${leaseId} \\(${farm.boardId}\\) after [\\dhms]+; esptool exited 0\\.`),
    );
    const lease = await farm.lease(leaseId);
    assert.equal(lease.state, "ended");
    assert.equal(lease.ended?.reason, "released");
  });
}
