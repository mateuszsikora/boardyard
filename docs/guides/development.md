# Development guide

For anyone setting up a working copy of boardyard to change it. It covers the toolchain, the workspace layout, the commands, CI, and releases.

The repository holds the specification, the plan, the documentation tooling, the pnpm workspace of plan U1 with its four packages, and the idle firmware. `packages/shared` holds the wire contract (plan U2), and `packages/server` the server: its database layer (plan U3), the lease engine (plan U9), the runtime, HTTP app and admin CLI (plan U4), and the idle firmware's heartbeat parser (plan U14); `packages/cli` the `by` CLI (plan U17); `packages/web` is a stub. `firmware/idle` is the ESP-IDF idle firmware (plan U14). Each later unit of [the plan](../plan.md) adds its package's code and extends this guide.

## Setup

- Node.js 24 (`engines.node` is `^24` in `package.json`; `.nvmrc` says `24` for nvm, fnm and `actions/setup-node`). `engineStrict: true` in `pnpm-workspace.yaml` makes `pnpm install` fail on another major (`ERR_PNPM_UNSUPPORTED_ENGINE`), and on a dependency whose own `engines` exclude Node 24.
- pnpm 12.23.0, pinned by `packageManager` in `package.json`. pnpm 10 or later switches to the pinned version by itself; Corepack (`corepack enable`, shipped with Node 24) works too.
- git, on `PATH`.
- Docker, only to build the idle firmware (`firmware/idle/build.sh` pulls `espressif/idf:v5.5.6`, about 9 GB).

Then, from the repository root:

```bash
pnpm install
```

The documentation scripts (`docs:*`, `test:docs`, `commits:check`) also run without an install: they use only `node:` built-ins, and Node 24 strips their types.

## Workspace

| Path | What it is |
|---|---|
| `package.json` | The workspace root: scripts, the development tools (`@biomejs/biome`, `typescript`, `vitest`, `@types/node`), `engines` and `packageManager`. |
| `pnpm-workspace.yaml` | Lists the packages (`packages/*`), sets `engineStrict: true`, and lists in `allowBuilds` which dependencies may run install scripts: none today; `esbuild: false` denies the one drizzle-kit brings, and `"@serialport/bindings-cpp": false` the one of the serial bindings, which only rebuilds the native module when no prebuilt binary fits ([the decision](../decisions/tooling.md#install-scripts-stay-off-unless-a-package-needs-one)). A new dependency with an install script fails `pnpm install` with `ERR_PNPM_IGNORED_BUILDS` until it is added there. |
| `packages/shared` | `@boardyard/shared`: the contract shared by server, CLI and UI (plan KTD1): zod schemas, error and exit codes, the operation registry. Its `package.json` exports `./src/index.ts` with no build step, and it depends on `zod` 4. What it holds is in [the API technical document](../features/api-technical.md). |
| `packages/server` | `@boardyard/server`: the server, with the `boardyard` command (`bin`: `src/main.ts`), described in [the server technical document](../features/server-technical.md). Depends on `@boardyard/shared` (`workspace:*`), `@fastify/busboy` 3.2.6 (the streaming multipart parser of flash uploads, no dependencies, [the decision](../decisions/api.md#flash-uploads-are-parsed-as-a-stream-with-fastifybusboy)), `@serialport/bindings-cpp` 13.0.1 (the native serial port layer of `serialport`, with prebuilt binaries for Linux arm64 and x64 and macOS; its install script is denied, [the decision](../decisions/server.md#serial-ports-use-serialports-native-bindings-without-its-stream)), `better-sqlite3` 13.2.0 (prebuilt binaries, no install script), `drizzle-orm` 0.45.4, `hono` 4.13.23, `@hono/zod-openapi` 1.6.3 (routes with zod schemas and the OpenAPI document), `@hono/node-server` 2.1.11 (Node's `http` server for Hono, and its WebSocket upgrades), `ws` 8.23.1 (the WebSocket server `@hono/node-server` hands upgrades to; no install script, and its optional native add-ons are not installed), and `zod` 4.6.7, the same version as `@boardyard/shared`, so `@hono/zod-openapi` reads the shared schemas with the zod they were built with; `drizzle-kit` 0.31.11, `@types/better-sqlite3` and `@types/ws` are development dependencies, and `drizzle.config.ts` configures drizzle-kit. `openapi.json` is the generated OpenAPI document, committed. |
| `packages/web` | `@boardyard/web`: the web UI. Stub. |
| `packages/cli` | `@kolektiv/boardyard`, the name it will be published under: the `by` CLI (`bin`: `src/main.ts`), described in [the CLI technical document](../features/cli-technical.md); the MCP server will join it. Depends on `@boardyard/shared` (`workspace:*`), `smol-toml` 1.9.1 (reads `~/.config/boardyard/config.toml`; no dependencies, no native code), `ws` 8.23.1 (the `WS /events` client, which sends the bearer header on Node and Bun, plan KTD18) and `zod` 4.6.7, the version of `@boardyard/shared`. Its development dependencies are `@boardyard/server` (`workspace:*`), whose server and fakes its tests run against ([the decision](../decisions/cli.md#the-cli-is-tested-against-the-real-server-with-the-fake-driver)), and `@types/ws`. |
| `firmware/idle` | The idle firmware, an ESP-IDF project outside the pnpm workspace, built by `firmware/idle/build.sh`; described in [the cleanup technical document](../features/cleanup-technical.md). Biome skips its C, CMake and Python files, which it does not know. |
| `tsconfig.base.json` | Compiler settings every project extends. |
| `tsconfig.json` | The root project: type-checks `scripts/` and `vitest.config.ts`. |
| `vitest.config.ts` | Vitest projects: one per directory in `packages/`. |
| `biome.json` | Lint and format configuration. |
| `packages/server/drizzle.config.ts` | drizzle-kit's configuration (dialect, schema file, output folder). The server's `tsconfig.json` includes it next to `src` and `test`. |
| `.editorconfig` | UTF-8, LF, two spaces, final newline, no trailing whitespace. |

Every `package.json` in the workspace starts at `"version": "0.0.0"`: the repository has one version for everything (plan KTD21). All packages are `private`. `packages/shared`, `packages/server` and `packages/cli` have a `typecheck` script, and `packages/server` also `start` (`node src/main.ts`), `db:generate` and `openapi`; the stub has no scripts.

### TypeScript

`tsconfig.base.json` targets ES2024 with `module` and `moduleResolution` set to `nodenext`, `noEmit`, `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride` and `noFallthroughCasesInSwitch`. It also limits code to what Node's type stripping runs: `erasableSyntaxOnly` (no `enum`, no `namespace`, no parameter properties), `verbatimModuleSyntax` (type-only imports say `import type`), and `allowImportingTsExtensions` (imports name the `.ts` file). Each package's `tsconfig.json` extends it and includes `src` and `test`; the web package switches to DOM types, `moduleResolution: "bundler"` and `jsx: "react-jsx"`. The root `tsconfig.json` turns `noUncheckedIndexedAccess` off for `scripts/`. Why: [the toolchain decisions](../decisions/tooling.md#strict-compiler-settings-for-packages-plain-strict-for-the-documentation-tooling).

`typescript` is version 7, the native compiler, and is used only to type-check.

A package is type-checked once it has a `typecheck` script. `tsc` fails on a project with no files ("No inputs were found in config file"), so the stub has none; `packages/shared`, `packages/server` and `packages/cli` have it, and the unit that adds a package's first source file adds `"typecheck": "tsc -p tsconfig.json"` to its `package.json` ([the decision](../decisions/tooling.md#a-package-is-type-checked-once-it-has-sources)).

### Lint and format

Biome 2.6 lints (the `recommended` preset), sorts imports and formats TypeScript, JavaScript and JSON: double quotes, semicolons, trailing commas, two spaces, lines up to 120 columns. It skips files that `.gitignore` lists, Markdown and YAML ([the decision](../decisions/tooling.md#biome-lints-and-formats-code-and-json-markdown-and-yaml-are-not-formatted)), the migrations drizzle-kit generates in `packages/server/drizzle/` ([the decision](../decisions/tooling.md#biome-skips-the-generated-migrations)), and the generated `packages/server/openapi.json`, which a test compares byte for byte with the generator's output ([the decision](../decisions/api.md#the-openapi-document-is-committed-and-checked-by-a-test)).

### Tests

`pnpm test` runs Vitest 5 over the projects in `vitest.config.ts`, one per package, with `passWithNoTests`, so packages without tests (`packages/web` today) do not fail it. `packages/cli/vitest.config.ts` puts the CLI's project in a later group (`sequence.groupOrder: 1`): its tests start servers on a fast fake clock, and run beside the server's tests they made the event-loop lag check of `packages/server/test/serial/throughput.test.ts` fail now and then. The documentation tooling has its own tests on `node:test` (`pnpm test:docs`), which Vitest does not run. Both are described in [the testing guide](testing.md).

## Commands

Run from the repository root.

| Command | What it does |
|---|---|
| `pnpm install` | Installs the workspace. CI runs `pnpm install --frozen-lockfile`, which fails when `pnpm-lock.yaml` is out of date. |
| `pnpm lint` | `biome check .`: lint rules, import order and formatting. Fails on any finding. |
| `pnpm lint:fix` | `biome check --write .`: applies the formatting, the import order and the safe lint fixes. |
| `pnpm typecheck` | `tsc -p tsconfig.json` on the root project, then `pnpm -r --if-present run typecheck` in every package that has the script (`packages/shared`, `packages/server` and `packages/cli` today). |
| `pnpm --filter @boardyard/server db:generate` | `drizzle-kit generate` in `packages/server`: writes a migration for the changes to `src/db/schema.ts` into `packages/server/drizzle/`, or prints `No schema changes, nothing to migrate` when there are none. `--name <name>` names the file. See [the server technical document](../features/server-technical.md#interfaces). |
| `pnpm --filter @boardyard/server openapi` | `node src/main.ts openapi --out openapi.json` in `packages/server`: regenerates the committed OpenAPI document after a route or schema change; `test/api/version.test.ts` fails until it is run. |
| `BOARDYARD_INSECURE_OPEN=1 BOARDYARD_DATA_DIR=./data BOARDYARD_PORT=8080 node packages/server/src/main.ts` | Runs a development server with its data in `./data`; see [the server user document](../features/server-user.md). |
| `pnpm test` | `vitest run`: the tests of every package. |
| `firmware/idle/build.sh [chip ...]` | Builds the idle firmware images into `firmware/idle/dist/` in the ESP-IDF container and boots them in QEMU; see [the cleanup technical document](../features/cleanup-technical.md#interfaces). |
| `pnpm commits:check`, or `node scripts/check-commits.ts [--base REF] [--head REF] [--title TITLE]` | Checks the commit messages since `origin/main` (else `main`) against [the commit rules](../../CONTRIBUTING.md#commits), and a pull request title with `--title`. See [below](#the-commit-message-check). |
| `pnpm docs:check`, or `node scripts/check-docs.ts [--base REF] [-v]` | Runs the documentation check against `origin/main` (else `main`). See [the documentation guide](documentation.md#the-check). |
| `pnpm docs:index`, or `node scripts/decisions-index.ts` | Regenerates `docs/decisions/README.md`. `--check` only verifies it. |
| `pnpm test:e2e` | Runs the end-to-end suite against esp32sim, `test/e2e/*.test.ts`, one file at a time (`node --test --test-concurrency=1`). Set `SIM_CHIP` to select one chip, or leave it unset for all four. See [simulated boards](../features/sim-boards-technical.md#end-to-end-test). |
| `pnpm test:docs`, or `node --test "scripts/test/**/*.test.ts"` | Runs the tests of the repository tooling in `scripts/`. See [the testing guide](testing.md). |

The scripts in `scripts/` use only `node:` built-ins and modern TypeScript that Node can strip, and `pnpm typecheck` type-checks them.

### The commit message check

`scripts/check-commits.ts` lists the commits in `<base>..<head>` (default `origin/main`, else `main`, up to `HEAD`) and checks each one that is not a merge commit:

- the subject has the form `<type>(<scope>): <subject>` or `<type>: <subject>`, with a type and a scope from `CONTRIBUTING.md`;
- the subject has one space after the colon, does not start with an uppercase letter (so `fix: 32-bit …` passes), has no full stop at the end, no trailing whitespace and no unit ID such as `(U9)`, and has at most 72 characters including the prefix;
- `fixup!`, `squash!`, `amend!` and `wip` commits fail;
- a body is separated from the subject by a blank line;
- `!` after the type or scope and a `BREAKING CHANGE: ` footer come together. The footer is the trailing paragraphs of the body that start with a token such as `Closes #9`, `Co-Authored-By: ` or `BREAKING CHANGE: `; a `BREAKING CHANGE: ` line earlier in the body does not count.

With `--title`, the title follows the same subject rules. If the branch has one commit, the title must equal that commit's subject; with several, the title has at most 66 characters, because GitHub appends ` (#N)` to the squash subject.

Each problem prints `✗ <sha> "<subject>": <problem>` or `✗ title "<title>": <problem>`, and the check exits 1. On success it prints `commits-check: <N> commits since <base> follow the commit rules` (`1 commit … follows` for one commit, ` and the title` added when `--title` was given, and the number of skipped merge commits) and exits 0. A missing base or head, or an unknown option, exits 2 with `commits-check: <reason>`, for example `commits-check: base ref "nope" not found`.

## CI

GitHub Actions workflows live in `.github/workflows/`.

| Workflow | Runs on | Jobs |
|---|---|---|
| `ci.yml` | pull requests, pushes to `main`, nightly at 02:25 UTC | `checks` (timeout 15 min): checks out, sets up Node from `.nvmrc`, runs `corepack enable` so that `pnpm` is the version `packageManager` pins, runs `pnpm install --frozen-lockfile`, then the steps `Lint` (`pnpm lint`), `Typecheck` (`pnpm typecheck`) and `Test` (`pnpm test`). Typecheck and Test also run when an earlier check failed, but only when the install succeeded. `firmware` (timeout 30 min), independent of `checks` (no `needs`), but the single self-hosted runner runs one job at a time, so a firmware build after a cache miss delays the other jobs queued behind it: checks out, restores `firmware/idle/dist` from the Actions cache under the key `idle-firmware-<hash of firmware/**>` (`actions/cache@v6`), and only when that misses runs `firmware/idle/build.sh` (the four images, then the QEMU smoke test); then it uploads `firmware/idle/dist` as the artifact `idle-firmware` (`actions/upload-artifact@v7`), which later jobs of the same run use instead of building again. A new push to a pull request cancels the run still going for that pull request. Each push to `main` has a concurrency group of its own (`ci-<run id>`), so its run is never cancelled or replaced by a later push. |
| `commits.yml` | pull requests: opened, edited, synchronized, reopened | `conventional-commits` (timeout 5 min): checks out with full history, sets up Node from `.nvmrc`, and runs `node scripts/check-commits.ts --base origin/<base branch> --head <pull request head> --title <pull request title>`. Editing the title runs it again. |
| `docs-contract.yml` | pull requests, pushes to `main` | `docs-contract` (timeout 5 min): checks out with full history (`fetch-depth: 0`, so the merge base exists), sets up Node 24, and runs the `Documentation contract` step: `node scripts/check-docs.ts --base origin/<base branch>` on a pull request, `--base <commit before the push>` on `main`, or `HEAD~1` with a notice when that commit is not in the history (the branch was just created, or `main` was force-pushed). Then it runs the tests of the repository tooling (`scripts/test/`), also when the check failed. |

The `sim-e2e` job (`needs: firmware`, timeout 45 min per matrix entry) runs the end-to-end suite (plan U19) and consumes the idle firmware artifact. Each matrix entry installs the checksum-pinned Linux x86_64 release of mikroverk/esp32sim v0.4.0, verifies the ROM archive and ELF hashes with the bundled fetcher, and installs the SHA-256-pinned esptool 5.7.0 source archive in a Python 3.12 virtual environment, whose `python3` (with pySerial) comes first on PATH. Then the step `End-to-end suite` runs `pnpm test:e2e` with `SIM_CHIP` set to the entry's chip. Pull requests exercise esp32s3, the smoke subset. Nightly runs and pushes to main exercise all four chips (`fail-fast: false`, so one chip's failure does not cancel the others); the nightly run is the `schedule` trigger of `ci.yml`, not a workflow of its own ([the decision](../decisions/tooling.md#the-full-end-to-end-matrix-runs-in-ciyml-not-in-a-nightly-workflow)).

Jobs run on the repository's self-hosted runner (`runs-on: [self-hosted, Linux, X64]`, today the machine `hp600g1`), because GitHub-hosted runners are not available on this account; see [the decision](../decisions/docs.md#ci-runs-on-the-self-hosted-runner). When that runner is offline, jobs wait in the queue instead of failing. The runner needs git, and Docker for the `firmware` job (`docker run` as the runner's user, which must be allowed to use the Docker daemon); `actions/setup-node` installs Node into its tool cache, and Corepack, which ships with Node 24, downloads the pinned pnpm once and keeps it in its cache on the runner ([the decision](../decisions/tooling.md#ci-installs-pnpm-with-corepack)). The pnpm store stays on the runner between runs, so no cache is used: every `actions/setup-node` step sets `package-manager-cache: false`, because by default `actions/setup-node@v5` reads `packageManager` from `package.json` and looks for `pnpm` to cache its store, which fails before `corepack enable` has run (`Unable to locate executable file: pnpm`).

None of these checks is a required status check yet; see [the decision](../decisions/docs.md#the-documentation-check-is-not-a-required-status-check-yet).

## Releases

There is no release automation in the repository yet. [The plan](../plan.md) describes the intended setup in plan KTD21 and plan U20.
