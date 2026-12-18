// The cleanup after a lease on a simulated board (plan U19, U15): after an agent wrote to the flash through the
// tunnel, the whole flash is erased, the idle firmware flashed and its heartbeat read within 15 s; the board is then
// `free`, and it can be leased again.

import assert from "node:assert/strict";
import { test } from "node:test";
import { LeaseSchema } from "../../packages/shared/src/index.ts";
import { chipsUnderTest, leasedId, startFarm } from "./setup.ts";

for (const chip of chipsUnderTest()) {
  test(`${chip}: a board is leased, released, cleaned and leased again`, async (t) => {
    const farm = await startFarm(t, chip);
    const before = await farm.board();
    assert.equal(before.status, "free");
    assert.equal(before.health.odometer.cleanups, 0);

    // The agent erases the selftest partition through the tunnel: an esptool erase command the tunnel sees.
    const exec = await farm.by([
      "exec",
      "--family",
      "sim",
      "--chip",
      chip,
      "--",
      "esptool",
      "--port",
      "$BY_PORT?timeout=30",
      "erase-region",
      "0x90000",
      "0x1000",
    ]);
    assert.equal(exec.code, 0, `${exec.stdout}\n${exec.stderr}`);
    const first = leasedId(exec.stderr, farm.boardId, chip);
    assert.match(
      exec.stderr,
      new RegExp(`Released lease ${first} \\(${farm.boardId}\\) after [\\dhms]+; esptool exited 0\\.`),
    );
    const released = Date.now();

    const cleaned = await farm.waitForBoard("free");
    const cleanup = farm.logs.filter((line) => line.includes(`cleanup of ${farm.boardId}`));
    assert.ok(
      cleanup.includes(`cleanup of ${farm.boardId}: erase-flash, because the agent flashed through the tunnel`),
      cleanup.join("\n"),
    );
    assert.ok(cleanup.includes(`cleanup of ${farm.boardId} (full): done`), cleanup.join("\n"));
    assert.equal(cleaned.health.odometer.cleanups, 1);
    assert.equal(cleaned.health.odometer.leases, 1);
    // The idle firmware was flashed and verified, and its heartbeat came within the cleanup's 15 s: a board whose
    // heartbeat does not come is `error` with detail no_heartbeat, not free.
    assert.equal(cleaned.health.lastVerify?.ok, true);
    assert.equal(cleaned.health.lastSelfTest?.flash, "ok");
    assert.ok(Date.parse(cleaned.health.lastSelfTest?.at ?? "") >= released - 1000);
    assert.equal(cleaned.unavailableReason, null);
    // Not public, but the one place it shows: the cleanup released the simulator, so the next lease starts from the
    // owner's image.
    assert.equal(await farm.server.sims.driverPort(farm.boardId), undefined);

    // The same board again, by `by acquire` and `by release`.
    const acquire = await farm.by(["acquire", "--family", "sim", "--chip", chip, "--wait", "0", "--json"]);
    assert.equal(acquire.code, 0, acquire.stderr);
    const second = LeaseSchema.parse(JSON.parse(acquire.stdout));
    assert.notEqual(second.id, first);
    assert.deepEqual(
      second.items.map((item) => item.board.id),
      [farm.boardId],
    );
    assert.equal((await farm.board()).status, "leased");
    const release = await farm.by(["release", second.id]);
    assert.equal(release.code, 0, release.stderr);
    assert.match(release.stderr, new RegExp(`Released lease ${second.id}\\.`));
    assert.equal((await farm.lease(second.id)).ended?.reason, "released");
  });
}
