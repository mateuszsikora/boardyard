import { afterEach, describe, expect, it, vi } from "vitest";
import { formatLogEntry, LOG_CUT_LINE, MAX_LOG_PAGES, readWholeLog } from "../src/lib/log-download.ts";

const AT = "2026-12-03T10:00:00.000Z";

/** A fetch that answers every log page with one line, `truncated` until page `pages`. */
function logServer(pages: number) {
  let served = 0;
  return vi.fn(async () => {
    served += 1;
    const body = {
      format: "lines",
      boardId: "c6-a1b2c3",
      entries: [{ kind: "line", us: served, at: AT, dir: "rx", text: `page ${served}` }],
      cursor: `c_${served}`,
      truncated: served < pages,
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("readWholeLog", () => {
  it("follows the cursor until the log is complete", async () => {
    const fetch = logServer(3);
    vi.stubGlobal("fetch", fetch);
    const { parts, cut } = await readWholeLog("lease_1", "c6-a1b2c3");
    expect(cut).toBe(false);
    expect(parts.join("")).toBe(`${AT}\trx\tpage 1\n${AT}\trx\tpage 2\n${AT}\trx\tpage 3\n`);
    expect(String(fetch.mock.calls[1]?.[0 as never])).toContain("since=c_1");
  });

  it("stops after MAX_LOG_PAGES pages and says where in the file", async () => {
    vi.stubGlobal("fetch", logServer(MAX_LOG_PAGES + 10));
    const { parts, cut } = await readWholeLog("lease_1", "c6-a1b2c3");
    expect(cut).toBe(true);
    expect(parts).toHaveLength(MAX_LOG_PAGES + 1);
    expect(parts.at(-1)).toBe(`${LOG_CUT_LINE}\n`);
  });

  it("writes markers with -- and their detail in brackets", () => {
    expect(formatLogEntry({ kind: "marker", us: 1, at: AT, marker: "baud", detail: "460800" })).toBe(
      `${AT}\t--\t[baud 460800]`,
    );
  });
});
