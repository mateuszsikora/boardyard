// A plain pySerial client that opens `$BY_PORT` with its default settings, which asserts DTR and RTS, neither
// resets the board nor puts it into download mode (plan U19, KTD9).

import assert from "node:assert/strict";
import { test } from "node:test";
import { LogReadSchema } from "../../packages/shared/src/index.ts";
import { chipsUnderTest, HEARTBEAT, leasedId, ROM_BANNER, startFarm, uptimes } from "./setup.ts";

// Opens the port as a monitor script would, reads for 8 s, then reads the lease's session log while the lease is
// still held with the agent token, and prints both as one JSON object.
const CLIENT = `
import base64, json, os, sys, time, urllib.request
import serial
port = serial.serial_for_url(sys.argv[1], timeout=0.5)
lines = (port.dtr, port.rts)
data = b""
deadline = time.time() + 8
while time.time() < deadline:
    data += port.read(4096)
port.close()
url = "%s/api/v1/leases/%s/log?format=lines" % (os.environ["BOARDYARD_SERVER"], os.environ["BY_LEASE"])
# The script inherits the token \`by\` ran with, as an agent's own scripts would.
token = os.environ["BOARDYARD_TOKEN"]
log = json.load(urllib.request.urlopen(urllib.request.Request(url, headers={"Authorization": "Bearer " + token})))
json.dump({"lines": lines, "data": base64.b64encode(data).decode(), "log": log}, sys.stdout)
`;

for (const chip of chipsUnderTest()) {
  test(`${chip}: pySerial opening $BY_PORT with default settings neither resets the board nor enters download mode`, async (t) => {
    const farm = await startFarm(t, chip);
    const exec = await farm.by(["exec", "--family", "sim", "--chip", chip, "--", "python3", "-c", CLIENT, "$BY_PORT"]);
    assert.equal(exec.code, 0, `${exec.stdout}\n${exec.stderr}`);
    leasedId(exec.stderr, farm.boardId, chip);
    const result = JSON.parse(exec.stdout) as { lines: [boolean, boolean]; data: string; log: unknown };
    // pySerial asserts both lines on open, which a DevKit's auto-reset circuit turns into no change of EN or IO0.
    assert.deepEqual(result.lines, [true, true]);

    const data = Buffer.from(result.data, "base64").toString("latin1");
    // Only whole lines: the last read can end inside a heartbeat, cutting `uptime=12` to `uptime=1`.
    const seen = uptimes(data.slice(0, data.lastIndexOf("\n") + 1));
    assert.ok(seen.length >= 4, `too few heartbeats in:\n${data}`);
    for (let i = 1; i < seen.length; i++) assert.ok((seen[i] ?? 0) > (seen[i - 1] ?? 0), `uptime fell: ${seen}`);
    assert.doesNotMatch(data, ROM_BANNER);
    assert.doesNotMatch(data, /waiting for download/i);

    // The board had been running since the lease started, and nothing reset it after its first boot.
    const log = LogReadSchema.parse(result.log);
    assert.ok(log.format === "lines");
    const markers = log.entries.flatMap((entry) => (entry.kind === "marker" ? [entry.marker] : []));
    assert.ok(!markers.includes("reset"), JSON.stringify(log.entries.filter((entry) => entry.kind === "marker")));
    const board = log.entries.flatMap((entry) => (entry.kind === "line" && entry.dir === "rx" ? [entry.text] : []));
    const first = board.findIndex((line) => HEARTBEAT.test(line));
    assert.ok(first >= 0, board.join("\n"));
    // No ROM banner after the app started: the board did not boot again.
    assert.ok(!board.slice(first).some((line) => ROM_BANNER.test(line)), board.join("\n"));
    const logged = uptimes(board.join("\n"));
    for (let i = 1; i < logged.length; i++)
      assert.ok((logged[i] ?? 0) > (logged[i - 1] ?? 0), `uptime fell: ${logged}`);
  });
}
