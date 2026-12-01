# Testing guide

For anyone running or writing tests in boardyard: how to run each suite and what each test file needs.

There are the unit tests of `packages/shared`, the database, lease engine, device layer, API, auth, admin CLI and heartbeat parser tests of `packages/server`, the QEMU smoke test of the idle firmware, the esp32sim acceptance tests, and the tests of the repository tooling in `scripts/`. The hardware checklist is tracked in [the plan](../plan.md).

## Packages

Run with `pnpm test` (`vitest run`, after `pnpm install`). Vitest 5 runs one project per directory in `packages/`, as listed in `test.projects` of the root `vitest.config.ts`, and picks up `*.test.*` and `*.spec.*` files in each. `packages/shared` has tests, listed in [the API technical document](../features/api-technical.md#tests), and so does `packages/server`, listed in the technical documents of [the server](../features/server-technical.md#tests), [the leases](../features/leases-technical.md#tests), [boards and slots](../features/boards-technical.md#tests), [the API](../features/api-technical.md#tests), [authentication](../features/auth-technical.md#tests), [the admin CLI](../features/admin-cli-technical.md#tests) and [cleanup](../features/cleanup-technical.md#tests); `passWithNoTests` keeps the packages without tests from failing the run. The server's database and lease engine tests create SQLite files in temporary directories under the OS temp directory and remove them after each test; the lease engine tests run on `FakeClock` (`src/clock.ts`), so no test waits for real time except the one check of `systemClock`. The device layer tests read sysfs trees from `packages/server/test/fixtures/sysfs-uh720/` (written by hand) and `packages/server/test/fixtures/sysfs-uh720-captured/` (captured on a Linux laptop) (the Linux source on a copy in a temporary directory, with a fake `udevadm`), so they run on macOS as well as Linux; `packages/server/test/fixtures/capture-sysfs.sh` copies such a tree from a real host, and the fixture's `README.md` says how. The tests that start a real server (`test/helpers.ts`) listen on `127.0.0.1` and a free port, put the admin socket in the temporary data directory, and run `node src/main.ts` as a child process for the startup refusals; a Unix socket path must stay under about 104 characters, which the OS temp directory does on macOS and Linux. CI runs it in the `Test` step of `.github/workflows/ci.yml`. A package that needs its own settings (for example a browser environment for the web UI) adds a `vitest.config.ts` in its directory.

## Idle firmware

`firmware/idle/build.sh` runs `firmware/idle/test/qemu_smoke.py` after it builds the images, inside the ESP-IDF container, so it needs Docker and nothing else; `IDLE_SKIP_QEMU=1` skips it. It boots the esp32, esp32c3 and esp32s3 images in Espressif's QEMU and checks the heartbeat, `ping` and `identify` on UART0. What it covers and what it cannot is in [the cleanup technical document](../features/cleanup-technical.md#tests). CI runs it in the `firmware` job of `.github/workflows/ci.yml`, only when the images are not in the cache.

## Simulated boards

Run `pnpm test:e2e` with the native simulator, ROM ELFs, esptool and idle images installed. Use `SIM_CHIP=esp32s3 pnpm test:e2e` for the PR configuration. See the [simulator test setup](../features/sim-boards-technical.md).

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
