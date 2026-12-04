// The M3 success scenario against a simulated board (plan U33, Success Criteria): an agent that uses only `by mcp`,
// started as a child process and driven with the MCP SDK's client over stdio, lists the boards, acquires one,
// flashes it with a capture, waits for the firmware's heartbeat with read_serial, resets it and reads on from the
// returned cursor, runs esptool chip-id through open_tunnel's URL, and releases the lease.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { connectStdioAgent } from "../../packages/cli/test/mcp/stdio-agent.ts";
import { parseChipInfo } from "../../packages/server/src/drivers/esp/esptool.ts";
import { BoardListSchema, FlashResultSchema, LeaseSchema, ResetResultSchema } from "../../packages/shared/src/index.ts";
import { chipsUnderTest, idleImage, startFarm } from "./setup.ts";

/** The heartbeat of the idle firmware, as read_serial's untilPattern (docs/idle-heartbeat-v1.md). */
const HEARTBEAT_PATTERN = "BOARDYARD-IDLE v1 ";

function esptool(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile("esptool", args, { timeout: 10 * 60_000 }, (error, stdout, stderr) => {
      done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr });
    });
  });
}

for (const chip of chipsUnderTest()) {
  test(`${chip}: an agent completes the M3 scenario through by mcp alone`, async (t) => {
    const farm = await startFarm(t, chip);
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const agent = await connectStdioAgent({
      command: process.execPath,
      args: [resolve("packages/cli/src/main.ts"), "mcp"],
      env: { ...env, BOARDYARD_SERVER: farm.url(), BOARDYARD_TOKEN: farm.token, HOME: farm.dir },
    });
    t.after(() => agent.close());

    const boards = BoardListSchema.parse(await agent.call("list_boards"));
    assert.ok(boards.boards.some((board) => board.id === farm.boardId));

    const acquired = await agent.call("acquire", { selector: { family: "sim", chip }, idleTimeout: 1800 });
    const lease = LeaseSchema.parse(acquired.lease);
    assert.equal(lease.items[0]?.board.id, farm.boardId);

    const flash = FlashResultSchema.parse(
      await agent.call("flash", { leaseId: lease.id, image: resolve(idleImage(chip)), capture: 5 }),
    );
    assert.equal(flash.verified, true);
    assert.deepEqual(
      flash.written.map((region) => region.offset),
      [0],
    );

    const booted = await agent.call("read_serial", {
      leaseId: lease.id,
      since: flash.logCursor,
      untilPattern: HEARTBEAT_PATTERN,
      timeout: 60,
    });
    assert.equal(booted.matched, true, JSON.stringify(booted));

    const reset = ResetResultSchema.parse(await agent.call("reset", { leaseId: lease.id }));
    const after = await agent.call("read_serial", {
      leaseId: lease.id,
      since: reset.logCursor,
      untilPattern: `${HEARTBEAT_PATTERN}.*chip=${chip}`,
      timeout: 60,
    });
    assert.equal(after.matched, true, JSON.stringify(after));

    const tunnel = (await agent.call("open_tunnel", { leaseId: lease.id })) as { url: string };
    assert.match(tunnel.url, /^rfc2217:\/\/localhost:\d+$/);
    // pyserial's RFC2217 client waits 3 s for each answer by default; a busy CI host needs longer.
    const chipId = await esptool(["--port", `${tunnel.url}?timeout=30`, "chip-id"]);
    assert.equal(chipId.code, 0, `${chipId.stdout}\n${chipId.stderr}\nby mcp stderr:\n${agent.stderr()}`);
    const identity = parseChipInfo(chipId.stdout);
    assert.equal(identity.chip, chip);
    assert.equal(identity.mac, farm.mac);
    const closed = (await agent.call("close_tunnel", { leaseId: lease.id })) as { closed: unknown[] };
    assert.equal(closed.closed.length, 1);

    const released = LeaseSchema.parse(await agent.call("release", { leaseId: lease.id }));
    assert.equal(released.ended?.reason, "released");
    const error = await agent.fail("get_lease", { leaseId: lease.id });
    assert.equal(error.code, "lease_ended");
    assert.equal(error.reason, "released");
  });
}
