/**
 * release-version: set the repository's version for a release, or recognize a commit range that does nothing else.
 *
 * The repository has one version (plan KTD21), written in every package.json and in the image tag of the reference
 * docker-compose.yml. `.github/workflows/prepare-release.yml` runs `bump` with the version the owner enters and
 * opens a pull request with the result; after the merge, `.github/workflows/release.yml` runs `classify` on the push
 * and releases only when the push is exactly such a bump. Described in docs/guides/development.md#releases.
 *
 * Usage:
 *   node scripts/release-version.ts current           print the version every file holds
 *   node scripts/release-version.ts bump VERSION      write VERSION (MAJOR.MINOR.PATCH, greater) into every file
 *   node scripts/release-version.ts classify BASE [HEAD]
 *       print `version=<VERSION>` when BASE..HEAD (default HEAD) changes exactly the version files and nothing but
 *       an increase of their version, else `version=`; also appended to $GITHUB_OUTPUT when it is set
 *
 * Exit codes: 0 done, 1 the files disagree or the version is not allowed (message on stderr), 2 usage error.
 *
 * Only `node:` built-ins are used, so this runs with a plain Node 24 and no install.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Every file that holds the version, relative to the repository root. */
export const VERSION_FILES = [
  "package.json",
  "packages/cli/package.json",
  "packages/server/package.json",
  "packages/shared/package.json",
  "packages/web/package.json",
  "docker-compose.yml",
] as const;

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** The top-level `"version"` line of a package.json (two spaces of indentation). */
const PACKAGE_LINE = /^( {2}"version": ")([^"\n]*)(",?)$/gm;
/** The image line of docker-compose.yml: `image: ${BOARDYARD_IMAGE:-ghcr.io/<owner>/boardyard:<version>}`. */
const COMPOSE_LINE = /^(\s*image:\s*\$\{BOARDYARD_IMAGE:-[^}\s]+\/boardyard:)([^}\s]*)(\}\s*)$/gm;

export class ReleaseVersionError extends Error {}

/** MAJOR, MINOR and PATCH of `version`; throws when it is not a plain MAJOR.MINOR.PATCH. */
export function parseVersion(version: string): [number, number, number] {
  const match = VERSION.exec(version);
  if (!match) {
    throw new ReleaseVersionError(
      `"${version}" is not a version: use MAJOR.MINOR.PATCH, without a v and without leading zeros`,
    );
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function greater(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

function lineOf(name: string): RegExp {
  return name === "docker-compose.yml" ? COMPOSE_LINE : PACKAGE_LINE;
}

/** The version in one file's content; throws unless the file has exactly one version line. */
function versionIn(name: string, content: string): string {
  const matches = [...content.matchAll(lineOf(name))];
  if (matches.length !== 1) throw new ReleaseVersionError(`${name}: expected exactly one version line`);
  return matches[0][2];
}

/** The one version all files hold; throws when they disagree or it is not MAJOR.MINOR.PATCH. */
export function versionOf(files: Record<string, string>): string {
  const found = VERSION_FILES.map((name) => [name, versionIn(name, files[name])] as const);
  const version = found[0][1];
  const others = found.filter(([, v]) => v !== version);
  if (others.length > 0) {
    throw new ReleaseVersionError(
      `the version files disagree: ${found.map(([name, v]) => `${name} has ${v}`).join(", ")}`,
    );
  }
  parseVersion(version);
  return version;
}

/** The files with `version` written into them; throws unless it is greater than the version they hold. */
export function bumped(files: Record<string, string>, version: string): Record<string, string> {
  const current = versionOf(files);
  if (!greater(parseVersion(version), parseVersion(current))) {
    throw new ReleaseVersionError(`${version} is not greater than the current version ${current}`);
  }
  const result: Record<string, string> = {};
  for (const name of VERSION_FILES) {
    result[name] = files[name].replace(lineOf(name), (_line, head, _old, tail) => `${head}${version}${tail}`);
  }
  return result;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * The version BASE..HEAD releases, or null when the range does anything but raise the version: it must change
 * exactly the version files, keep them regular files, and leave them equal to `bumped` of their old content.
 * The whole content is compared, not commit messages, branch names or labels.
 */
export function classify(root: string, base: string, head = "HEAD"): string | null {
  const changed = new Set(git(root, ["diff", "--name-only", "--no-renames", base, head]).split("\n").filter(Boolean));
  if (changed.size !== VERSION_FILES.length || !VERSION_FILES.every((name) => changed.has(name))) return null;
  for (const name of VERSION_FILES) {
    const before = git(root, ["ls-tree", base, "--", name]).split(/\s+/);
    const after = git(root, ["ls-tree", head, "--", name]).split(/\s+/);
    if (before[0] !== "100644" || before[1] !== "blob" || after[0] !== before[0] || after[1] !== before[1]) {
      return null;
    }
  }
  const read = (ref: string) =>
    Object.fromEntries(VERSION_FILES.map((name) => [name, git(root, ["show", `${ref}:${name}`])]));
  const before = read(base);
  const after = read(head);
  try {
    const version = versionOf(after);
    const expected = bumped(before, version);
    return VERSION_FILES.every((name) => expected[name] === after[name]) ? version : null;
  } catch (error) {
    if (error instanceof ReleaseVersionError) return null;
    throw error;
  }
}

function readFiles(root: string): Record<string, string> {
  return Object.fromEntries(VERSION_FILES.map((name) => [name, readFileSync(`${root}/${name}`, "utf8")]));
}

export function main(argv: string[], root: string): number {
  const [command, ...args] = argv;
  try {
    if (command === "current" && args.length === 0) {
      console.log(versionOf(readFiles(root)));
      return 0;
    }
    if (command === "bump" && args.length === 1) {
      // Every file is checked before any is written.
      const updated = bumped(readFiles(root), args[0]);
      for (const name of VERSION_FILES) writeFileSync(`${root}/${name}`, updated[name]);
      console.log(`release-version: set ${args[0]} in ${VERSION_FILES.join(", ")}`);
      return 0;
    }
    if (command === "classify" && (args.length === 1 || args.length === 2)) {
      const version = classify(root, args[0], args[1]);
      const output = `version=${version ?? ""}\n`;
      process.stdout.write(output);
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
      return 0;
    }
  } catch (error) {
    if (!(error instanceof ReleaseVersionError)) throw error;
    console.error(`release-version: ${error.message}`);
    return 1;
  }
  console.error("usage: release-version.ts current | bump VERSION | classify BASE [HEAD]");
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  process.exitCode = main(process.argv.slice(2), root);
}
