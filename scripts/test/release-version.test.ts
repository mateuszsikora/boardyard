import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { bumped, classify, parseVersion, VERSION_FILES, versionOf } from "../release-version.ts";
import { cleanEnv, REPO } from "./helpers.ts";

const SCRIPT = join(REPO, "scripts", "release-version.ts");

/** This repository's version files as they are now, with `version` written into them. */
function files(version = "0.3.1"): Record<string, string> {
  const real = Object.fromEntries(VERSION_FILES.map((name) => [name, readFileSync(join(REPO, name), "utf8")]));
  const current = versionOf(real);
  if (current === version) return real;
  // Write `version` by hand, so a test can start from any version, also a lower one than the repository's.
  return Object.fromEntries(
    Object.entries(real).map(([name, content]) => [
      name,
      name === "docker-compose.yml"
        ? content.replace(`/boardyard:${current}}`, `/boardyard:${version}}`)
        : content.replace(`  "version": "${current}"`, `  "version": "${version}"`),
    ]),
  );
}

describe("versions", () => {
  test("parseVersion takes MAJOR.MINOR.PATCH only", () => {
    assert.deepEqual(parseVersion("1.20.3"), [1, 20, 3]);
    for (const bad of ["v1.2.3", "1.2", "01.2.3", "1.2.3-rc.1", "1.2.3 "]) assert.throws(() => parseVersion(bad), bad);
  });

  test("versionOf reads the version every file holds and refuses files that disagree", () => {
    assert.equal(versionOf(files("0.3.1")), "0.3.1");
    const mixed = files("0.3.1");
    mixed["packages/web/package.json"] = mixed["packages/web/package.json"].replace('"0.3.1"', '"0.3.2"');
    assert.throws(() => versionOf(mixed), /disagree: .*packages\/web\/package.json has 0.3.2/);
  });

  test("bumped writes the version into every file and changes nothing else", () => {
    const before = files("0.3.1");
    const after = bumped(before, "0.4.0");
    assert.equal(versionOf(after), "0.4.0");
    for (const name of VERSION_FILES) {
      const changed = after[name].split("\n").filter((line, i) => line !== before[name].split("\n")[i]);
      assert.equal(changed.length, 1, name);
    }
    assert.match(after["docker-compose.yml"], /image: \$\{BOARDYARD_IMAGE:-ghcr\.io\/[^/]+\/boardyard:0\.4\.0\}\n/);
    // A dependency pinned to the same version is not the package's version.
    const withDependency = files("0.3.1");
    withDependency["packages/cli/package.json"] = withDependency["packages/cli/package.json"].replace(
      '"zod": "4.6.7"',
      '"zod": "0.3.1"',
    );
    assert.match(bumped(withDependency, "0.4.0")["packages/cli/package.json"], /"zod": "0.3.1"/);
  });

  test("bumped refuses a version that is not greater", () => {
    for (const version of ["0.3.1", "0.3.0", "0.2.9"]) {
      assert.throws(() => bumped(files("0.3.1"), version), /not greater than the current version 0.3.1/);
    }
    assert.doesNotThrow(() => bumped(files("0.3.1"), "1.0.0"));
  });
});

describe("classify", () => {
  const root = mkdtempSync(join(tmpdir(), "release-version-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  const env = cleanEnv();
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (content: Record<string, string>) => {
    for (const [name, text] of Object.entries(content)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  write({ ...files("0.3.1"), "README.md": "boardyard\n" });
  const base = commit("base");

  test("a commit that only raises the version releases that version", () => {
    git("checkout", "-q", "-b", "bump", base);
    write(bumped(files("0.3.1"), "0.4.0"));
    commit("build: prepare release 0.4.0");
    assert.equal(classify(root, base), "0.4.0");
  });

  test("a version change next to any other change is not a release", () => {
    git("checkout", "-q", "-b", "mixed", base);
    write({ ...bumped(files("0.3.1"), "0.4.0"), "README.md": "boardyard, changed\n" });
    commit("build: prepare release 0.4.0 and more");
    assert.equal(classify(root, base), null);
  });

  test("a version file changed beyond its version, a partial bump or a lower version is not a release", () => {
    git("checkout", "-q", "-b", "extra", base);
    const extra = bumped(files("0.3.1"), "0.4.0");
    extra["packages/cli/package.json"] = extra["packages/cli/package.json"].replace('"zod": "4.6.7"', '"zod": "4.6.8"');
    write(extra);
    commit("extra");
    assert.equal(classify(root, base), null);

    git("checkout", "-q", "-b", "partial", base);
    write({ "package.json": bumped(files("0.3.1"), "0.4.0")["package.json"] });
    commit("partial");
    assert.equal(classify(root, base), null);

    git("checkout", "-q", "-b", "lower", base);
    write(files("0.3.0"));
    commit("lower");
    assert.equal(classify(root, base), null);
  });

  test("classify prints version= and appends it to GITHUB_OUTPUT", () => {
    git("checkout", "-q", "bump");
    const output = join(root, "..", `release-version-output-${process.pid}`);
    writeFileSync(output, "");
    const run = (args: string[]) =>
      spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: root,
        env: cleanEnv({ GITHUB_OUTPUT: output }),
        encoding: "utf8",
      });
    const released = run(["classify", base]);
    assert.equal(released.status, 0, released.stderr);
    assert.equal(released.stdout, "version=0.4.0\n");
    git("checkout", "-q", "mixed");
    assert.equal(run(["classify", base]).stdout, "version=\n");
    assert.equal(readFileSync(output, "utf8"), "version=0.4.0\nversion=\n");
    rmSync(output);
  });

  // ci.yml's scope job classifies the pull request's head while the merge commit is checked out.
  test("classify compares BASE with the HEAD it is given, not the checked-out one", () => {
    git("checkout", "-q", "mixed");
    const bump = git("rev-parse", "bump");
    assert.equal(classify(root, base, bump), "0.4.0");
    const run = spawnSync(process.execPath, [SCRIPT, "classify", base, bump], {
      cwd: root,
      env: cleanEnv(),
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "version=0.4.0\n");
    git("checkout", "-q", "bump");
    assert.equal(classify(root, base, git("rev-parse", "mixed")), null);
  });

  // ci.yml's scope job writes its own output and calls classify with GITHUB_OUTPUT emptied.
  test("classify writes nothing to GITHUB_OUTPUT when it is empty", () => {
    git("checkout", "-q", "bump");
    const run = spawnSync(process.execPath, [SCRIPT, "classify", base], {
      cwd: root,
      env: cleanEnv({ GITHUB_OUTPUT: "" }),
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "version=0.4.0\n");
  });

  test("bump writes the files and refuses a version that is not greater", () => {
    git("checkout", "-q", "-b", "cli-bump", base);
    const run = (args: string[]) =>
      spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, env: cleanEnv(), encoding: "utf8" });
    const ok = run(["bump", "0.5.0"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(run(["current"]).stdout, "0.5.0\n");
    const refused = run(["bump", "0.5.0"]);
    assert.equal(refused.status, 1);
    assert.equal(refused.stderr, "release-version: 0.5.0 is not greater than the current version 0.5.0\n");
    assert.equal(run(["nope"]).status, 2);
  });
});
