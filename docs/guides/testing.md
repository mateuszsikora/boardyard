# Testing guide

For anyone running or writing tests in boardyard: how to run each suite and what each test file needs.

Today there are the unit tests of `packages/shared`, the database and lease engine tests of `packages/server`, and the tests of the repository tooling in `scripts/`. The other test layers for the product (unit tests on fakes, end-to-end tests against esp32sim, the hardware checklist) are described in plan KTD15 and arrive with the implementation units of [the plan](../plan.md).

## Packages

Run with `pnpm test` (`vitest run`, after `pnpm install`). Vitest 5 runs one project per directory in `packages/`, as listed in `test.projects` of the root `vitest.config.ts`, and picks up `*.test.*` and `*.spec.*` files in each. `packages/shared` has tests, listed in [the API technical document](../features/api-technical.md#tests), and so does `packages/server`, listed in [the server technical document](../features/server-technical.md#tests) and [the leases technical document](../features/leases-technical.md#tests); `passWithNoTests` keeps the packages without tests from failing the run. The server's database and lease engine tests create SQLite files in temporary directories under the OS temp directory and remove them after each test; the lease engine tests run on `FakeClock` (`src/clock.ts`), so no test waits for real time except the one check of `systemClock`. CI runs it in the `Test` step of `.github/workflows/ci.yml`. A package that needs its own settings (for example a browser environment for the web UI) adds a `vitest.config.ts` in its directory.

## Repository tooling

Run with `pnpm test:docs` or `node --test "scripts/test/**/*.test.ts"`. They use Node's built-in test runner (`node:test`) and need Node 24 and git on `PATH`; nothing is installed. Vitest does not run them.

| Test file | What it covers |
|---|---|
| `scripts/test/check-docs.test.ts` | `scripts/check-docs.ts` end to end: each test builds a temporary git repository under the OS temp directory, copies this repository's `docs/`, `AGENTS.md`, `CONTRIBUTING.md` and `.github/pull_request_template.md` into its first commit, with a stub of every test file `docs/invariants.md` names, makes a change, and runs the script. Covers owned paths with and without documentation, test-only changes, staged, unstaged and untracked files, deletions and renames, version-only bumps, base resolution (`--base`, `origin/main` before `main`, no base), carve-outs, the catch-all rule, the local-only skip, and a failing fixture for each integrity check. One test runs the integrity checks on this repository's tracked files (untracked notes in a working copy do not affect it), and one checks that every source path named in `docs/plan.md` is owned by exactly one rule other than the catch-all. |
| `scripts/test/check-commits.test.ts` | `scripts/check-commits.ts`: the subject rules for every type, scope and breaking marker, malformed headers, unknown types and scopes, case, full stop, unit IDs, whitespace, the 72-character limit with its prefix, unfinished (`fixup!`, `squash!`, `amend!`, `wip`) commits, the blank line before the body, the `!` and `BREAKING CHANGE:` pairing, and the title rules (equal to the only commit's subject, at most 66 characters with several commits). End to end on a temporary git repository: an empty branch, good commits with a merge commit skipped, failures printed per commit and for the title, `--head`, and exit 2 on a missing base, a missing head or an unknown option. |
| `scripts/test/decisions-index.test.ts` | `scripts/decisions-index.ts` on fixture directories: index generation, ATX and setext headings, running from a subdirectory, headings inside fenced code and YAML front matter, missing `Status:` lines, domains missing from `DOMAINS` or from disk, and `--check` on a stale index. |
| `scripts/test/markdown.test.ts` | `scripts/lib/markdown.ts`: GitHub anchor slugs (including code spans in headings), duplicate-heading suffixes, masking of code and HTML comments, and link extraction (footnotes are not links). |

The temporary repositories use their own git identity and an empty global git configuration, so the tests do not depend on the developer's git setup. The tests unset `CI` and `SKIP_DOCS_CHECK` for the scripts they run, except where a test sets them on purpose.

What is not covered: the GitHub Actions workflows themselves (only a pull request exercises them).
