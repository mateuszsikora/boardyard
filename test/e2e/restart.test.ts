// A server restart during `by attach` (plan U19, AE4, U10): the lease survives, `by attach` keeps the local
// connection open and reconnects the tunnel, and the board's output reaches the client again.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { LeaseSchema } from "../../packages/shared/src/index.ts";
import { chipsUnderTest, eventually, startFarm, uptimes } from "./setup.ts";

// A pySerial client of the local port that prints everything the board sends until it is killed.
const READER = `
import sys, serial
port = serial.serial_for_url(sys.argv[1], baudrate=115200, timeout=0.5)
while True:
    data = port.read(4096)
    if data:
        sys.stdout.write(data.decode("latin1"))
        sys.stdout.flush()
`;

for (const chip of chipsUnderTest()) {
  test(`${chip}: restarting the server during by attach keeps the lease and resumes the data`, async (t) => {
    const farm = await startFarm(t, chip);
    const acquire = await farm.by(["acquire", "--family", "sim", "--chip", chip, "--idle-timeout", "10m", "--json"]);
    assert.equal(acquire.code, 0, acquire.stderr);
    const lease = LeaseSchema.parse(JSON.parse(acquire.stdout));

    const attach = farm.spawnBy(["attach", lease.id, "--json"]);
    const line = await attach.waitFor("stdout", /^\{.*\}$/m);
    const { url, leaseId, boardId } = JSON.parse(line[0]) as { url: string; leaseId: string; boardId: string };
    assert.match(url, /^rfc2217:\/\/localhost:\d+$/);
    assert.equal(leaseId, lease.id);
    assert.equal(boardId, farm.boardId);

    const reader = spawn("python3", ["-c", READER, url], { stdio: ["ignore", "pipe", "pipe"] });
    t.after(() => reader.kill("SIGKILL"));
    let received = "";
    let errors = "";
    reader.stdout.on("data", (bytes: Buffer) => {
      received += bytes.toString("latin1");
    });
    reader.stderr.on("data", (bytes: Buffer) => {
      errors += bytes.toString("utf8");
    });
    const failure = (what: string) => () =>
      `${what}; reader:\n${received.slice(-2000)}\n${errors}\nby attach:\n${attach.stderr}`;
    // Let the first boot run 15 s, so its uptime tells it from the boot after the restart: the new simulator starts
    // with the new server, and `by attach` reconnects after up to 0.25 + 1 + 2 + 5 s, so the first heartbeat it
    // passes on has an uptime of about 8 s at most, plus the time the restart itself takes.
    await eventually(
      () => (Math.max(...uptimes(received)) >= 15 ? true : undefined),
      60_000,
      failure("no heartbeat with uptime 15 or more"),
    );
    const before = Math.max(...uptimes(received));

    await farm.restart();
    await attach.waitFor("stderr", new RegExp(`The tunnel to ${farm.boardId} closed \\(`));
    await attach.waitFor("stderr", new RegExp(`The tunnel to ${farm.boardId} is open again`), 120_000);
    // The restarted simulator boots from its initial image: the data resumes with a heartbeat of the new boot.
    const resumed = received.length;
    const first = await eventually(
      () => uptimes(received.slice(resumed))[0],
      60_000,
      failure(`no heartbeat after byte ${resumed}`),
    );
    assert.ok(first < before, `uptime ${first} after the restart, ${before} before it`);
    assert.equal(reader.exitCode, null, errors);

    const after = await farm.lease(lease.id);
    assert.equal(after.ended, null);
    assert.equal(after.state, "active");
    const markers = (await farm.log(lease.id)).flatMap((entry) => (entry.kind === "marker" ? [entry.marker] : []));
    assert.ok(markers.includes("restart"), markers.join(", "));

    const release = await farm.by(["release", lease.id]);
    assert.equal(release.code, 0, release.stderr);
    const ended = await attach.exited;
    assert.equal(ended.code, 5, ended.stderr);
    assert.match(ended.stderr, new RegExp(`Lease ${lease.id} has ended\\. \\(released\\)`));
  });
}
