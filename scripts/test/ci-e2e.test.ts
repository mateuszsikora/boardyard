import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO } from "./helpers.ts";

const SUFFIX = ".test.ts";

test("every file of test/e2e runs in exactly one job of ci.yml for each of the four chips", () => {
  const workflow = readFileSync(join(REPO, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(workflow, /^ {8}chip: \[esp32, esp32s3, esp32c3, esp32c6\]$/m);
  const list = workflow.match(/^ {8}tests:\n((?: {10}- .+\n)+)/m)?.[1];
  assert.ok(list, "ci.yml has no `tests` list in the matrix of sim-e2e");
  const split = list
    .trim()
    .split("\n")
    .flatMap((line) => line.trim().replace(/^- /, "").split(" "));
  // The parity test needs no simulator: the checks job runs it.
  assert.match(workflow, /run: node --test test\/e2e\/parity\.test\.ts$/m);
  const files = readdirSync(join(REPO, "test", "e2e"))
    .filter((name) => name.endsWith(SUFFIX))
    .map((name) => name.slice(0, -SUFFIX.length));
  assert.deepEqual([...split, "parity"].sort(), files.sort());
});
