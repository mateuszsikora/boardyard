import { describe, expect, it } from "vitest";
import { formatElapsed, releasedNote } from "../src/lease.ts";

describe("the last note of by run and by exec", () => {
  it("names the lease, the board, the time held and the outcome", () => {
    expect(releasedNote("l-1", "c6-a1b2c3", 62_000, "3 of 3 rounds completed")).toBe(
      "Released lease l-1 (c6-a1b2c3) after 1m2s; 3 of 3 rounds completed.",
    );
  });

  it("gives the time held in seconds, minutes and hours", () => {
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(14_400)).toBe("14s");
    expect(formatElapsed(134_400)).toBe("2m14s");
    expect(formatElapsed(3_723_000)).toBe("1h2m3s");
  });
});
