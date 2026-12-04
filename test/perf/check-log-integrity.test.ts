// Tests of the counter log check of the seven-board recording test (test/perf/check-log-integrity.ts).
// Run with `node --test test/perf/*.test.ts`; no server and no board needed.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CounterChecker, checkCounterBytes, counterCheck, counterLine } from "./check-log-integrity.ts";

const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => counterLine(from + i)).join("");
const bytes = (text: string) => Buffer.from(text, "latin1");

describe("counter lines", () => {
  it("match the firmware's format and check", () => {
    // (1 * 2654435761) mod 2^32 and (4000000000 * 2654435761) mod 2^32, worked out with BigInt.
    assert.equal(counterLine(1), "CNT 0000000001 9e3779b1\n");
    assert.equal(
      counterCheck(4_000_000_000),
      ((4_000_000_000n * 2654435761n) % 2n ** 32n).toString(16).padStart(8, "0"),
    );
    assert.equal(counterLine(0).length, 24);
  });
});

describe("checkCounterBytes", () => {
  it("accepts a continuous stream after boot noise and a partial last line", () => {
    const report = checkCounterBytes(
      bytes(`ets Jun  8 2016\r\nBOARDYARD-COUNTER v1\n\xff\x00garb\n${lines(0, 1000)}CNT 00000`),
    );
    assert.equal(report.ok, true);
    assert.equal(report.lines, 1000);
    assert.equal(report.firstSeq, 0);
    assert.equal(report.lastSeq, 999);
    assert.equal(report.skippedBytes, "ets Jun  8 2016\r\nBOARDYARD-COUNTER v1\n\xff\x00garb\n".length);
    assert.equal(report.trailingBytes, 9);
  });

  it("starts from the first valid line even when it is not seq 0", () => {
    const report = checkCounterBytes(bytes(`${lines(500, 600)}`));
    assert.equal(report.ok, true);
    assert.equal(report.firstSeq, 500);
  });

  it("reports a gap with the missing count", () => {
    const report = checkCounterBytes(bytes(lines(0, 10) + lines(15, 20)));
    assert.equal(report.ok, false);
    assert.equal(report.missingLines, 5);
    assert.deepEqual(report.gaps, [{ offset: 240, after: 9, next: 15, missing: 5 }]);
  });

  it("reports a line with a wrong check or a cut as corrupt", () => {
    const flipped = counterLine(5).replace("0000000005", "0000000006");
    const cut = "CNT 00000000\n";
    const report = checkCounterBytes(bytes(lines(0, 5) + flipped + cut + lines(6, 10)));
    assert.equal(report.ok, false);
    assert.equal(report.corrupt.length, 2);
    assert.equal(report.corrupt[0]?.offset, 120);
    // The corrupt line replaced seq 5, so 6 follows 4: a gap of one line as well.
    assert.equal(report.missingLines, 1);
  });

  it("reports a counter that starts again as a restart", () => {
    const report = checkCounterBytes(bytes(lines(0, 100) + lines(0, 10)));
    assert.equal(report.ok, false);
    assert.equal(report.restarts.length, 1);
    assert.equal(report.restarts[0]?.after, 99);
  });

  it("fails a log with no counter line at all", () => {
    assert.equal(checkCounterBytes(bytes("rst:0x1 (POWERON_RESET)\nwaiting for download\n")).ok, false);
  });
});

describe("CounterChecker", () => {
  it("gives the same report for a stream split anywhere", () => {
    const text = bytes(`boot\n${lines(0, 300)}${lines(305, 400)}`);
    const whole = checkCounterBytes(text);
    for (const size of [1, 7, 24, 25, 1000]) {
      const checker = new CounterChecker();
      for (let at = 0; at < text.length; at += size) checker.push(text.subarray(at, at + size));
      assert.deepEqual(checker.finish(), whole, `chunks of ${size}`);
    }
  });
});
