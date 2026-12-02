// `by run` against a simulated board (plan U19): lease, server-side flash, capture, release, and the cleanup that
// follows a server-side flash only, which erases the flash in use instead of running `erase-flash`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { RunResultSchema } from "../../packages/cli/src/commands/run.ts";
import { chipsUnderTest, HEARTBEAT, idleImage, ROM_BANNER, startFarm, uptimes } from "./setup.ts";

for (const chip of chipsUnderTest()) {
  test(`${chip}: by run flashes, captures the boot and releases; cleanup erases only what is in use`, async (t) => {
    const farm = await startFarm(t, chip);
    const run = await farm.by(["run", "--family", "sim", "--chip", chip, idleImage(chip), "--capture", "5s", "--json"]);
    assert.equal(run.code, 0, run.stderr);
    const result = RunResultSchema.parse(JSON.parse(run.stdout));
    assert.equal(result.boardId, farm.boardId);
    assert.equal(result.released, true);
    assert.equal(result.error, null);
    assert.equal(result.flash.verified, true);
    assert.deepEqual(
      result.flash.written.map((region) => region.offset),
      [0],
    );
    assert.equal(result.rounds.length, 1);
    const log = result.rounds[0]?.capture?.log;
    assert.ok(log?.format === "lines", JSON.stringify(result.rounds));
    const text = log.entries
      .flatMap((entry) => (entry.kind === "line" && entry.dir === "rx" ? [entry.text] : []))
      .join("\n");
    // The capture starts before the reset after the flash: the ROM's banner, then the app's first heartbeats.
    assert.match(text, ROM_BANNER);
    assert.match(text, HEARTBEAT);
    assert.ok(text.search(ROM_BANNER) < text.search(HEARTBEAT), text);
    assert.ok(Math.min(...uptimes(text)) <= 1, text);
    assert.match(text, new RegExp(`chip=${chip} mac=${farm.mac}`));
    assert.match(run.stderr, new RegExp(`Leased ${farm.boardId} \\(${chip}\\) as `));

    const board = await farm.waitForBoard("free");
    assert.equal(board.health.odometer.cleanups, 1);
    assert.equal(board.health.lastSelfTest?.flash, "ok");
    const cleanup = farm.logs.filter((line) => line.includes(`cleanup of ${farm.boardId}`));
    assert.ok(
      cleanup.some((line) => /erasing \d+ ranges, \d+ bytes in use/.test(line)),
      cleanup.join("\n"),
    );
    assert.ok(!cleanup.some((line) => line.includes("erase-flash")), cleanup.join("\n"));
  });
}
