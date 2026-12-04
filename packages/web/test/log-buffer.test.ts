import { describe, expect, it } from "vitest";
import { applySgr, color256, LogBuffer } from "../src/lib/log-buffer.ts";

const AT = "2026-12-03T10:00:00.000Z";
const LATER = "2026-12-03T10:00:01.000Z";

function texts(buffer: LogBuffer): string[] {
  buffer.flush();
  return buffer.lines.map((line) => line.text);
}

describe("LogBuffer", () => {
  it("cuts lines at \\n and \\r\\n, keeps empty lines, and stamps a line with the time of its first byte", () => {
    const buffer = new LogBuffer();
    buffer.push(AT, "first\r");
    buffer.push(LATER, "\nsecond\n\nthird");
    expect(texts(buffer)).toEqual(["first", "second", "", "third"]);
    expect(buffer.lines.map((line) => line.at)).toEqual([AT, LATER, LATER, LATER]);
  });

  it("lets text after a lone \\r replace the line, with the time of the new text", () => {
    const buffer = new LogBuffer();
    buffer.push(AT, "Writing 10 %\r");
    buffer.push(LATER, "\u001b[KWriting 100 %\r\n");
    expect(texts(buffer)).toEqual(["Writing 100 %"]);
    expect(buffer.lines[0]?.at).toBe(LATER);
  });

  it("reads an escape sequence cut by the end of a frame, and drops escapes that are not colours", () => {
    const buffer = new LogBuffer();
    buffer.push(AT, "\u001b[1;3");
    buffer.push(AT, "1mred\u001b[0m \u001b]0;title\u0007plain\u001b[2J\n");
    expect(texts(buffer)).toEqual(["red plain"]);
    expect(buffer.lines[0]?.spans).toEqual([
      { text: "red", style: { bold: true, fg: "#cd3131" } },
      { text: " plain", style: null },
    ]);
  });

  it("drops control characters and cuts a line without an ending at its maximum length", () => {
    const buffer = new LogBuffer({ maxLineLength: 4 });
    buffer.push(AT, "ab\u0000c\u0008defgh\tij\n");
    expect(texts(buffer)).toEqual(["abcd", "efgh", "\tij"]);
  });

  it("keeps the newest lines and never reuses an ID", () => {
    const buffer = new LogBuffer({ maxLines: 2 });
    buffer.push(AT, "1\n2\n3\n");
    expect(texts(buffer)).toEqual(["2", "3"]);
    expect(buffer.lastId).toBe(3);
    buffer.clear();
    buffer.push(AT, "4\n");
    // `lines` changes with the announcement only, so a view never sees it change under its hands.
    expect(buffer.lines.map((line) => line.id)).toEqual([2, 3]);
    buffer.flush();
    expect(buffer.lines.map((line) => line.id)).toEqual([4]);
  });
});

describe("SGR", () => {
  it("sets and resets attributes and the 8, 16, 256 and 24-bit colours", () => {
    expect(applySgr({}, "0;32")).toEqual({ fg: "#0dbc79" });
    expect(applySgr({ fg: "#0dbc79", bold: true }, "22;39")).toEqual({});
    expect(applySgr({}, "93;104")).toEqual({ fg: "#f5f543", bg: "#3b8eea" });
    expect(applySgr({}, "38;5;208")).toEqual({ fg: color256(208) });
    expect(applySgr({}, "48;2;1;2;3")).toEqual({ bg: "rgb(1, 2, 3)" });
    expect(applySgr({ italic: true }, "")).toEqual({});
    expect(color256(16)).toBe("rgb(0, 0, 0)");
    expect(color256(231)).toBe("rgb(255, 255, 255)");
    expect(color256(255)).toBe("rgb(238, 238, 238)");
  });
});
