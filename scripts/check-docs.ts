/**
 * docs-check: enforce the documentation contract described in docs/guides/documentation.md.
 *
 * Every change that alters behaviour must update the document that owns it, in the same branch.
 * The ownership map is RULES below; docs/features/README.md restates it as a table and this
 * script fails when the two differ.
 *
 * Usage:
 *   node scripts/check-docs.ts [--base REF] [-v]
 *
 *   --base REF  compare against the merge base of HEAD and REF (default: origin/main, else main)
 *   -v          list the changed files and mark the ones the filters removed
 *
 * Exit codes:
 *   0  every changed file has the documentation it needs, and the integrity checks pass
 *   1  at least one rule or integrity check failed (each failure is printed)
 *   2  usage error, or no base could be found
 *
 * Environment:
 *   SKIP_DOCS_CHECK=1  skip the check locally, for work in progress. Ignored when CI is set.
 *
 * Only `node:` built-ins are used, so this runs with a plain Node 26 and no install.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { checkIndex } from "./decisions-index.ts";
import { anchors, extractLinks, isExternal, maskCode } from "./lib/markdown.ts";

export interface Rule {
  id: string;
  /** Source paths this rule owns. */
  src: RegExp;
  /** Documentation paths that satisfy the rule. */
  doc: RegExp;
  message: string;
  /** Catch-all: owns paths no other rule owns, and needs a new document. */
  catchAll?: boolean;
}

/** The ownership map. docs/features/README.md must restate it exactly. */
export const RULES: Rule[] = [
  {
    id: "F1",
    src: /^packages\/server\/src\/(devices\/(?!sim\/)|drivers\/|boards\/)/,
    doc: /^docs\/features\/boards-(user|technical)\.md$/,
    message:
      "Board detection, identity or drivers changed: update docs/features/boards-technical.md (and boards-user.md if users see it)",
  },
  {
    id: "F2",
    src: /^packages\/server\/src\/leases\//,
    doc: /^docs\/features\/leases-(user|technical)\.md$/,
    message:
      "Leases, tickets or the queue changed: update docs/features/leases-technical.md (and leases-user.md if users see it)",
  },
  {
    id: "F3",
    src: /^packages\/server\/src\/serial\//,
    doc: /^docs\/features\/serial-logs-(user|technical)\.md$/,
    message:
      "Serial ports or session logs changed: update docs/features/serial-logs-technical.md (and serial-logs-user.md if users see it)",
  },
  {
    id: "F4",
    src: /^packages\/server\/src\/tunnel\//,
    doc: /^docs\/features\/tunnel-(user|technical)\.md$/,
    message: "RFC2217 tunnel changed: update docs/features/tunnel-technical.md (and tunnel-user.md if users see it)",
  },
  {
    id: "F5",
    src: /^(packages\/server\/src\/cleanup\/|firmware\/idle\/)/,
    doc: /^docs\/features\/cleanup-(user|technical)\.md$/,
    message:
      "Cleanup, healthcheck or idle firmware changed: update docs/features/cleanup-technical.md (and cleanup-user.md if users see it)",
  },
  {
    id: "F6",
    src: /^packages\/server\/src\/power\//,
    doc: /^docs\/features\/power-(user|technical)\.md$/,
    message: "Power backends changed: update docs/features/power-technical.md (and power-user.md if users see it)",
  },
  {
    id: "F7",
    src: /^packages\/server\/src\/auth\//,
    doc: /^docs\/features\/auth-(user|technical)\.md$/,
    message:
      "Authentication or scopes changed: update docs/features/auth-technical.md (and auth-user.md if users see it)",
  },
  {
    id: "F8",
    src: /^(packages\/server\/src\/(api|events)\/|packages\/shared\/src\/)/,
    doc: /^docs\/features\/api-(user|technical)\.md$/,
    message:
      "API, events or shared contracts changed (routes, schemas, error codes): update docs/features/api-technical.md (and api-user.md if users see it)",
  },
  {
    id: "F9",
    src: /^packages\/server\/src\/admin\//,
    doc: /^docs\/features\/admin-cli-(user|technical)\.md$/,
    message: "boardyard admin CLI changed: update docs/features/admin-cli-user.md (and admin-cli-technical.md)",
  },
  {
    id: "F10",
    src: /^packages\/cli\/src\/(?!mcp\/)/,
    doc: /^docs\/features\/cli-(user|technical)\.md$/,
    message:
      "Agent CLI (by) changed (commands, flags, output, exit codes): update docs/features/cli-user.md (and cli-technical.md)",
  },
  {
    id: "F11",
    src: /^packages\/cli\/src\/mcp\//,
    doc: /^docs\/features\/mcp-(user|technical)\.md$/,
    message:
      "MCP server changed (tools, schemas, lifetime rules): update docs/features/mcp-user.md (and mcp-technical.md)",
  },
  {
    id: "F12",
    src: /^packages\/web\/(src\/|index\.html$|vite\.config\.ts$)/,
    doc: /^docs\/features\/web-ui-(user|technical)\.md$/,
    message: "Web UI changed: update docs/features/web-ui-user.md (and web-ui-technical.md)",
  },
  {
    id: "F13",
    src: /^packages\/server\/src\/devices\/sim\//,
    doc: /^docs\/features\/sim-boards-(user|technical)\.md$/,
    message:
      "Simulated boards (esp32sim transport) changed: update docs/features/sim-boards-technical.md (and sim-boards-user.md)",
  },
  {
    id: "F14",
    src: /^packages\/server\/(src\/[^/]+$|src\/db\/|drizzle\/)/,
    doc: /^docs\/features\/server-(user|technical)\.md$/,
    message:
      "Server runtime, configuration or database schema changed: update docs/features/server-technical.md (and server-user.md for configuration users set)",
  },
  {
    id: "F15",
    src: /^packages\/server\/src\/backup\//,
    doc: /^docs\/features\/backup-(user|technical)\.md$/,
    message: "Backup export or import changed: update docs/features/backup-user.md (and backup-technical.md)",
  },
  {
    id: "F0",
    src: /^(packages\/[^/]+\/src\/|firmware\/)/,
    doc: /^docs\/features\/[^/]+\.md$/,
    message:
      "Code that no rule owns changed: add new feature documents under docs/features/ and add the path to the ownership map (RULES in scripts/check-docs.ts and docs/features/README.md)",
    catchAll: true,
  },
  {
    id: "C1",
    src: /^\.github\/(workflows\/|(dependabot|release)\.ya?ml$)/,
    doc: /^docs\/guides\/development\.md$/,
    message:
      "CI workflow, Dependabot or release notes configuration changed: update the CI or Releases section of docs/guides/development.md",
  },
  {
    id: "C2",
    src: /^(docker\/|docker-compose\.yml$)/,
    doc: /^docs\/guides\/install\.md$/,
    message: "Container image or compose file changed: update docs/guides/install.md",
  },
  {
    id: "C3",
    src: /^(package\.json|pnpm-workspace\.yaml|tsconfig[^/]*\.json|vitest\.config\.ts|\.nvmrc|\.npmrc|\.editorconfig|biome\.jsonc?|eslint\.config\.[cm]?[jt]s|\.prettierrc[^/]*|packages\/[^/]+\/(package\.json|tsconfig[^/]*\.json|vitest\.config\.ts))$/,
    doc: /^docs\/guides\/development\.md$/,
    message:
      "Workspace manifest, toolchain or lint and format configuration changed: update docs/guides/development.md",
  },
  {
    id: "C4",
    src: /^scripts\/release-version\.ts$/,
    doc: /^docs\/guides\/development\.md$/,
    message: "Release configuration changed: update the releases section of docs/guides/development.md",
  },
  {
    id: "C5",
    src: /^scripts\/(check-docs\.ts|decisions-index\.ts|lib\/)/,
    doc: /^(docs\/guides\/documentation\.md|AGENTS\.md)$/,
    message:
      "The documentation check or the decisions index generator changed: update docs/guides/documentation.md and/or AGENTS.md",
  },
  {
    id: "C6",
    src: /^scripts\/check-commits\.ts$/,
    doc: /^(CONTRIBUTING\.md|docs\/guides\/development\.md)$/,
    message:
      "The commit message check changed: update the commit rules in CONTRIBUTING.md and/or docs/guides/development.md",
  },
];

/** Paths that describe behaviour rather than change it; removed from the source side. */
export const TEST_PATH = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export interface BumpSpec {
  /** Files this spec applies to. */
  file: RegExp;
  /** A line that may differ only in a version. Group "v" is the version. */
  line: RegExp;
}

/**
 * Version-only bumps that need no documentation. Pins the documentation states (Node and pnpm
 * versions, the esp32sim release, esptool) do not match these patterns, so they are not filtered.
 */
export const BUMPS: BumpSpec[] = [
  // `uses: owner/action@v5`, or pinned to a SHA with the version in a comment: `@<sha> # v5.0.0`.
  { file: /^\.github\/workflows\/[^/]+\.ya?ml$/, line: /^\s*(?:-\s+)?uses:\s*[^@\s]+@(?<v>\S+(?:\s+#\s*\S+)?)\s*$/ },
  {
    file: /(^|\/)package\.json$/,
    line: /^\s*"(?!node"|pnpm"|packageManager")[^"]+":\s*"(?<v>(?:workspace:)?[\^~]?\d[^"]*)",?\s*$/,
  },
  // What a release's version pull request changes besides the package.json versions: the image
  // tag in the reference compose file (scripts/release-version.ts).
  { file: /^docker-compose\.yml$/, line: /^\s*image:\s*\S*:(?<v>\d+\.\d+\.\d+)\}\s*$/ },
];

export interface Change {
  /** Every changed path, before filtering. */
  all: string[];
  /** Paths added since the merge base (renames excluded) plus untracked ones. */
  added: Set<string>;
}

export class UsageError extends Error {}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitOk(root: string, args: string[]): boolean {
  try {
    git(root, args);
    return true;
  } catch {
    return false;
  }
}

function zsplit(out: string): string[] {
  return out.split("\0").filter((p) => p !== "");
}

/** The ref the branch is compared against: --base, else origin/main, else main. */
export function resolveBase(root: string, base?: string): { ref: string; mergeBase: string } {
  const candidates = base ? [base] : ["origin/main", "main"];
  for (const ref of candidates) {
    if (!gitOk(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) continue;
    try {
      return { ref, mergeBase: git(root, ["merge-base", "HEAD", ref]).trim() };
    } catch {
      throw new UsageError(`no merge base between HEAD and ${ref}`);
    }
  }
  throw new UsageError(
    base ? `base ref "${base}" not found` : "no base found: neither origin/main nor main exists (pass --base REF)",
  );
}

/** Everything that changed on this branch, committed or not. */
export function changedFiles(root: string, mergeBase: string): Change {
  const all = new Set<string>();
  for (const args of [
    ["diff", "--name-only", "-z", "--no-renames", mergeBase, "HEAD"],
    ["diff", "--name-only", "-z", "--no-renames", "HEAD"],
    ["diff", "--name-only", "-z", "--no-renames", "--cached"],
    ["ls-files", "-z", "--others", "--exclude-standard"],
  ]) {
    for (const p of zsplit(git(root, args))) all.add(p);
  }
  const added = new Set<string>([
    ...zsplit(git(root, ["diff", "--name-only", "-z", "--find-renames", "--diff-filter=A", mergeBase])),
    ...zsplit(git(root, ["ls-files", "-z", "--others", "--exclude-standard"])),
  ]);
  return { all: [...all].sort(), added };
}

/**
 * True when every changed line of a unified diff (-U0) differs only in a version that `spec`
 * recognises, and the lines without their versions are the same multiset on both sides.
 */
export function isVersionBump(diff: string, spec: BumpSpec): boolean {
  // Each hunk must be a bump on its own: a line moved to another place (for example from
  // dependencies to devDependencies) lands in a different hunk and is not a bump.
  const hunks: { removed: string[]; added: string[] }[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("---") || line.startsWith("+++")) continue;
    if (line.startsWith("@@")) hunks.push({ removed: [], added: [] });
    else if (hunks.length === 0) continue;
    else if (line.startsWith("-")) hunks[hunks.length - 1].removed.push(line.slice(1));
    else if (line.startsWith("+")) hunks[hunks.length - 1].added.push(line.slice(1));
  }
  if (hunks.length === 0) return false;
  return hunks.every((h) => isBumpHunk(h.removed, h.added, spec));
}

function isBumpHunk(removed: string[], added: string[], spec: BumpSpec): boolean {
  if (removed.length === 0 || added.length === 0) return false;
  const strip = (l: string): string | null => {
    const m = spec.line.exec(l);
    if (!m || m.groups?.v === undefined) return null;
    // No text after the version repeats it (a closing brace or a comment at most), so its last
    // occurrence on the line is the version.
    const start = l.lastIndexOf(m.groups.v);
    return l.slice(0, start) + l.slice(start + m.groups.v.length);
  };
  const a = removed.map(strip);
  const b = added.map(strip);
  if (a.includes(null) || b.includes(null)) return false;
  const count = (xs: (string | null)[]) => {
    const m = new Map<string, number>();
    for (const x of xs as string[]) m.set(x, (m.get(x) ?? 0) + 1);
    return m;
  };
  const ca = count(a);
  const cb = count(b);
  if (ca.size !== cb.size) return false;
  for (const [k, v] of ca) if (cb.get(k) !== v) return false;
  return true;
}

export interface Filtered {
  sources: string[];
  removed: Map<string, string>;
  failures: string[];
}

/**
 * Remove test files and version-only bumps from the source side. A filter that throws fails the
 * check instead of letting the file through unchecked.
 */
export function filterSources(paths: string[], getDiff: (path: string) => string): Filtered {
  const sources: string[] = [];
  const removed = new Map<string, string>();
  const failures: string[] = [];
  for (const p of paths) {
    if (TEST_PATH.test(p)) {
      removed.set(p, "test file");
      continue;
    }
    const spec = BUMPS.find((s) => s.file.test(p));
    if (spec) {
      try {
        if (isVersionBump(getDiff(p), spec)) {
          removed.set(p, "version bump");
          continue;
        }
      } catch (e) {
        failures.push(`✗ version-bump filter failed on ${p}: ${(e as Error).message} [filter]`);
      }
    }
    sources.push(p);
  }
  return { sources, removed, failures };
}

/** One failure line per broken rule. */
export function evaluateRules(sources: string[], change: Change, rules: Rule[] = RULES): string[] {
  const failures: string[] = [];
  const owners = rules.filter((r) => !r.catchAll);
  for (const rule of rules) {
    let owned: string[];
    let satisfied: boolean;
    if (rule.catchAll) {
      owned = sources.filter((p) => rule.src.test(p) && !owners.some((o) => o.src.test(p)));
      satisfied = [...change.added].some((p) => rule.doc.test(p));
    } else {
      owned = sources.filter((p) => rule.src.test(p));
      satisfied = change.all.some((p) => rule.doc.test(p));
    }
    if (owned.length > 0 && !satisfied) failures.push(`✗ ${rule.message} [${rule.id}]`);
  }
  return failures;
}

// ---------------------------------------------------------------------------------------------
// Integrity checks: run on the whole tree every time.

/** Tracked and untracked (not ignored) files of the working tree. */
export function treeFiles(root: string, trackedOnly = false): string[] {
  const args = trackedOnly
    ? ["ls-files", "-z", "--cached"]
    : ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  return zsplit(git(root, args)).filter((p) => {
    const full = join(root, p);
    return existsSync(full) && statSync(full).isFile();
  });
}

/** Files whose comments are scanned, and the comment syntax they use. */
function commentStyle(path: string): "slash" | "hash" | null {
  if (/\.(ts|tsx|js|mjs|cjs|c|h|cpp|css)$/.test(path)) return "slash";
  if (/\.(ya?ml|sh|toml)$|(^|\/)(Dockerfile|Makefile|CMakeLists\.txt)$/.test(path)) return "hash";
  return null;
}

/**
 * The comment text of each line of a source file, everything else blanked. String literals are
 * removed first so that a URL or a path inside a string is never mistaken for a comment.
 */
export function commentLines(text: string, style: "slash" | "hash"): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of text.split("\n")) {
    if (style === "hash") {
      const noStrings = raw.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (m) => " ".repeat(m.length));
      const i = noStrings.indexOf("#");
      out.push(i === -1 ? "" : raw.slice(i));
      continue;
    }
    let line = "";
    let i = 0;
    while (i < raw.length) {
      if (inBlock) {
        const end = raw.indexOf("*/", i);
        if (end === -1) {
          line += raw.slice(i);
          i = raw.length;
        } else {
          line += raw.slice(i, end);
          i = end + 2;
          inBlock = false;
        }
        continue;
      }
      const c = raw[i];
      if (c === '"' || c === "'" || c === "`") {
        let j = i + 1;
        while (j < raw.length && raw[j] !== c) j += raw[j] === "\\" ? 2 : 1;
        i = j + 1;
        continue;
      }
      if (c === "/" && raw[i + 1] === "/") {
        line += raw.slice(i + 2);
        break;
      }
      if (c === "/" && raw[i + 1] === "*") {
        inBlock = true;
        i += 2;
        continue;
      }
      i++;
    }
    out.push(line);
  }
  return out;
}

/** Lines to scan for references: prose for Markdown, comments for code, nothing otherwise. */
function scanLines(root: string, file: string): string[] | null {
  if (TEST_PATH.test(file)) return null;
  const text = readFileSync(join(root, file), "utf8");
  if (file.endsWith(".md")) return maskCode(text).split("\n");
  const style = commentStyle(file);
  return style ? commentLines(text, style) : null;
}

function anchorCache() {
  const cache = new Map<string, Set<string> | null>();
  return (root: string, path: string): Set<string> | null => {
    if (!cache.has(path)) {
      const full = join(root, path);
      cache.set(path, existsSync(full) && statSync(full).isFile() ? anchors(readFileSync(full, "utf8")) : null);
    }
    return cache.get(path) ?? null;
  };
}

/** Relative links in Markdown, and docs/<file>.md#<anchor> references in code, must resolve. */
/**
 * Existence checked against the git tree listing, not the file system, so a link whose case
 * differs from the file (`Plan.md`) fails on a case-insensitive file system too, as it would on
 * Linux in CI.
 */
function treeIndex(files: string[]): (path: string) => boolean {
  const known = new Set(files);
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) known.add(parts.slice(0, i).join("/"));
  }
  return (path) => known.has(path.replace(/\/+$/, "")) || path === "." || path === "";
}

export function checkLinks(root: string, files: string[]): string[] {
  const failures: string[] = [];
  const getAnchors = anchorCache();
  const exists = treeIndex(files);
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    const md = readFileSync(join(root, file), "utf8");
    for (const link of extractLinks(md)) {
      if (isExternal(link.target)) continue;
      const [rawPath, anchor] = splitTarget(link.target);
      const target =
        rawPath === "" ? file : rawPath.startsWith("/") ? rawPath.slice(1) : normalize(join(dirname(file), rawPath));
      if (!exists(target)) {
        failures.push(`✗ ${file}:${link.line}: broken link to ${link.target} (no such file) [links]`);
        continue;
      }
      if (anchor !== undefined && target.endsWith(".md")) {
        let decoded: string;
        try {
          decoded = decodeURIComponent(anchor);
        } catch {
          failures.push(`✗ ${file}:${link.line}: broken link to ${link.target} (malformed anchor) [links]`);
          continue;
        }
        const set = getAnchors(root, target);
        if (set && !set.has(decoded)) {
          failures.push(
            `✗ ${file}:${link.line}: broken link to ${link.target} (no heading with that anchor in ${target}) [links]`,
          );
        }
      }
    }
  }
  for (const file of files) {
    if (file.endsWith(".md")) continue;
    const lines = scanLines(root, file);
    if (!lines) continue;
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/(?<![\w/.-])docs\/[\w./-]+?\.md(?:#([\w-]+))?/g)) {
        const path = m[0].split("#")[0];
        if (!exists(path)) {
          failures.push(`✗ ${file}:${i + 1}: reference to ${m[0]} (no such file) [links]`);
        } else if (m[1] !== undefined && !getAnchors(root, path)?.has(m[1])) {
          failures.push(`✗ ${file}:${i + 1}: reference to ${m[0]} (no heading with that anchor) [links]`);
        }
      }
    });
  }
  return failures;
}

function splitTarget(target: string): [string, string | undefined] {
  const i = target.indexOf("#");
  return i === -1 ? [target, undefined] : [target.slice(0, i), target.slice(i + 1)];
}

/** Decisions and other documents are linked by heading anchor, never by line number. */
export function checkLineLinks(root: string, files: string[]): string[] {
  const failures: string[] = [];
  for (const file of files) {
    const lines = scanLines(root, file);
    if (!lines) continue;
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/[\w./-]+\.md(?::\d+|#L\d+)\b/g)) {
        failures.push(`✗ ${file}:${i + 1}: ${m[0]} links by line number; link the heading anchor instead [line-links]`);
      }
    });
  }
  return failures;
}

/** IDs defined in docs/plan.md: R<n>, U<n>, KTD<n>, AE<n>, Q<n>. */
export function planIds(planMd: string): Set<string> {
  const ids = new Set<string>();
  for (const line of planMd.split("\n")) {
    const unit = /^### (U\d+)\. /.exec(line);
    if (unit) ids.add(unit[1]);
    const item = /^- (R\d+|KTD\d+|AE\d+|Q\d+)[. (]/.exec(line);
    if (item) ids.add(item[1]);
  }
  return ids;
}

/** Citations such as "plan KTD9" or "plan U12" must name an ID that docs/plan.md defines. */
export function checkPlanCitations(root: string, files: string[]): string[] {
  const failures: string[] = [];
  const planPath = join(root, "docs/plan.md");
  const ids = existsSync(planPath) ? planIds(readFileSync(planPath, "utf8")) : new Set<string>();
  for (const file of files) {
    if (file === "docs/plan.md") continue;
    const lines = scanLines(root, file);
    if (!lines) continue;
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/\b[Pp]lan (R|U|KTD|AE|Q)(\d+)\b/g)) {
        const id = `${m[1]}${m[2]}`;
        if (!ids.has(id))
          failures.push(`✗ ${file}:${i + 1}: cites plan ${id}, which docs/plan.md does not define [plan-refs]`);
      }
    });
  }
  return failures;
}

/** Parse the ownership-map table of docs/features/README.md. */
export function parseOwnershipTable(md: string): { id: string; src: string; doc: string; message: string }[] {
  const rows: { id: string; src: string; doc: string; message: string }[] = [];
  const lines = md.split("\n");
  const start = lines.findIndex((l) => /^##\s+Ownership map\s*$/.test(l));
  if (start === -1) return rows;
  for (let i = start + 1; i < lines.length && !/^#{1,6}\s/.test(lines[i]); i++) {
    const line = lines[i].trim();
    if (!line.startsWith("|") || /^\|\s*-/.test(line) || /^\|\s*#\s*\|/.test(line)) continue;
    const cells = splitRow(line);
    if (cells.length !== 4) continue;
    rows.push({ id: cells[0], src: unCode(cells[1]), doc: unCode(cells[2]), message: cells[3] });
  }
  return rows;
}

function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  const body = line.replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && body[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (body[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += body[i];
  }
  cells.push(cur.trim());
  return cells;
}

function unCode(cell: string): string {
  const m = /^`(.*)`$/.exec(cell);
  return m ? m[1] : cell;
}

/** The table in docs/features/README.md must match RULES rule for rule. */
export function checkOwnershipTable(root: string, rules: Rule[] = RULES): string[] {
  const path = join(root, "docs/features/README.md");
  if (!existsSync(path)) return ["✗ docs/features/README.md is missing, so the ownership map cannot be checked [map]"];
  const rows = parseOwnershipTable(readFileSync(path, "utf8"));
  const failures: string[] = [];
  for (const [what, ids] of [
    ["RULES", rules.map((r) => r.id)],
    ["docs/features/README.md", rows.map((r) => r.id)],
  ] as const) {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) failures.push(`✗ ownership map: rule ${id} appears more than once in ${what} [map]`);
      seen.add(id);
    }
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const rule of rules) {
    const row = byId.get(rule.id);
    if (!row) {
      failures.push(`✗ ownership map: rule ${rule.id} is in RULES but missing from docs/features/README.md [map]`);
      continue;
    }
    for (const [field, want, got] of [
      ["source regex", rule.src.source, row.src],
      ["doc regex", rule.doc.source, row.doc],
      ["message", rule.message, row.message],
    ] as const) {
      if (want !== got)
        failures.push(
          `✗ ownership map: rule ${rule.id} ${field} differs: RULES has \`${want}\`, docs/features/README.md has \`${got}\` [map]`,
        );
    }
  }
  for (const row of rows) {
    if (!rules.some((r) => r.id === row.id))
      failures.push(`✗ ownership map: rule ${row.id} is in docs/features/README.md but not in RULES [map]`);
  }
  return failures;
}

/**
 * Every top-level list item of docs/invariants.md is `- **<N>.** <rule>` (or struck through),
 * numbers are unique, and a rule that still holds names at least one existing test on the
 * indented lines below it. Indented lines may also hold detail; only top-level items are counted.
 */
export function checkInvariants(root: string, files: string[]): string[] {
  const path = join(root, "docs/invariants.md");
  if (!existsSync(path)) return [];
  const exists = treeIndex(files);
  const failures: string[] = [];
  const seen = new Map<number, number>();
  const rawLines = readFileSync(path, "utf8").split("\n");
  const lines = maskCode(rawLines.join("\n")).split("\n");
  // True while the lines belong to the block an invariant started (no blank line or paragraph since).
  let inInvariant = false;
  lines.forEach((line, i) => {
    // Blank is decided on the raw text: a test line is a code span, which masking leaves blank.
    if (rawLines[i].trim() === "" || /^\S/.test(line)) inInvariant = /^- (?:~~)?\*\*\d+\.\*\* /.test(line);
    // An indented invariant, a list item indented by one space (still top-level in CommonMark),
    // or an indented list item that no invariant above it owns, is a top-level item in disguise.
    // Two or three spaces directly under an invariant nest the item there as detail.
    const indentedItem = /^ {1,3}([-*+]|\d+[.)])\s/.test(line);
    if (
      /^ {1,3}- (?:~~)?\*\*\d+\.\*\* /.test(line) ||
      /^ ([-*+]|\d+[.)])\s/.test(line) ||
      (indentedItem && !inInvariant)
    ) {
      failures.push(
        `✗ docs/invariants.md:${i + 1}: an invariant must start in column 0, this one is indented [invariants]`,
      );
      return;
    }
    if (!/^([-*+]|\d+[.)])\s/.test(line)) return;
    const m = /^- (?:~~)?\*\*(\d+)\.\*\* /.exec(line);
    if (!m) {
      failures.push(`✗ docs/invariants.md:${i + 1}: list item is not of the form "- **<N>.** <rule>" [invariants]`);
      return;
    }
    const n = Number(m[1]);
    if (seen.has(n))
      failures.push(
        `✗ docs/invariants.md:${i + 1}: invariant ${n} is already used on line ${seen.get(n)} [invariants]`,
      );
    else seen.set(n, i + 1);
    if (line.startsWith("- ~~")) return;
    let tests = 0;
    for (let j = i + 1; j < rawLines.length && /^\s{2,}\S/.test(rawLines[j]); j++) {
      for (const t of rawLines[j].matchAll(/`([^`:]+)::[^`]+`/g)) {
        tests++;
        if (!exists(t[1]))
          failures.push(`✗ docs/invariants.md:${j + 1}: test file ${t[1]} does not exist [invariants]`);
      }
    }
    if (tests === 0)
      failures.push(
        `✗ docs/invariants.md:${i + 1}: invariant ${n} names no test (\`path::test name\` on an indented line) [invariants]`,
      );
  });
  return failures;
}

/**
 * All integrity checks, on the whole tree. `trackedOnly` leaves out untracked files, for the test
 * that checks the committed tree of this repository.
 */
export function integrityChecks(root: string, opts: { trackedOnly?: boolean } = {}): string[] {
  const files = treeFiles(root, opts.trackedOnly);
  return [
    ...checkLinks(root, files),
    ...checkLineLinks(root, files),
    ...checkPlanCitations(root, files),
    ...checkIndex(root).map((e) => `✗ ${e} [decisions-index]`),
    ...checkOwnershipTable(root),
    ...checkInvariants(root, files),
  ];
}

// ---------------------------------------------------------------------------------------------

export interface Options {
  base?: string;
  verbose: boolean;
}

export function parseArgs(argv: string[]): Options {
  const opts: Options = { verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-v" || a === "--verbose") opts.verbose = true;
    else if (a === "--base") {
      if (!argv[i + 1]) throw new UsageError("--base needs a ref");
      opts.base = argv[++i];
    } else if (a.startsWith("--base=")) opts.base = a.slice("--base=".length);
    else throw new UsageError(`unknown argument: ${a}`);
  }
  return opts;
}

const FOOTER = [
  "",
  'What to update: the "Documentation contract" table in AGENTS.md.',
  "How to write it: docs/guides/documentation.md.",
  "Work in progress only: SKIP_DOCS_CHECK=1 skips this check locally (ignored in CI).",
].join("\n");

export function run(argv: string[], cwd: string = process.cwd()): number {
  let opts: Options;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`docs-check: ${(e as Error).message}\nusage: node scripts/check-docs.ts [--base REF] [-v]`);
    return 2;
  }
  if (process.env.SKIP_DOCS_CHECK === "1") {
    if (process.env.CI) {
      console.log("docs-check: SKIP_DOCS_CHECK is ignored because CI is set");
    } else {
      console.log("docs-check: skipped (SKIP_DOCS_CHECK=1)");
      return 0;
    }
  }
  let root: string;
  let base: { ref: string; mergeBase: string };
  try {
    root = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
    base = resolveBase(root, opts.base);
  } catch (e) {
    console.error(`docs-check: ${e instanceof UsageError ? e.message : "not inside a git repository"}`);
    return 2;
  }
  const change = changedFiles(root, base.mergeBase);
  const filtered = filterSources(change.all, (p) =>
    git(root, ["diff", "-U0", "--no-renames", base.mergeBase, "--", p]),
  );
  if (opts.verbose) {
    console.log(`docs-check: changed files since ${base.ref} (${base.mergeBase.slice(0, 12)}):`);
    for (const p of change.all) {
      const why = filtered.removed.get(p);
      console.log(why ? `  - ${p}  (filtered: ${why})` : `  ${p}`);
    }
  }
  const failures = [...filtered.failures, ...evaluateRules(filtered.sources, change), ...integrityChecks(root)];
  if (failures.length > 0) {
    for (const f of failures) console.log(f);
    console.log(FOOTER);
    return 1;
  }
  console.log(
    `docs-check: ${change.all.length} changed files since ${base.ref} (${base.mergeBase.slice(0, 12)}), each with the documentation it needs`,
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = run(process.argv.slice(2));
}
