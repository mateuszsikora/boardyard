// The errors `request` builds itself (src/api/client.ts): one full stop at the end, whatever the answer ends with.

import { BoardListSchema } from "@boardyard/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "../src/api/client.ts";

afterEach(() => vi.unstubAllGlobals());

const messageOf = async (status: number, body: string) => {
  vi.stubGlobal("fetch", async () => new Response(body, { status }));
  return request("GET", "/api/v1/boards", BoardListSchema).then(
    () => "no error",
    (error: Error) => error.message,
  );
};

describe("request", () => {
  it.each([
    ["no full stop", "Bad gateway", ": Bad gateway."],
    ["a full stop", "Bad gateway.", ": Bad gateway."],
    ["a full stop and a line feed", "Bad gateway.\n", ": Bad gateway."],
    ["an empty body", "", "."],
    ["only a line feed", "\n", "."],
    ["only a full stop", ".", "."],
    ["a full stop as the 200th character", `${"a".repeat(199)}.${"b".repeat(50)}`, `: ${"a".repeat(199)}.`],
    ["a full stop and a line feed at the cut", `${"a".repeat(198)}.\n${"b".repeat(50)}`, `: ${"a".repeat(198)}.`],
  ])("ends the message of a 502 with one full stop: %s", async (_case, body, end) => {
    expect(await messageOf(502, body)).toBe(`The server answered 502 without an error description${end}`);
  });

  it("ends the message of an answer the schema rejects with one full stop", async () => {
    expect(await messageOf(200, JSON.stringify({ boards: [{ id: "C6-A1B2C3" }] }))).toBe(
      "The answer to GET /api/v1/boards does not have the expected form: Not a board ID: expected <short chip>-<6 lowercase hex digits>, e.g. c6-a1b2c3.",
    );
  });
});
