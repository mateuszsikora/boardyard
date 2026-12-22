import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BUMPS, filterSources, integrityChecks, isVersionBump, RULES } from "../check-docs.ts";
import { cleanEnv, makeRepo, REPO, type TempRepo } from "./helpers.ts";

const repos: TempRepo[] = [];
function repo(files: Record<string, string> = {}, opts: { branch?: string } = {}): TempRepo {
  const r = makeRepo(files, opts);
  repos.push(r);
  return r;
}
after(() => {
  for (const r of repos) r.cleanup();
});

const LEASE_SRC = "packages/server/src/leases/engine.ts";
// The user document of F2, which no other document links to, so a test can write it as it likes; the technical
// one exists and is linked by other documents, so overwriting it would break the link check.
const LEASE_DOC = "docs/features/leases-user.md";

function assertFails(result: { code: number; out: string }, id: string) {
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, new RegExp(`\\[${id}\\]`), result.out);
}

function assertPasses(result: { code: number; out: string }) {
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /each with the documentation it needs/);
}

describe("rules", () => {
  test("an owned path without its documentation fails, with it passes", () => {
    const r = repo();
    r.write(LEASE_SRC, "export const a = 1;\n");
    r.commit("code");
    const fail = r.check();
    assertFails(fail, "F2");
    assert.match(fail.out, /update docs\/features\/leases-technical\.md/);
    assert.match(fail.out, /AGENTS\.md/);
    r.write(LEASE_DOC, "# Leases\n");
    r.commit("docs");
    assertPasses(r.check());
  });

  test("a change to test files only passes", () => {
    const r = repo();
    r.write("packages/server/test/leases/engine.test.ts", "test\n");
    r.write("packages/cli/src/commands/run.spec.ts", "test\n");
    r.commit("tests");
    assertPasses(r.check());
  });

  test("an untracked document counts", () => {
    const r = repo();
    r.write(LEASE_SRC, "x\n");
    r.commit("code");
    r.write(LEASE_DOC, "# Leases\n");
    assertPasses(r.check());
  });

  test("unstaged source changes and staged documentation count", () => {
    const r = repo({ [LEASE_SRC]: "a\n", [LEASE_DOC]: "# Leases\n" });
    r.write(LEASE_SRC, "b\n");
    assertFails(r.check(), "F2");
    r.write(LEASE_DOC, "# Leases\n\nChanged.\n");
    r.git("add", LEASE_DOC);
    assertPasses(r.check());
  });

  test("a staged source change counts", () => {
    const r = repo({ [LEASE_SRC]: "a\n" });
    r.write(LEASE_SRC, "b\n");
    r.git("add", LEASE_SRC);
    assertFails(r.check(), "F2");
  });

  test("deleting an owned file needs its documentation", () => {
    const r = repo({ [LEASE_SRC]: "a\n" });
    r.git("rm", "-q", LEASE_SRC);
    r.commit("delete");
    assertFails(r.check(), "F2");
  });

  test("renaming an owned file needs its documentation", () => {
    const r = repo({ [LEASE_SRC]: "a\nb\nc\n" });
    r.git("mv", LEASE_SRC, "packages/server/src/leases/scheduler.ts");
    r.commit("rename");
    assertFails(r.check(), "F2");
  });

  test("moving a file out of an owned directory needs the old owner's documentation", () => {
    const r = repo({
      [LEASE_SRC]: "a\nb\nc\n",
      "packages/server/src/tunnel/rfc2217.ts": "x\n",
      "docs/features/tunnel-technical.md": "# Tunnel\n",
    });
    r.git("mv", LEASE_SRC, "packages/server/src/tunnel/engine.ts");
    r.write("docs/features/tunnel-technical.md", "# Tunnel\n\nMoved in.\n");
    r.commit("move");
    assertFails(r.check(), "F2");
  });
});

describe("version bumps", () => {
  const WORKFLOW = ".github/workflows/ci.yml";
  const workflow = (ref: string, run = "echo hi") =>
    `name: ci\non: pull_request\njobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/checkout@${ref}\n      - run: ${run}\n`;
  const manifest = (dep: string, node = ">=24") =>
    `{\n  "name": "x",\n  "version": "1.0.0",\n  "engines": {\n    "node": "${node}"\n  },\n  "dependencies": {\n    "hono": "${dep}"\n  }\n}\n`;

  test("a bump-only change passes", () => {
    const r = repo({ [WORKFLOW]: workflow("v4"), "package.json": manifest("^4.10.0") });
    r.write(WORKFLOW, workflow("v5"));
    r.write("package.json", manifest("^4.11.2").replace('"version": "1.0.0"', '"version": "1.1.0"'));
    r.commit("bump");
    assertPasses(r.check());
  });

  test("a bump together with another change fails", () => {
    const r = repo({ [WORKFLOW]: workflow("v4") });
    r.write(WORKFLOW, workflow("v5", "echo bye"));
    r.commit("bump and change");
    assertFails(r.check(), "C1");
  });

  test("a Node version change is not a bump", () => {
    const r = repo({ "package.json": manifest("^4.10.0") });
    r.write("package.json", manifest("^4.10.0", ">=26"));
    r.commit("node");
    assertFails(r.check(), "C3");
  });

  test("a SHA-pinned action with its version in a comment is a bump", () => {
    const spec = BUMPS[0];
    const diff =
      "@@ -7 +7 @@\n-      - uses: actions/checkout@08c6903cd8c0fde910a37f88322edcfb5dd907a8 # v5.0.0\n+      - uses: actions/checkout@93cb6efe18208431cddfb8368fd83d5badbf9bfd # v5.0.1\n";
    assert.equal(isVersionBump(diff, spec), true);
  });

  test("a dependency moved to another section is not a bump", () => {
    const spec = BUMPS[1];
    const diff = '@@ -8 +7,0 @@\n-    "hono": "^4.10.0",\n@@ -12,0 +12 @@\n+    "hono": "^4.11.0",\n';
    assert.equal(isVersionBump(diff, spec), false);
  });

  test("isVersionBump needs equal lines once versions are removed", () => {
    const spec = BUMPS[0];
    assert.equal(isVersionBump("@@ -1 +1 @@\n-      - uses: a/b@v1\n+      - uses: a/b@v2\n", spec), true);
    assert.equal(isVersionBump("@@ -1 +1 @@\n-      - uses: a/b@v1\n+      - uses: a/c@v2\n", spec), false);
    assert.equal(isVersionBump("@@ -0,0 +1 @@\n+      - uses: a/b@v2\n", spec), false);
    assert.equal(isVersionBump("", spec), false);
  });

  test("the compose image tag of a version pull request is a bump", () => {
    const compose = BUMPS.find((s) => s.file.test("docker-compose.yml"));
    assert.ok(compose);
    const image = (v: string) => `    image: \${BOARDYARD_IMAGE:-ghcr.io/mateuszsikora/boardyard:${v}}`;
    assert.equal(isVersionBump(`@@ -9 +9 @@\n-${image("0.1.0")}\n+${image("0.2.0")}\n`, compose), true);
    const renamed = image("0.2.0").replace("boardyard:", "farm:");
    assert.equal(isVersionBump(`@@ -9 +9 @@\n-${image("0.1.0")}\n+${renamed}\n`, compose), false);
    assert.equal(isVersionBump("@@ -12 +12 @@\n-    restart: always\n+    restart: unless-stopped\n", compose), false);
  });

  test("a filter that throws fails the check instead of passing the file", () => {
    const result = filterSources([".github/workflows/ci.yml"], () => {
      throw new Error("boom");
    });
    assert.deepEqual(result.sources, [".github/workflows/ci.yml"]);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0], /version-bump filter failed on \.github\/workflows\/ci\.yml: boom/);
  });
});

describe("base", () => {
  test("no base exits 2", () => {
    const r = repo({}, { branch: "trunk" });
    const result = r.check();
    assert.equal(result.code, 2, result.out);
    assert.match(result.out, /neither origin\/main nor main/);
  });

  test("an unknown --base exits 2", () => {
    const r = repo();
    const result = r.check(["--base", "nope"]);
    assert.equal(result.code, 2, result.out);
    assert.match(result.out, /base ref "nope" not found/);
  });

  test("--base compares against the given ref", () => {
    const r = repo();
    r.write(LEASE_SRC, "a\n");
    r.commit("code");
    r.git("branch", "later");
    assertFails(r.check(), "F2");
    assertPasses(r.check(["--base", "later"]));
  });

  test("origin/main is used before main", () => {
    const r = repo();
    const remote = mkdtempSync(join(tmpdir(), "docs-check-remote-"));
    try {
      execFileSync("git", ["init", "-q", "--bare", remote], { env: cleanEnv() });
      r.git("remote", "add", "origin", remote);
      r.git("push", "-q", "origin", "main");
      r.git("checkout", "-q", "main");
      r.write(LEASE_SRC, "a\n");
      r.commit("on local main only");
      r.git("checkout", "-q", "-b", "feature2");
      // Against main this branch changed nothing; against origin/main it added an owned file.
      assertFails(r.check(), "F2");
      assertPasses(r.check(["--base", "main"]));
    } finally {
      rmSync(remote, { recursive: true, force: true });
    }
  });
});

describe("carve-outs and the catch-all rule", () => {
  test("devices/sim belongs to the simulated boards, not to board detection", () => {
    const r = repo();
    r.write("packages/server/src/devices/sim/esp32sim-transport.ts", "x\n");
    // The F1 and F13 documents are linked by other documents, headings included, so each edit keeps the real text.
    const boards = "docs/features/boards-technical.md";
    r.write(boards, `${readFileSync(join(REPO, boards), "utf8")}\nChanged.\n`);
    r.commit("sim");
    const result = r.check();
    assertFails(result, "F13");
    assert.doesNotMatch(result.out, /\[F1\]/);
    const sims = "docs/features/sim-boards-technical.md";
    r.write(sims, `${readFileSync(join(REPO, sims), "utf8")}\nChanged.\n`);
    r.commit("sim docs");
    assertPasses(r.check());
  });

  test("devices outside sim belong to board detection", () => {
    const r = repo();
    r.write("packages/server/src/devices/topology.ts", "x\n");
    r.commit("devices");
    assertFails(r.check(), "F1");
  });

  test("the release notes configuration belongs to the CI rule", () => {
    const r = repo();
    r.write(".github/release.yml", "changelog: {}\n");
    r.commit("release notes");
    assertFails(r.check(), "C1");
  });

  test("cli/src/mcp belongs to the MCP server, not to the by CLI", () => {
    const r = repo();
    r.write("packages/cli/src/mcp/server.ts", "x\n");
    r.write("docs/features/cli-user.md", "# by\n");
    r.commit("mcp");
    assertFails(r.check(), "F11");
  });

  test("a new file in an owned directory is owned from its first line", () => {
    const r = repo();
    r.write("packages/server/src/power/brand-new.ts", "x\n");
    r.commit("power");
    assertFails(r.check(), "F6");
  });

  test("the catch-all rule needs a new feature document, not an edit", () => {
    const r = repo({ "docs/features/old-user.md": "# Old\n" });
    r.write("packages/server/src/unknown/thing.ts", "x\n");
    r.write("docs/features/old-user.md", "# Old\n\n");
    r.commit("unowned code, edited doc");
    assertFails(r.check(), "F0");
    r.write("docs/features/thing-user.md", "# Thing\n");
    r.commit("new doc");
    assertPasses(r.check());
  });

  test("a document moved with git mv is not new", () => {
    const r = repo({ "docs/features/old-user.md": "# Old\n\nSome text that stays the same.\n" });
    r.write("packages/firmware-tools/src/x.ts", "x\n");
    r.git("mv", "docs/features/old-user.md", "docs/features/moved-user.md");
    r.commit("move");
    assertFails(r.check(), "F0");
  });

  test("an unowned path outside the catch-all needs nothing", () => {
    const r = repo();
    r.write("scripts/other-tool.ts", "x\n");
    r.commit("script");
    assertPasses(r.check());
  });

  test("changing the check itself needs the documentation guide or AGENTS.md", () => {
    const r = repo();
    r.write("scripts/check-docs.ts", "x\n");
    r.commit("check");
    assertFails(r.check(), "C5");
    r.write("AGENTS.md", `${readFileSync(join(r.root, "AGENTS.md"), "utf8")}\n`);
    r.commit("agents");
    assertPasses(r.check());
  });
});

describe("skip", () => {
  test("SKIP_DOCS_CHECK=1 skips locally", () => {
    const r = repo();
    r.write(LEASE_SRC, "x\n");
    r.commit("code");
    const result = r.check([], { SKIP_DOCS_CHECK: "1" });
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /skipped/);
  });

  test("SKIP_DOCS_CHECK is ignored when CI is set", () => {
    const r = repo();
    r.write(LEASE_SRC, "x\n");
    r.commit("code");
    const result = r.check([], { SKIP_DOCS_CHECK: "1", CI: "true" });
    assertFails(result, "F2");
    assert.match(result.out, /ignored because CI is set/);
  });
});

describe("output", () => {
  test("-v lists changed files and marks filtered ones", () => {
    const r = repo();
    r.write("packages/server/test/a.test.ts", "x\n");
    r.commit("test");
    const result = r.check(["-v"]);
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /packages\/server\/test\/a\.test\.ts {2}\(filtered: test file\)/);
  });

  test("an unknown argument exits 2", () => {
    const r = repo();
    assert.equal(r.check(["--nope"]).code, 2);
  });
});

describe("integrity checks", () => {
  test("a broken relative link fails", () => {
    const r = repo();
    r.write("docs/guides/x.md", "# X\n\nSee [missing](missing.md).\n");
    assertFails(r.check(), "links");
  });

  test("a link to a missing heading fails", () => {
    const r = repo();
    r.write("docs/guides/x.md", "# X\n\nSee [the guide](documentation.md#no-such-heading).\n");
    assertFails(r.check(), "links");
  });

  test("a link to an existing heading passes, and links inside code are ignored", () => {
    const r = repo();
    r.write(
      "docs/guides/x.md",
      "# X\n\nSee [the check](documentation.md#the-check) and `[not a link](missing.md)`.\n\n```markdown\n[also not](missing.md)\n```\n",
    );
    assertPasses(r.check());
  });

  test("a docs reference in a code comment must resolve, a string is not checked", () => {
    const r = repo();
    r.write("scripts/tool.ts", 'const url = "see docs/nope.md#x";\n');
    assertPasses(r.check());
    r.write("scripts/tool.ts", "// see docs/nope.md#x\n");
    assertFails(r.check(), "links");
  });

  test("a malformed anchor is reported, not a crash", () => {
    const r = repo();
    r.write("docs/guides/x.md", "# X\n\nSee [d](documentation.md#100%-done).\n");
    const result = r.check();
    assertFails(result, "links");
    assert.match(result.out, /malformed anchor/);
    assert.match(result.out, /What to update/);
  });

  test("a link whose case differs from the file name fails", () => {
    const r = repo();
    r.write("docs/guides/x.md", "# X\n\nSee [the plan](../Plan.md).\n");
    assertFails(r.check(), "links");
  });

  test("footnotes are not links", () => {
    const r = repo();
    r.write("docs/guides/x.md", "# X\n\nMeasured on the RPi.[^1]\n\n[^1]: Measured on 2026-11-26.\n");
    assertPasses(r.check());
  });

  test("a link to a heading with a code span uses GitHub's anchor", () => {
    const r = repo();
    r.write("docs/guides/x.md", "# X\n\n## `Map<string, Lease>` store\n\nSee [it](#mapstring-lease-store).\n");
    assertPasses(r.check());
    r.write("docs/guides/x.md", "# X\n\n## `Map<string, Lease>` store\n\nSee [it](#map-store).\n");
    assertFails(r.check(), "links");
  });

  test("a link by line number fails", () => {
    const r = repo();
    r.write("docs/guides/x.md", "# X\n\nAs decided in docs/decisions/docs.md:12.\n");
    assertFails(r.check(), "line-links");
  });

  test("a citation of a plan ID that does not exist fails", () => {
    const r = repo();
    r.write("docs/guides/x.md", "# X\n\nSee plan KTD9 and plan U999. Plan AE999 too.\n");
    const result = r.check();
    assertFails(result, "plan-refs");
    assert.match(result.out, /plan U999/);
    assert.match(result.out, /plan AE999/);
    assert.doesNotMatch(result.out, /plan KTD9,/);
  });

  test("a stale decisions index fails", () => {
    const r = repo();
    const path = join(r.root, "docs/decisions/docs.md");
    r.write(
      "docs/decisions/docs.md",
      `${readFileSync(path, "utf8")}\n## Something new was decided\n\nStatus: decided\n\nBecause.\n`,
    );
    assertFails(r.check(), "decisions-index");
  });

  test("an ownership table that differs from RULES fails", () => {
    const r = repo();
    const path = join(r.root, "docs/features/README.md");
    r.write(
      "docs/features/README.md",
      readFileSync(path, "utf8").replace("Leases, tickets or the queue changed", "Leases changed"),
    );
    const result = r.check();
    assertFails(result, "map");
    assert.match(result.out, /rule F2 message differs/);
  });

  test("a duplicate rule id in the ownership table fails", () => {
    const r = repo();
    const path = join(r.root, "docs/features/README.md");
    const md = readFileSync(path, "utf8");
    const row = md.split("\n").find((l) => l.startsWith("| F2 |"));
    assert.ok(row);
    r.write(
      "docs/features/README.md",
      md.replace(row, () => `${row}\n${row}`),
    );
    const result = r.check();
    assertFails(result, "map");
    assert.match(result.out, /rule F2 appears more than once/);
  });

  test("a table under a subheading of the ownership map is not read as rules", () => {
    const r = repo();
    const path = join(r.root, "docs/features/README.md");
    r.write(
      "docs/features/README.md",
      `${readFileSync(path, "utf8")}\n### Examples\n\n| # | a | b | c |\n|---|---|---|---|\n| X9 | \`a\` | \`b\` | c |\n`,
    );
    assertPasses(r.check());
  });

  test("an invariant that names no test fails, detail lines under it are allowed", () => {
    const r = repo({ "packages/server/test/a.test.ts": "x\n" });
    r.write("docs/invariants.md", "# Invariants\n\n- **1.** One.\n");
    assertFails(r.check(), "invariants");
    r.write(
      "docs/invariants.md",
      "# Invariants\n\n- **1.** One.\n  - holds for every lease mode\n  `packages/server/test/a.test.ts::one`\n",
    );
    assertPasses(r.check());
    r.write(
      "docs/invariants.md",
      "# Invariants\n\n- **1.** One.\n  `packages/server/test/a.test.ts::one`\n  - detail after the test\n",
    );
    assertPasses(r.check());
  });

  test("an invariant indented by one to three spaces fails instead of being skipped", () => {
    const r = repo({ "packages/server/test/a.test.ts": "x\n" });
    r.write("docs/invariants.md", "# Invariants\n\n - **1.** One.\n  `packages/server/test/a.test.ts::one`\n");
    const result = r.check();
    assertFails(result, "invariants");
    assert.match(result.out, /must start in column 0, this one is indented/);
    r.write(
      "docs/invariants.md",
      "# Invariants\n\n * **1.** Star, indented.\n  `packages/server/test/a.test.ts::one`\n",
    );
    assertFails(r.check(), "invariants");
    r.write("docs/invariants.md", "# Invariants\n\n 1. Ordered, indented.\n");
    assertFails(r.check(), "invariants");
    r.write("docs/invariants.md", "# Invariants\n\n  * **1.** Two spaces, first item, no test.\n");
    assertFails(r.check(), "invariants");
    r.write("docs/invariants.md", "# Invariants\n\nIntro paragraph.\n\n   1. Three spaces, first item.\n");
    assertFails(r.check(), "invariants");
  });

  test("a duplicate invariant number fails", () => {
    const r = repo({ "packages/server/test/a.test.ts": "x\n" });
    r.write(
      "docs/invariants.md",
      "# Invariants\n\n- **1.** One.\n  `packages/server/test/a.test.ts::one`\n- **1.** Two.\n  `packages/server/test/a.test.ts::two`\n",
    );
    assertFails(r.check(), "invariants");
  });

  test("an invariant in another list form fails", () => {
    const r = repo();
    r.write("docs/invariants.md", "# Invariants\n\n1. A rule written as an ordered list.\n");
    assertFails(r.check(), "invariants");
  });

  test("an invariant naming a missing test file fails, a struck-through one is not checked", () => {
    const r = repo();
    r.write("docs/invariants.md", "# Invariants\n\n- **1.** One.\n  `packages/server/test/missing.test.ts::one`\n");
    assertFails(r.check(), "invariants");
    r.write(
      "docs/invariants.md",
      "# Invariants\n\n- ~~**1.** One.~~ No longer true.\n  `packages/server/test/missing.test.ts::one`\n",
    );
    assertPasses(r.check());
  });

  test("the integrity checks pass on this repository's tracked files", () => {
    assert.deepEqual(integrityChecks(REPO, { trackedOnly: true }), []);
  });
});

describe("ownership map against the plan", () => {
  /** Every repo-relative path in the plan's Create/Modify/Test lines, braces expanded. */
  function planPaths(): string[] {
    const plan = readFileSync(join(REPO, "docs/plan.md"), "utf8");
    const paths = new Set<string>();
    for (const line of plan.split("\n")) {
      if (!/^- (Create|Modify|Test|Delete): /.test(line)) continue;
      for (const m of line.matchAll(/`([^`\s]+)`/g)) {
        for (const p of expandBraces(m[1])) paths.add(p);
      }
    }
    return [...paths];
  }
  function expandBraces(p: string): string[] {
    const m = /\{([^{}]*)\}/.exec(p);
    if (!m) return [p];
    return m[1].split(",").flatMap((alt) => expandBraces(p.slice(0, m.index) + alt + p.slice(m.index + m[0].length)));
  }

  test("every source path the plan names has exactly one owner besides the catch-all", () => {
    const owners = RULES.filter((r) => !r.catchAll);
    const catchAll = RULES.find((r) => r.catchAll);
    assert.ok(catchAll);
    const paths = planPaths();
    assert.ok(paths.length > 100, `only ${paths.length} paths found in docs/plan.md`);
    const problems: string[] = [];
    for (const p of paths) {
      if (/(^|\/)(test|tests|__tests__)\/|\.(test|spec)\./.test(p)) continue;
      const matching = owners.filter((r) => r.src.test(p)).map((r) => r.id);
      if (matching.length > 1) problems.push(`${p}: owned by ${matching.join(", ")}`);
      if (matching.length === 0 && catchAll.src.test(p)) problems.push(`${p}: only the catch-all owns it`);
    }
    assert.deepEqual(problems, []);
  });

  test("rule ids are unique", () => {
    const ids = RULES.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length);
  });
});
