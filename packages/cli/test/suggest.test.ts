import { expect, it } from "vitest";
import { COMMANDS } from "../src/main.ts";
import { closest } from "../src/suggest.ts";

const names = COMMANDS.map((command) => command.name);

it("finds the command a typo was meant to be", () => {
  // A missing, an extra, a wrong and two swapped characters, and another case.
  expect(closest("flsh", names)).toEqual(["flash"]);
  expect(closest("resett", names)).toEqual(["reset"]);
  expect(closest("rum", names)).toEqual(["run"]);
  expect(closest("reste", names)).toEqual(["reset"]);
  expect(closest("realese", names)).toEqual(["release"]);
  // A swap of two characters with an extra one between them.
  expect(closest("aqxcuire", names)).toEqual(["acquire"]);
  expect(closest("Flash", names)).toEqual(["flash"]);
});

it("names every command that is equally close", () => {
  expect(closest("logn", names)).toEqual(["log", "login"]);
});

it("suggests nothing for another word", () => {
  for (const text of ["frobnicate", "x", "", "list", "status", "detach", "a".repeat(100_000)]) {
    expect(closest(text, names), text.slice(0, 20)).toEqual([]);
  }
});
