import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { type Commit, checkHeader, checkMessage, checkTitle } from "../check-commits.ts";
import { cleanEnv, REPO } from "./helpers.ts";

const SCRIPT = join(REPO, "scripts", "check-commits.ts");
const commit = (message: string, parents = 1): Commit => ({ sha: "0".repeat(40), parents, message });

describe("checkHeader", () => {
  test("accepts every type, every scope, no scope and a breaking marker", () => {
    for (const h of [
      "feat(server): queue lease requests until a board frees up",
      "fix(cli): keep the tunnel open across a board reset",
      "docs: document how agents release leases",
      "ci: run lint, typecheck and tests on every pull request",
      "build: pin pnpm 12",
      "refactor(shared)!: rename the lease error codes",
      "chore(e2e): bump esp32sim",
      "perf(web): render the board list once",
      "test(firmware): cover the heartbeat",
      "revert: queue lease requests until a board frees up",
    ]) {
      assert.deepEqual(checkHeader(h), [], h);
    }
  });

  test("rejects a header that is not a Conventional Commit", () => {
    assert.deepEqual(checkHeader("Add the lease engine"), [
      'not in the form "<type>(<scope>): <subject>" or "<type>: <subject>"',
    ]);
    assert.equal(checkHeader("feat:no space").length, 1);
    assert.equal(checkHeader('Revert "feat: x"').length, 1);
  });

  test("rejects unknown types and scopes, and an empty scope", () => {
    assert.match(checkHeader("feature: add x").join(), /unknown type "feature"/);
    assert.match(checkHeader("feat(deps): add x").join(), /unknown scope "deps"/);
    assert.match(checkHeader("feat(): add x").join(), /unknown scope ""/);
    assert.match(checkHeader("feat(server,cli): add x").join(), /unknown scope "server,cli"/);
  });

  test("checks the subject: case, full stop, unit ID, whitespace, emptiness", () => {
    assert.deepEqual(checkHeader("feat: Add x"), [
      'the subject must start with a lowercase word, such as the verb "add"',
    ]);
    assert.deepEqual(checkHeader("feat: add x."), ["the subject must not end with a full stop"]);
    assert.deepEqual(checkHeader("feat(server): lease engine (U9)"), [
      "the subject must not name a unit ID: it belongs to the issue title",
    ]);
    assert.deepEqual(checkHeader("feat:  add x"), ["exactly one space must follow the colon"]);
    assert.deepEqual(checkHeader("feat: add x "), ["the subject must not end with whitespace"]);
    assert.deepEqual(checkHeader("feat: "), ["the subject is empty"]);
  });

  test("counts the prefix in the length limit", () => {
    const at = `feat(server): ${"a".repeat(72 - "feat(server): ".length)}`;
    assert.deepEqual(checkHeader(at), []);
    assert.deepEqual(checkHeader(`${at}b`), ["73 characters, at most 72 allowed"]);
    assert.deepEqual(checkHeader(at, 66), ["72 characters, at most 66 allowed"]);
  });

  test("rejects unfinished commits", () => {
    for (const h of ["fixup! feat: add x", "squash! feat: add x", "amend! feat: add x", "wip", "WIP: lease engine"]) {
      assert.deepEqual(
        checkHeader(h),
        ["a fixup!, squash!, amend! or wip commit: squash or reword it before review"],
        h,
      );
    }
  });
});

describe("checkMessage", () => {
  test("accepts a subject, a body and trailers", () => {
    const msg =
      "feat(server): queue lease requests\n\nWhy it is needed.\n\nCloses #9\n\nCo-Authored-By: A <a@example.invalid>\n";
    assert.deepEqual(checkMessage(msg), []);
  });

  test("needs a blank line after the subject", () => {
    assert.deepEqual(checkMessage("feat: add x\nbody\n"), ["a blank line must separate the subject from the body"]);
  });

  test("pairs the breaking marker with its footer", () => {
    assert.deepEqual(checkMessage("feat(shared)!: rename x\n\nBREAKING CHANGE: x is now y\n"), []);
    assert.deepEqual(checkMessage("feat(shared)!: rename x\n\nBody.\n"), [
      'a breaking change ("!") needs a "BREAKING CHANGE: " footer',
    ]);
    assert.deepEqual(checkMessage("feat(shared): rename x\n\nBREAKING CHANGE: x is now y\n"), [
      'a "BREAKING CHANGE: " footer needs "!" after the type or scope',
    ]);
  });

  test("looks for BREAKING CHANGE only in the footer, which may wrap and sit before other trailers", () => {
    const wrapped =
      "feat(shared)!: rename x\n\nWhy.\n\nBREAKING CHANGE: x is now y, and every client\nmust send y.\nCloses #9\n\nCo-Authored-By: A <a@example.invalid>\n";
    assert.deepEqual(checkMessage(wrapped), []);
    const inBody = "feat(shared): rename x\n\nBREAKING CHANGE: is what this is not.\n\nMore prose.\n\nCloses #9\n";
    assert.deepEqual(checkMessage(inBody), []);
    assert.deepEqual(checkMessage(inBody.replace("feat(shared):", "feat(shared)!:")), [
      'a breaking change ("!") needs a "BREAKING CHANGE: " footer',
    ]);
  });
});

describe("checkTitle", () => {
  test("with one commit the title must equal its subject", () => {
    const one = [commit("feat(server): queue lease requests\n\nBody.\n")];
    assert.deepEqual(checkTitle("feat(server): queue lease requests", one), []);
    assert.deepEqual(checkTitle("feat(server): queue the lease requests", one), [
      'with one commit the squash merge uses its subject, so the title must equal it: "feat(server): queue lease requests"',
    ]);
  });

  test("with several commits the title has at most 66 characters", () => {
    const two = [commit("feat: a\n"), commit("fix: b\n")];
    const title = `feat: ${"a".repeat(66 - "feat: ".length)}`;
    assert.deepEqual(checkTitle(title, two), []);
    assert.deepEqual(checkTitle(`${title}b`, two), ["67 characters, at most 66 allowed"]);
  });

  test("follows the same header rules", () => {
    assert.deepEqual(checkTitle("chore: Scaffold the monorepo (U1)", [commit("a\n"), commit("b\n")]), [
      'the subject must start with a lowercase word, such as the verb "add"',
      "the subject must not name a unit ID: it belongs to the issue title",
    ]);
  });
});

describe("check-commits.ts end to end", () => {
  const root = mkdtempSync(join(tmpdir(), "commits-check-"));
  const env = cleanEnv();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  const commitFile = (name: string, message: string) => {
    writeFileSync(join(root, name), name);
    git("add", name);
    git("commit", "-q", "--cleanup=verbatim", "-m", message);
  };
  const runScript = (...args: string[]) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, env, encoding: "utf8" });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  after(() => rmSync(root, { recursive: true, force: true }));

  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  commitFile("a", "Initial commit");
  git("switch", "-q", "-c", "feature");

  test("passes with no commits on the branch", () => {
    const r = runScript();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /commits-check: 0 commits since main follow the commit rules/);
  });

  test("says one commit in the singular", () => {
    commitFile("only", "feat(server): add only\n");
    assert.match(runScript().out, /commits-check: 1 commit since main follows the commit rules/);
    git("reset", "-q", "--hard", "HEAD~1");
  });

  test("passes on good commits and a matching title, skipping merge commits", () => {
    commitFile("b", "feat(server): add b\n\nWhy.\n");
    assert.equal(runScript("--title", "feat(server): add b").code, 0);
    git("switch", "-q", "main");
    commitFile("c", "docs: add c");
    git("switch", "-q", "feature");
    git("merge", "-q", "--no-ff", "--no-edit", "main");
    const r = runScript("--title", "feat(server): add b and c");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /1 commit since main \(1 merge commit skipped\) and the title follow the commit rules/);
  });

  test("fails on a bad subject and a bad title, printing each problem", () => {
    commitFile("d", "Add d.");
    const r = runScript("--title", "feat: Add everything");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /✗ [0-9a-f]{12} "Add d\.": not in the form/);
    assert.match(r.out, /✗ title "feat: Add everything": the subject must start with a lowercase word/);
    assert.match(r.out, /CONTRIBUTING\.md#commits/);
  });

  test("checks only base..head", () => {
    const head = git("rev-parse", "HEAD~1").trim();
    assert.equal(runScript("--base", "main", "--head", head).code, 0);
  });

  test("exits 2 on a missing base, a missing head or an unknown option", () => {
    assert.match(runScript("--base", "nope").out, /commits-check: base ref "nope" not found/);
    assert.equal(runScript("--base", "nope").code, 2);
    assert.equal(runScript("--head", "nope").code, 2);
    assert.equal(runScript("--verbose").code, 2);
  });
});
