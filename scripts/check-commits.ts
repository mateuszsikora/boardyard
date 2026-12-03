/**
 * commits-check: enforce the Conventional Commits rules of CONTRIBUTING.md#commits on a branch, and reject
 * agent attribution (CONTRIBUTING.md#attribution).
 *
 * Commit subjects are the history of main, and each GitHub Release lists the pull requests merged since the
 * previous one (docs/guides/development.md#releases). A pull request
 * is squash-merged: with one commit, that commit lands on main unchanged and the pull request title is
 * not used; with several, the title becomes the subject. So every commit subject and the title matter.
 *
 * Usage:
 *   node scripts/check-commits.ts [--base REF] [--head REF] [--title TITLE]
 *
 *   --base REF     check the commits in REF..HEAD (default: origin/main, else main)
 *   --head REF     the branch tip to check (default: HEAD)
 *   --title TITLE  also check a pull request title against the commits
 *
 * Exit codes:
 *   0  every commit subject (and the title, if given) follows the rules
 *   1  at least one subject, message or the title breaks a rule, agent attribution included
 *      (each problem is printed)
 *   2  usage error, or no base could be found
 *
 * Only `node:` built-ins are used, so this runs with a plain Node 24 and no install.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const TYPES = ["feat", "fix", "perf", "refactor", "docs", "test", "build", "ci", "chore", "revert"];
export const SCOPES = ["server", "cli", "web", "shared", "firmware", "e2e"];
/** A subject, prefix included. */
export const MAX_SUBJECT = 72;
/** A pull request title with several commits: GitHub appends ` (#N)` to the squash subject. */
export const MAX_SQUASH_TITLE = 66;

const HEADER = /^(?<type>[^\s(:!]+)(?:\((?<scope>[^()]*)\))?(?<breaking>!)?: (?<subject>.*)$/;
const UNFINISHED = /^(fixup!|squash!|amend!|wip\b)/i;

/**
 * Agent attribution (CONTRIBUTING.md#attribution): a `Co-Authored-By:` trailer whose value contains one of
 * AGENT_EMAILS or AGENT_NAMES, and a line starting with `Generated with` that contains one of AGENT_NAMES,
 * all case-insensitively. An entry matches anywhere but must not be followed by a lowercase ASCII
 * letter, so `ChatGPT`, `GPT-5`, `ClaudeBot` and `github-copilot[bot]` match while `gptimer` (an ESP-IDF
 * driver) does not.
 */
export const AGENT_EMAILS = ["noreply@anthropic.com"];
export const AGENT_NAMES = ["Claude", "Codex", "Copilot", "Cursor", "GPT", "Gemini"];
const CO_AUTHOR = /^\s*co-authored-by:(?<value>.*)$/i;
/** `Generated with` at the start of a line, in any case, after optional non-letters (an emoji, a list marker). */
const GENERATED = /^\P{L}*generated with\b/iu;

const anyOf = (needles: string[]) =>
  new RegExp(`(?i:${needles.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![a-z])`);
const AGENT_IN_TRAILER = anyOf([...AGENT_EMAILS, ...AGENT_NAMES]);
const AGENT_IN_LINE = anyOf(AGENT_NAMES);

export interface Commit {
  sha: string;
  parents: number;
  message: string;
}

class UsageError extends Error {}

/** Problems with one commit subject or pull request title; empty when it follows the rules. */
export function checkHeader(header: string, maxLength: number = MAX_SUBJECT): string[] {
  if (UNFINISHED.test(header)) return ["a fixup!, squash!, amend! or wip commit: squash or reword it before review"];
  const m = HEADER.exec(header);
  if (!m?.groups) return ['not in the form "<type>(<scope>): <subject>" or "<type>: <subject>"'];
  const { type = "", scope, subject = "" } = m.groups;
  const problems: string[] = [];
  if (!TYPES.includes(type)) problems.push(`unknown type "${type}" (use one of ${TYPES.join(", ")})`);
  if (scope !== undefined && !SCOPES.includes(scope)) {
    problems.push(`unknown scope "${scope}" (use one of ${SCOPES.join(", ")}, or none)`);
  }
  if (subject.trim() === "") problems.push("the subject is empty");
  else {
    if (/^\s/.test(subject)) problems.push("exactly one space must follow the colon");
    if (/\s$/.test(subject)) problems.push("the subject must not end with whitespace");
    if (/^[A-Z]/.test(subject)) problems.push('the subject must start with a lowercase word, such as the verb "add"');
    if (/\.$/.test(subject)) problems.push("the subject must not end with a full stop");
    if (/\(U\d+\)/.test(subject)) problems.push("the subject must not name a unit ID: it belongs to the issue title");
  }
  if (header.length > maxLength) problems.push(`${header.length} characters, at most ${maxLength} allowed`);
  return problems;
}

const FOOTER_TOKEN = /^(BREAKING[ -]CHANGE|[A-Za-z][\w-]*)(: | #)/;

/**
 * The lines of the footer: the trailing paragraphs of the body that start with a token such as
 * `Closes #9`, `Co-Authored-By: …` or `BREAKING CHANGE: …`. A footer value may wrap onto further lines.
 */
export function footerLines(message: string): string[] {
  const body = message.split("\n").slice(1).join("\n").trim();
  if (body === "") return [];
  const footer: string[] = [];
  for (const paragraph of body.split(/\n\s*\n/).reverse()) {
    if (!FOOTER_TOKEN.test(paragraph)) break;
    footer.unshift(...paragraph.split("\n"));
  }
  return footer;
}

/** Whether a line of a commit message is a `Co-Authored-By:` trailer naming an AI agent or its model. */
export function isAgentTrailer(line: string): boolean {
  const value = CO_AUTHOR.exec(line)?.groups?.value;
  return value !== undefined && AGENT_IN_TRAILER.test(value);
}

/** Whether a line of a commit message is a "Generated with" line naming an AI agent. */
export function isGeneratedLine(line: string): boolean {
  return GENERATED.test(line) && AGENT_IN_LINE.test(line);
}

/**
 * Problems with a whole commit message: its subject, the blank line after it, breaking-change markers, and
 * agent attribution (one problem per offending line).
 */
export function checkMessage(message: string): string[] {
  const lines = message.replace(/\n+$/, "").split("\n");
  const header = lines[0] ?? "";
  const problems = checkHeader(header);
  if (lines.length > 1 && lines[1]?.trim() !== "")
    problems.push("a blank line must separate the subject from the body");
  const breaking = HEADER.exec(header)?.groups?.breaking === "!";
  const footer = footerLines(message).some((l) => /^BREAKING[ -]CHANGE: /.test(l));
  if (breaking && !footer) problems.push('a breaking change ("!") needs a "BREAKING CHANGE: " footer');
  if (footer && !breaking) problems.push('a "BREAKING CHANGE: " footer needs "!" after the type or scope');
  for (const line of lines.slice(1)) {
    if (isAgentTrailer(line)) {
      problems.push(`an agent attribution trailer is not allowed (CONTRIBUTING.md#attribution): "${line.trim()}"`);
    } else if (isGeneratedLine(line)) {
      problems.push(`a "Generated with" line is not allowed (CONTRIBUTING.md#attribution): "${line.trim()}"`);
    }
  }
  return problems;
}

/** Problems with a pull request title, given every commit on the branch (merge commits included). */
export function checkTitle(title: string, commits: Commit[]): string[] {
  const problems = checkHeader(title, commits.length > 1 ? MAX_SQUASH_TITLE : MAX_SUBJECT);
  const only = commits.length === 1 ? commits[0] : undefined;
  if (only) {
    const subject = only.message.split("\n")[0] ?? "";
    if (title !== subject) {
      problems.push(`with one commit the squash merge uses its subject, so the title must equal it: "${subject}"`);
    }
  }
  return problems;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function hasCommit(root: string, ref: string): boolean {
  try {
    git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export function resolveBase(root: string, base?: string): string {
  const candidates = base ? [base] : ["origin/main", "main"];
  const found = candidates.find((ref) => hasCommit(root, ref));
  if (found) return found;
  throw new UsageError(
    base ? `base ref "${base}" not found` : "no base found: neither origin/main nor main exists (pass --base REF)",
  );
}

/** The commits in base..head, oldest first. */
export function listCommits(root: string, base: string, head: string): Commit[] {
  const out = git(root, ["log", "--reverse", "--format=%H%x00%P%x00%B%x1e", `${base}..${head}`]);
  return out
    .split("\x1e")
    .map((r) => r.replace(/^\n/, ""))
    .filter((r) => r !== "")
    .map((r) => {
      const [sha = "", parents = "", message = ""] = r.split("\x00");
      return { sha, parents: parents.split(" ").filter(Boolean).length, message };
    });
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function run(argv: string[], cwd: string = process.cwd()): number {
  let root: string;
  let base: string;
  let head: string;
  let title: string | undefined;
  try {
    const { values } = parseArgs({
      args: argv,
      options: { base: { type: "string" }, head: { type: "string" }, title: { type: "string" } },
      strict: true,
      allowPositionals: false,
    });
    try {
      root = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
    } catch {
      throw new UsageError("not inside a git repository");
    }
    base = resolveBase(root, values.base);
    head = values.head ?? "HEAD";
    if (!hasCommit(root, head)) throw new UsageError(`head ref "${head}" not found`);
    title = values.title;
  } catch (e) {
    console.error(`commits-check: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }

  const commits = listCommits(root, base, head);
  const failures: string[] = [];
  for (const c of commits) {
    if (c.parents > 1) continue;
    const subject = c.message.split("\n")[0] ?? "";
    for (const p of checkMessage(c.message)) failures.push(`✗ ${c.sha.slice(0, 12)} "${subject}": ${p}`);
  }
  if (title !== undefined) {
    for (const p of checkTitle(title, commits)) failures.push(`✗ title "${title}": ${p}`);
  }

  const merges = commits.filter((c) => c.parents > 1).length;
  const checked = `${plural(commits.length - merges, "commit")} since ${base}${merges ? ` (${plural(merges, "merge commit")} skipped)` : ""}`;
  if (failures.length > 0) {
    for (const f of failures) console.log(f);
    console.log(
      "commits-check: the rules are in CONTRIBUTING.md#commits, CONTRIBUTING.md#pull-requests and CONTRIBUTING.md#attribution",
    );
    return 1;
  }
  const verb = commits.length - merges === 1 && title === undefined ? "follows" : "follow";
  console.log(`commits-check: ${checked}${title !== undefined ? " and the title" : ""} ${verb} the commit rules`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = run(process.argv.slice(2));
}
