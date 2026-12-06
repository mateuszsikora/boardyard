/** Temporary git repositories for the tests of the documentation tooling. */
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractLinks, isExternal } from "../lib/markdown.ts";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CHECK = join(REPO, "scripts", "check-docs.ts");

const emptyConfig = join(mkdtempSync(join(tmpdir(), "docs-check-cfg-")), "gitconfig");
writeFileSync(emptyConfig, "");

/** Environment for git and the scripts: own identity, no global config, no CI or skip flags. */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.SKIP_DOCS_CHECK;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    ...extra,
  };
}

export interface TempRepo {
  root: string;
  git(...args: string[]): string;
  write(path: string, content: string): void;
  remove(path: string): void;
  commit(message: string): void;
  /** Run scripts/check-docs.ts in the repository. */
  check(args?: string[], env?: Record<string, string>): { code: number; out: string };
  cleanup(): void;
}

/**
 * A repository whose first commit on `main` holds this repository's docs/, AGENTS.md, CONTRIBUTING.md
 * and the PR template they link to, and a stub of every test file docs/invariants.md names (so the integrity
 * checks pass), plus `files`. HEAD is then a new branch `feature`.
 */
export function makeRepo(files: Record<string, string> = {}, opts: { branch?: string } = {}): TempRepo {
  const root = mkdtempSync(join(tmpdir(), "docs-check-"));
  const env = cleanEnv();
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  git("init", "-q", "-b", opts.branch ?? "main");
  git("config", "commit.gpgsign", "false");
  cpSync(join(REPO, "docs"), join(root, "docs"), { recursive: true });
  // Documents link to a few files outside docs/ (a test's procedure and results, for example): copy those too, so the
  // link check finds them.
  for (const target of linkedOutsideDocs()) {
    mkdirSync(dirname(join(root, target)), { recursive: true });
    cpSync(join(REPO, target), join(root, target));
  }
  for (const f of ["AGENTS.md", "CONTRIBUTING.md", "SECURITY.md", ".github/pull_request_template.md"]) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    cpSync(join(REPO, f), join(root, f));
  }
  // The invariants check only that each named test file exists.
  for (const [, path] of readFileSync(join(REPO, "docs", "invariants.md"), "utf8").matchAll(/^\s+`([^`]+?)::/gm)) {
    if (path !== undefined) write(path, "// A stub of the test file docs/invariants.md names.\n");
  }
  for (const [p, c] of Object.entries(files)) write(p, c);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "feature");
  return {
    root,
    git,
    write,
    remove: (path) => rmSync(join(root, path)),
    commit: (message) => {
      git("add", "-A");
      git("commit", "-q", "-m", message);
    },
    check: (args = [], extra = {}) => {
      const r = spawnSync(process.execPath, [CHECK, ...args], { cwd: root, env: cleanEnv(extra), encoding: "utf8" });
      return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Files outside docs/ that a document in docs/ links to, relative to the repository. */
function linkedOutsideDocs(): Set<string> {
  const docs = join(REPO, "docs");
  const targets = new Set<string>();
  for (const name of readdirSync(docs, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".md")) continue;
    const file = join(docs, name);
    for (const link of extractLinks(readFileSync(file, "utf8"))) {
      if (isExternal(link.target)) continue;
      const path = link.target.split("#")[0];
      if (!path) continue;
      const target = relative(REPO, resolve(dirname(file), path));
      if (target.startsWith("docs/") || target.startsWith("..")) continue;
      if (existsSync(join(REPO, target)) && statSync(join(REPO, target)).isFile()) targets.add(target);
    }
  }
  return targets;
}
