# Development guide

For anyone setting up a working copy of boardyard to change it. It covers the toolchain, the workspace layout, the commands, CI, and releases.

The repository holds the specification, the plan, the documentation tooling, the pnpm workspace of plan U1 with its four packages, and the idle firmware. `packages/shared` holds the wire contract (plan U2), and `packages/server` the server: its database layer (plan U3), the lease engine (plan U9), the runtime, HTTP app and admin CLI (plan U4), and the idle firmware's heartbeat parser (plan U14); `packages/cli` the `by` CLI (plan U17); `packages/web` the web UI's shell (plan U24). `firmware/idle` is the ESP-IDF idle firmware (plan U14). `docker/` and `docker-compose.yml` build and run the server's container image, and `scripts/release-version.ts` with `.github/workflows/prepare-release.yml`, `release.yml` and `publish-release.yml` cuts releases (plan U20). Each later unit of [the plan](../plan.md) adds its package's code and extends this guide.

## Setup

- Node.js 24 (`engines.node` is `^24` in `package.json`; `.nvmrc` says `24` for nvm, fnm and `actions/setup-node`). `engineStrict: true` in `pnpm-workspace.yaml` makes `pnpm install` fail on another major (`ERR_PNPM_UNSUPPORTED_ENGINE`), and on a dependency whose own `engines` exclude Node 24.
- pnpm 12.23.0, pinned by `packageManager` in `package.json`. pnpm 10 or later switches to the pinned version by itself; Corepack (`corepack enable`, shipped with Node 24) works too.
- git, on `PATH`.
- Docker, only to build the idle firmware (`firmware/idle/build.sh` pulls `espressif/idf:v5.5.6`, about 9 GB) and the server's image (BuildKit, the default builder of current Docker, which `docker/Dockerfile` needs for its cache mount and inline file).
- Bun 1.4.5, the version the release workflow pins, only to build the `by` binaries and the npm package (`pnpm --filter @boardyard/cli compile` and `bundle`, see [Releases](#releases)). Bun 1.4.0 writes macOS binaries whose signature macOS rejects: the binary is killed at start (exit 137) until `codesign --force -s - <file>`.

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
| `packages/server` | `@boardyard/server`: the server, with the `boardyard` command (`bin`: `src/main.ts`), described in [the server technical document](../features/server-technical.md). Depends on `@boardyard/shared` (`workspace:*`), `better-auth` 1.7.29 and `@better-auth/api-key` 1.7.29 (accounts, sessions and agent tokens on the server's SQLite database through its Drizzle adapter, plan KTD13; no install scripts, telemetry off in the configuration), `@fastify/busboy` 3.2.6 (the streaming multipart parser of flash uploads, no dependencies, [the decision](../decisions/api.md#flash-uploads-are-parsed-as-a-stream-with-fastifybusboy)), `@serialport/bindings-cpp` 13.0.1 (the native serial port layer of `serialport`, with prebuilt binaries for Linux arm64 and x64 and macOS; its install script is denied, [the decision](../decisions/server.md#serial-ports-use-serialports-native-bindings-without-its-stream)), `better-sqlite3` 13.2.0 (prebuilt binaries, no install script), `drizzle-orm` 0.45.4, `hono` 4.13.23, `@hono/zod-openapi` 1.6.3 (routes with zod schemas and the OpenAPI document), `@hono/node-server` 2.1.11 (Node's `http` server for Hono, and its WebSocket upgrades), `ws` 8.23.1 (the WebSocket server `@hono/node-server` hands upgrades to; no install script, and its optional native add-ons are not installed), and `zod` 4.6.7, the same version as `@boardyard/shared`, so `@hono/zod-openapi` reads the shared schemas with the zod they were built with; `drizzle-kit` 0.31.11, `@types/better-sqlite3` and `@types/ws` are development dependencies, and `drizzle.config.ts` configures drizzle-kit. `openapi.json` is the generated OpenAPI document, committed. |
| `packages/web` | `@boardyard/web`: the web UI, a React single-page app built with Vite 8 (`vite.config.ts`, `index.html`, `src/`, `public/`), described in [the web UI technical document](../features/web-ui-technical.md). Depends on `@boardyard/shared` (`workspace:*`), `react` and `react-dom` 19.3.1, `@tanstack/react-query` 5.108.4, `@tanstack/react-router` 1.170.46, `zod` 4.6.7, and for the shadcn/ui components `radix-ui` 1.8.1, `class-variance-authority` 0.7.1, `clsx` 2.1.1, `tailwind-merge` 3.7.3 and `lucide-react` 1.85.0; builds with `vite` 8.4.1, `@vitejs/plugin-react` 6.3.1, `tailwindcss` and `@tailwindcss/vite` 4.3.5, and tests with `jsdom` 31.0.1. The server serves its `dist/`; the container image builds it in a stage of its own ([the install guide](install.md#the-image)). |
| `packages/cli` | `@boardyard/cli` (its npm name is chosen when publishing is approved, [the decision](../decisions/cli.md#the-cli-package-is-named-boardyardcli-until-its-npm-name-is-chosen)): the `by` CLI (`bin`: `src/main.ts`), described in [the CLI technical document](../features/cli-technical.md), with the MCP server `by mcp` ([its technical document](../features/mcp-technical.md)). Everything it runs is bundled into the release builds (`bun build`, see [Releases](#releases)), so all its packages are development dependencies and the npm package has no dependencies at all ([the decision](../decisions/tooling.md#the-cli-npm-package-is-one-bundled-file-with-no-dependencies)): `@boardyard/shared` (`workspace:*`), `smol-toml` 1.9.1 (reads `~/.config/boardyard/config.toml`; no dependencies, no native code), `ws` 8.23.1 (the `WS /events` client, which sends the bearer header on Node and Bun, plan KTD18), `@modelcontextprotocol/server` 2.4.0 (the v2 TypeScript MCP SDK that plan KTD18 names, depending only on `zod` and `@modelcontextprotocol/core`; `by mcp` uses its low-level `Server` and stdio transport, and its `dist` carries a copy of Ajv, which the bundle then holds too), `@modelcontextprotocol/client` 2.4.0 (only for the tests: the MCP client over stdio and in memory) and `zod` 4.6.7, the version of `@boardyard/shared`; also `@boardyard/server` (`workspace:*`), whose server and fakes its tests run against ([the decision](../decisions/cli.md#the-cli-is-tested-against-the-real-server-with-the-fake-driver)), and `@types/ws`. `files` limits the npm package to `dist/by.js`, and `publishConfig.bin` points `by` at it there; `private: true` keeps it from being published. |
| `docker/` | `Dockerfile` (the server image), `Dockerfile.dockerignore` (its build context: only the files the image copies), and `esptool-requirements.txt` (esptool and its dependencies, pinned by hash). What the image holds: [the install guide](install.md#the-image). |
| `docker-compose.yml` | The reference compose file for a farm, explained in [the install guide](install.md#the-compose-file). |
| `scripts/release-version.ts` | Sets the repository's version for a release and recognizes a push that does nothing else; see [Releases](#releases). Tested by `scripts/test/release-version.test.ts`. |
| `test/smoke` | The container smoke test, `container.test.ts` ([the testing guide](testing.md#container)). The server's `tsconfig.json` type-checks it with `test/e2e`. |
| `firmware/idle` | The idle firmware, an ESP-IDF project outside the pnpm workspace, built by `firmware/idle/build.sh`; described in [the cleanup technical document](../features/cleanup-technical.md). Biome skips its C, CMake and Python files, which it does not know. |
| `tsconfig.base.json` | Compiler settings every project extends. |
| `tsconfig.json` | The root project: type-checks `scripts/` and `vitest.config.ts`. |
| `vitest.config.ts` | Vitest projects: one per directory in `packages/`. |
| `biome.json` | Lint and format configuration. |
| `packages/server/drizzle.config.ts` | drizzle-kit's configuration (dialect, schema file, output folder). The server's `tsconfig.json` includes it next to `src` and `test`. |
| `.editorconfig` | UTF-8, LF, two spaces, final newline, no trailing whitespace. |

Every `package.json` in the workspace starts at `"version": "0.0.0"`: the repository has one version for everything (plan KTD21). All packages are `private`. Every package has a `typecheck` script, `packages/server` also `start` (`node src/main.ts`), `db:generate` and `openapi`, `packages/cli` also `bundle` and `compile` ([Releases](#releases)), and `packages/web` also `dev` and `build`. A release writes its version into every `package.json` ([Releases](#releases)).

### TypeScript

`tsconfig.base.json` targets ES2024 with `module` and `moduleResolution` set to `nodenext`, `noEmit`, `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride` and `noFallthroughCasesInSwitch`. It also limits code to what Node's type stripping runs: `erasableSyntaxOnly` (no `enum`, no `namespace`, no parameter properties), `verbatimModuleSyntax` (type-only imports say `import type`), and `allowImportingTsExtensions` (imports name the `.ts` file). Each package's `tsconfig.json` extends it and includes `src` and `test`; the web package switches to DOM types and Vite's client types (`types: ["vite/client"]`, for the stylesheet import), `module: "preserve"`, `moduleResolution: "bundler"` and `jsx: "react-jsx"`. The root `tsconfig.json` turns `noUncheckedIndexedAccess` off for `scripts/`. Why: [the toolchain decisions](../decisions/tooling.md#strict-compiler-settings-for-packages-plain-strict-for-the-documentation-tooling).

`typescript` is version 7, the native compiler, and is used only to type-check.

A package is type-checked once it has a `typecheck` script. `tsc` fails on a project with no files ("No inputs were found in config file"), so a stub has none; every package has it today, and the unit that adds a package's first source file adds `"typecheck": "tsc -p tsconfig.json"` to its `package.json` ([the decision](../decisions/tooling.md#a-package-is-type-checked-once-it-has-sources)).

### Lint and format

Biome 2.6 lints (the `recommended` preset), sorts imports and formats TypeScript, JavaScript and JSON: double quotes, semicolons, trailing commas, two spaces, lines up to 120 columns. Its CSS parser reads Tailwind's directives (`css.parser.tailwindDirectives`), for `packages/web/src/index.css`. It skips files that `.gitignore` lists, Markdown and YAML ([the decision](../decisions/tooling.md#biome-lints-and-formats-code-and-json-markdown-and-yaml-are-not-formatted)), the migrations drizzle-kit generates in `packages/server/drizzle/` ([the decision](../decisions/tooling.md#biome-skips-the-generated-migrations)), and the generated `packages/server/openapi.json`, which a test compares byte for byte with the generator's output ([the decision](../decisions/api.md#the-openapi-document-is-committed-and-checked-by-a-test)).

### Tests

`pnpm test` runs Vitest 5 over the projects in `vitest.config.ts`, one per package, with `passWithNoTests`, so a package without tests would not fail it. `packages/web/vitest.config.ts` adds the web package's Vite configuration to its project, for React's JSX transform. `packages/cli/vitest.config.ts` puts the CLI's project in a later group (`sequence.groupOrder: 1`): its tests start servers on a fast fake clock, and run beside the server's tests they made the event-loop lag check of `packages/server/test/serial/throughput.test.ts` fail now and then. The documentation tooling has its own tests on `node:test` (`pnpm test:docs`), which Vitest does not run. Both are described in [the testing guide](testing.md).

## Commands

Run from the repository root.

| Command | What it does |
|---|---|
| `pnpm install` | Installs the workspace. CI runs `pnpm install --frozen-lockfile`, which fails when `pnpm-lock.yaml` is out of date. |
| `pnpm lint` | `biome check .`: lint rules, import order and formatting. Fails on any finding. |
| `pnpm lint:fix` | `biome check --write .`: applies the formatting, the import order and the safe lint fixes. |
| `pnpm typecheck` | `tsc -p tsconfig.json` on the root project, then `pnpm -r --if-present run typecheck` in every package that has the script (all four today). |
| `pnpm --filter @boardyard/server db:generate` | `drizzle-kit generate` in `packages/server`: writes a migration for the changes to `src/db/schema.ts` into `packages/server/drizzle/`, or prints `No schema changes, nothing to migrate` when there are none. `--name <name>` names the file. See [the server technical document](../features/server-technical.md#interfaces). |
| `pnpm --filter @boardyard/server openapi` | `node src/main.ts openapi --out openapi.json` in `packages/server`: regenerates the committed OpenAPI document after a route or schema change; `test/api/version.test.ts` fails until it is run. |
| `BOARDYARD_DATA_DIR=./data BOARDYARD_PORT=8080 node packages/server/src/main.ts` | Runs a development server with its data in `./data`; on a new data directory, create the owner account first ([first run](../features/auth-user.md#first-run-creating-the-owner-account)); see [the server user document](../features/server-user.md). |
| `pnpm --filter @boardyard/web build` | `vite build` in `packages/web`: writes the web UI to `packages/web/dist/`, which a server run from the working copy serves on its port ([the server user document](../features/server-user.md)). |
| `pnpm --filter @boardyard/web dev` | `vite` in `packages/web`: serves the web UI with hot reload on `http://localhost:5173` and passes `/api` (WebSockets included) and `/healthz` to the server at `BOARDYARD_DEV_SERVER`, `http://localhost:8080` by default, so run the development server above next to it ([the web UI technical document](../features/web-ui-technical.md#configuration)). |
| `pnpm test` | `vitest run`: the tests of every package. |
| `firmware/idle/build.sh [chip ...]` | Builds the idle firmware images into `firmware/idle/dist/` in the ESP-IDF container and boots them in QEMU; see [the cleanup technical document](../features/cleanup-technical.md#interfaces). |
| `pnpm commits:check`, or `node scripts/check-commits.ts [--base REF] [--head REF] [--title TITLE]` | Checks the commit messages since `origin/main` (else `main`) against [the commit rules](../../CONTRIBUTING.md#commits), and a pull request title with `--title`. See [below](#the-commit-message-check). |
| `pnpm docs:check`, or `node scripts/check-docs.ts [--base REF] [-v]` | Runs the documentation check against `origin/main` (else `main`). See [the documentation guide](documentation.md#the-check). |
| `pnpm docs:index`, or `node scripts/decisions-index.ts` | Regenerates `docs/decisions/README.md`. `--check` only verifies it. |
| `pnpm test:e2e` | Runs the end-to-end suite against esp32sim, `test/e2e/*.test.ts`, one file at a time (`node --test --test-concurrency=1`). Set `SIM_CHIP` to select one chip, or leave it unset for all four. See [simulated boards](../features/sim-boards-technical.md#end-to-end-test). |
| `docker build -f docker/Dockerfile -t boardyard:dev .` | Builds the server image for this machine's architecture, after `firmware/idle/dist/` holds the four idle images; see [the install guide](install.md#the-image). |
| `pnpm test:smoke` | Runs the container smoke test, `test/smoke/*.test.ts`, against the image named by `BOARDYARD_IMAGE` (for example `BOARDYARD_IMAGE=boardyard:dev pnpm test:smoke`); without it, the tests are skipped. See [the testing guide](testing.md#container). |
| `pnpm --filter @boardyard/cli bundle` | `bun build src/main.ts --target=node --outfile dist/by.js`: the `by` CLI as one JavaScript file for Node 24, the content of the npm package. `pnpm --filter @boardyard/cli pack` then writes the package's tarball. |
| `pnpm --filter @boardyard/cli compile --target=bun-<os>-<arch> --outfile <file>` | `bun build src/main.ts --compile` without `.env` and `bunfig.toml` autoloading (plan KTD18): a standalone `by` binary for `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64` or `windows-x64`, from any machine. |
| `pnpm test:docs`, or `node --test "scripts/test/**/*.test.ts"` | Runs the tests of the repository tooling in `scripts/`. See [the testing guide](testing.md). |

The scripts in `scripts/` use only `node:` built-ins and modern TypeScript that Node can strip, and `pnpm typecheck` type-checks them.

### Checks before a push

Before you finish a change or push it, run only the checks that cover what the branch changes: the files of `git diff --name-only origin/main...HEAD`, plus uncommitted and untracked ones. The full set (`pnpm lint`, `pnpm typecheck`, `pnpm test`, the documentation and commit checks, the firmware and image builds, and the end-to-end suite: esp32s3 on pull requests, all four chips on `main` and nightly) runs in [CI](#ci), so a check left out here still runs before the merge ([the decision](../decisions/tooling.md#a-push-runs-the-checks-for-what-changed-ci-runs-all-of-them)). Take every row that matches:

| The branch changes | Run |
|---|---|
| anything | `pnpm docs:check`; once there are commits, `pnpm commits:check` |
| TypeScript, JavaScript or JSON files | `pnpm exec biome check --no-errors-on-unmatched <changed files that still exist>`; `pnpm exec biome check --write <files>` applies the formatting |
| `packages/shared/` | `pnpm typecheck` and `pnpm test`: every package depends on it |
| `packages/server/` | `pnpm --filter @boardyard/server --filter @boardyard/cli typecheck` and `pnpm exec vitest run --project @boardyard/server --project @boardyard/cli`: the CLI's tests run against the real server |
| `packages/cli/` | `pnpm --filter @boardyard/server --filter @boardyard/cli typecheck` (`test/e2e/`, which the server's `tsconfig.json` type-checks, imports `packages/cli/src/`) and `pnpm exec vitest run --project @boardyard/cli` |
| `packages/web/` | `pnpm --filter @boardyard/web typecheck`, `pnpm exec vitest run --project @boardyard/web` and `pnpm --filter @boardyard/web build` |
| `test/e2e/`, `test/smoke/` | `pnpm --filter @boardyard/server typecheck` (the server's `tsconfig.json` includes them); `pnpm test:e2e` and `pnpm test:smoke` when esp32sim or a built image is at hand |
| `scripts/` | `pnpm exec tsc -p tsconfig.json` and `pnpm test:docs` |
| `.github/workflows/` | `actionlint .github/workflows/<file>` if actionlint is installed |
| `firmware/`, `docker/`, `docker-compose.yml` | nothing beyond the first row: they need Docker, and CI's `firmware` and `image` jobs build them and run the container smoke test. With a local image, `BOARDYARD_IMAGE=<image> pnpm test:smoke` |
| `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig*.json`, `vitest.config.ts`, `biome.json`, `.nvmrc`, `.npmrc`, or a package's `package.json`, `tsconfig.json` or `vitest.config.ts` | `pnpm lint`, `pnpm typecheck` and `pnpm test` |

A Vitest project is named after its package's `name`. A branch that changes only Markdown needs the first row alone. The create-pr skill (`.agents/skills/create-pr/SKILL.md`, step 3) points here instead of copying this table.

### The commit message check

`scripts/check-commits.ts` lists the commits in `<base>..<head>` (default `origin/main`, else `main`, up to `HEAD`) and checks each one that is not a merge commit:

- the subject has the form `<type>(<scope>): <subject>` or `<type>: <subject>`, with a type and a scope from `CONTRIBUTING.md`;
- the subject has one space after the colon, does not start with an uppercase letter (so `fix: 32-bit …` passes), has no full stop at the end, no trailing whitespace and no unit ID such as `(U9)`, and has at most 72 characters including the prefix;
- `fixup!`, `squash!`, `amend!` and `wip` commits fail;
- a body is separated from the subject by a blank line;
- `!` after the type or scope and a `BREAKING CHANGE: ` footer come together. The footer is the trailing paragraphs of the body that start with a token such as `Closes #9`, `Co-Authored-By: ` or `BREAKING CHANGE: `; a `BREAKING CHANGE: ` line earlier in the body does not count;
- the message carries no agent attribution ([CONTRIBUTING.md](../../CONTRIBUTING.md#attribution)). A line that starts with the token `Co-Authored-By:` (in any case) and whose value, name and email together, contains `noreply@anthropic.com` (`AGENT_EMAILS`) or Claude, Codex, Copilot, Cursor, GPT or Gemini (`AGENT_NAMES`), in any case, fails with `an agent attribution trailer is not allowed (CONTRIBUTING.md#attribution): "<the line>"`; text after the email or an unclosed `<` does not change that. A line that starts with `Generated with` in any case, after optional characters that are not letters (an emoji, a list marker, a digit), and contains one of `AGENT_NAMES` anywhere in the line (such as `🤖 Generated with [Claude Code](https://claude.com/claude-code)`), fails with `a "Generated with" line is not allowed (CONTRIBUTING.md#attribution): "<the line>"`. Each offending line is one problem. A human co-author such as `Co-Authored-By: Jane Doe <jane@example.com>` passes, and so does a `Generated with` line that names no agent, such as `- Generated with pnpm, the lockfile changes.`. An entry matches anywhere in the value or line, in any case, but must not be followed by a lowercase ASCII letter: `ChatGPT`, `GPT-5`, `ClaudeBot`, `github-copilot[bot]` and `cursoragent@cursor.example` match, `gptimer` and `Claudette` do not. So a co-author named Claude, or one with an address at `chatgpt.example`, fails as well, and a "Generated with" line whose words merely contain one, such as `Generated with the cursor position from esptool.`, fails too. Older commits outside `<base>..<head>` are not checked.

With `--title`, the title follows the same subject rules. If the branch has one commit, the title must equal that commit's subject; with several, the title has at most 66 characters, because GitHub appends ` (#N)` to the squash subject.

Each problem prints `✗ <sha> "<subject>": <problem>` or `✗ title "<title>": <problem>`, then `commits-check: the rules are in CONTRIBUTING.md#commits, CONTRIBUTING.md#pull-requests and CONTRIBUTING.md#attribution`, and the check exits 1. On success it prints `commits-check: <N> commits since <base> follow the commit rules` (`1 commit … follows` for one commit, ` and the title` added when `--title` was given, and the number of skipped merge commits) and exits 0. A missing base or head, or an unknown option, exits 2 with `commits-check: <reason>`, for example `commits-check: base ref "nope" not found`.

## CI

GitHub Actions workflows live in `.github/workflows/`.

| Workflow | Runs on | Jobs |
|---|---|---|
| `ci.yml` | pull requests, pushes to `main`, nightly at 02:25 UTC | `checks` (timeout 15 min): checks out, sets up Node from `.nvmrc`, runs `corepack enable` so that `pnpm` is the version `packageManager` pins, runs `pnpm install --frozen-lockfile`, then the steps `Lint` (`pnpm lint`), `Typecheck` (`pnpm typecheck`) and `Test` (`pnpm test`). Typecheck and Test also run when an earlier check failed, but only when the install succeeded. `firmware` (timeout 30 min), independent of `checks` (no `needs`), but the single self-hosted runner runs one job at a time, so a firmware build after a cache miss delays the other jobs queued behind it: checks out, restores `firmware/idle/dist` from the Actions cache under the key `idle-firmware-<hash of firmware/**>` (`actions/cache@v6`), and only when that misses runs `firmware/idle/build.sh` (the four images, then the QEMU smoke test); then it uploads `firmware/idle/dist` as the artifact `idle-firmware` (`actions/upload-artifact@v7`), which later jobs of the same run use instead of building again. A new push to a pull request cancels the run still going for that pull request. Each push to `main` has a concurrency group of its own (`ci-<run id>`), so its run is never cancelled or replaced by a later push. |
| `commits.yml` | pull requests: opened, edited, synchronized, reopened | `conventional-commits` (timeout 5 min): checks out with full history, sets up Node from `.nvmrc`, and runs the step `Commit messages and title`: `node scripts/check-commits.ts --base origin/<base branch> --head <pull request head> --title <pull request title>`. Editing the title runs it again. |
| `prepare-release.yml` | by hand (`workflow_dispatch`) with a `version` | `prepare` (timeout 10 min): sets the version and opens its pull request; see [Releases](#releases). |
| `release.yml` | pushes to `main` that touch a version file; by hand for a rehearsal | `version`, then `tag`, `image`, `cli` and `draft` when the push only raised the version; see [Releases](#releases). Each pushed commit has a concurrency group of its own (`release-<sha>`) and rehearsals share `release-rehearsal`, so neither replaces a waiting release run; no run is cancelled. |
| `publish-release.yml` | a GitHub Release is published | `image-tags`: the floating image tags of a stable version; see [Releases](#releases). |
| `docs-contract.yml` | pull requests, pushes to `main` | `docs-contract` (timeout 5 min): checks out with full history (`fetch-depth: 0`, so the merge base exists), sets up Node 24, and runs the `Documentation contract` step: `node scripts/check-docs.ts --base origin/<base branch>` on a pull request, `--base <commit before the push>` on `main`, or `HEAD~1` with a notice when that commit is not in the history (the branch was just created, or `main` was force-pushed). Then it runs the tests of the repository tooling (`scripts/test/`), also when the check failed. |

The `sim-e2e` job (`needs: firmware`, timeout 45 min per matrix entry) runs the end-to-end suite (plan U19) and consumes the idle firmware artifact. Each matrix entry installs the checksum-pinned Linux x86_64 release of mikroverk/esp32sim v0.4.0, verifies the ROM archive and ELF hashes with the bundled fetcher, and installs the SHA-256-pinned esptool 5.7.0 source archive in a Python 3.12 virtual environment, whose `python3` (with pySerial) comes first on PATH. Then the step `End-to-end suite` runs `pnpm test:e2e` with `SIM_CHIP` set to the entry's chip. Pull requests exercise esp32s3, the smoke subset. Nightly runs and pushes to main exercise all four chips (`fail-fast: false`, so one chip's failure does not cancel the others); the nightly run is the `schedule` trigger of `ci.yml`, not a workflow of its own ([the decision](../decisions/tooling.md#the-full-end-to-end-matrix-runs-in-ciyml-not-in-a-nightly-workflow)).

The `image` job (`needs: firmware`, timeout 30 min) builds the server image for the runner's architecture: it installs the workspace, downloads the `idle-firmware` artifact into `firmware/idle/dist`, runs `docker build -f docker/Dockerfile -t boardyard-ci:<run id>-<attempt> .` with `DOCKER_BUILDKIT=1`, then the step `Container smoke test` (`pnpm test:smoke` with `BOARDYARD_IMAGE` set to that tag), and removes the image at the end, also after a failure. Its build layers stay in the runner's Docker build cache, so a run that changes no dependency rebuilds only the source layers; the job's last step also runs `docker builder prune --force --filter until=168h`, which drops cache unused for a week.

Jobs run on the repository's self-hosted runner (`runs-on: [self-hosted, Linux, X64]`, today the machine `hp600g1`), because GitHub-hosted runners are not available on this account; see [the decision](../decisions/docs.md#ci-runs-on-the-self-hosted-runner). When that runner is offline, jobs wait in the queue instead of failing. The runner needs git, and Docker for the `firmware` and `image` jobs (as the runner's user, which must be allowed to use the Docker daemon, with the buildx plugin); the release workflow also needs `curl`, `python3` and QEMU's arm64 emulation ([Releases](#releases)); `actions/setup-node` installs Node into its tool cache, and Corepack, which ships with Node 24, downloads the pinned pnpm once and keeps it in its cache on the runner ([the decision](../decisions/tooling.md#ci-installs-pnpm-with-corepack)). The pnpm store stays on the runner between runs, so no cache is used: every `actions/setup-node` step sets `package-manager-cache: false`, because by default `actions/setup-node@v5` reads `packageManager` from `package.json` and looks for `pnpm` to cache its store, which fails before `corepack enable` has run (`Unable to locate executable file: pnpm`).

None of these checks is a required status check yet; see [the decision](../decisions/docs.md#the-documentation-check-is-not-a-required-status-check-yet).

## Releases

The repository has one version for everything (plan KTD21), written in every `package.json` and in the image tag of `docker-compose.yml`. The owner chooses it: a release starts from a workflow run that takes the version, as in esp32-testing-library ([the decision](../decisions/tooling.md#a-release-starts-from-the-version-the-owner-enters)). The steps:

1. Run **Prepare release** on `main` with the version (Actions, "Prepare release", "Run workflow", or `gh workflow run prepare-release.yml --ref main -f version=0.1.0`). It opens the pull request `build: prepare release <version>`.
2. Merge that pull request once its checks pass. `release.yml` tags the merge commit `v<version>`, pushes the image to GHCR under that version, and creates a draft GitHub Release with the `by` binaries.
3. Read the draft's notes and publish it. `publish-release.yml` then gives a stable version its floating image tags.

A fix found after the tag is a new version: merge the fix and prepare a higher version; the tag is never moved.

### Preparing the version

`prepare-release.yml` runs on the self-hosted runner and refuses any branch but `main`. It runs `node scripts/release-version.ts bump <version>`, which accepts only `MAJOR.MINOR.PATCH` without a `v` and greater than the current version, checks that all six files hold the same version, and only then writes it into the root `package.json`, the `package.json` of `packages/cli`, `server`, `shared` and `web`, and the `image:` line of `docker-compose.yml`. Then `node scripts/check-docs.ts --base HEAD` checks the documentation contract (the version lines are version-only bumps, [the documentation guide](documentation.md#the-check)), and the job commits the six files as `build: prepare release <version>` on the branch `build/release-<version>`, force-pushes it (the branch belongs to the workflow), and opens the pull request with the GitHub API. A run again with the same version after a failure replaces what the earlier run pushed; if the pull request is already open, it says `the pull request is already open, with the new commit: <url>` and opens none.

A pull request opened with the workflow's `GITHUB_TOKEN` may get its `pull_request` runs in an approval-required state, as it does in esp32-testing-library (a public repository; for this private one it is unconfirmed until the first release), so the last step waits up to two minutes for the runs of CI, Conventional Commits and Documentation contract and approves the ones waiting (`actions: write`); runs that started on their own need nothing. If one never starts, it warns `No run of <workflows> started for <sha> within two minutes; close and reopen the pull request to start its checks.`; if an approval fails, approve the run under Actions. The repository setting "Allow GitHub Actions to create and approve pull requests" (Settings, Actions, General) must be on, or the pull request cannot be opened.

`node scripts/release-version.ts current` prints the version the files hold, and fails with `the version files disagree: …` when they do not hold one.

### Releasing a merged version

`release.yml` runs on a push to `main` that touches `package.json`, `packages/*/package.json` or `docker-compose.yml`. Its job `version` runs `node scripts/release-version.ts classify <commit before the push>`, which answers a version only when the push changes exactly the six version files, keeps them regular files, and leaves each equal to what `bump` writes for that version, a greater one; it compares the whole content, not commit messages, branch names or labels. Any other push, also a version change mixed with anything else, releases nothing: separate the version bump from other changes. The pull request from Prepare release is such a push, and so is a version-only pull request written by hand.

The job `tag` pushes the tag `v<version>` on the pushed commit, without force: a tag of that name on another commit fails the job, and a re-run on the same commit passes. The tag is pushed with `GITHUB_TOKEN`, which starts no other workflow, so `release.yml` builds the release itself. The jobs `image` and `cli` check out the tag, and `draft` waits for both.

### The image

The job `image` first checks that the runner can run arm64 binaries (below). It checks out the tag, restores `firmware/idle/dist` from the cache `ci.yml` fills (the same key, `idle-firmware-<hash of firmware/**>`) or builds the images with `firmware/idle/build.sh`, and creates a `docker-container` builder for the run. In that builder it builds the image for `linux/amd64` and then for `linux/arm64`, loads each into Docker as `boardyard-release:<run id>-<arch>` and runs the container smoke test on it, the arm64 one under QEMU. Then it logs in to `ghcr.io` with the `GITHUB_TOKEN` (`packages: write`) and pushes one multi-arch image for both from the same builder, whose cache holds every layer, so the published image is the one that was tested. It is tagged only `ghcr.io/<owner>/boardyard:<version>`; the floating tags follow when the release is published (below).

The image carries the labels `org.opencontainers.image.source` (from the Dockerfile, so GHCR links the package to the repository), `.version` and `.revision`. At the end, also after a failure, it logs out of `ghcr.io` and removes the builder and the two local images.

The runner is x64, so the arm64 half runs its `apt-get` and `pip` steps under QEMU; the workspace install runs natively for both architectures, because the native dependencies ship every platform's prebuilt binary in their packages ([the decision](../decisions/tooling.md#the-arm64-image-is-built-on-the-x64-runner-under-qemu-with-node_modules-installed-natively)). The step `Check arm64 emulation` fails with `The runner cannot run arm64 binaries: install qemu-user-static (it registers binfmt_misc) on the runner host` when `/proc/sys/fs/binfmt_misc/qemu-aarch64` is missing; `sudo apt install qemu-user-static` on the runner host registers it.

### The CLI

The job `cli` installs Bun 1.4.5 (the SHA-256-pinned `bun-linux-x64.zip` of its GitHub release, unpacked with `python3 -m zipfile` into the job's temporary directory), then:

- builds `by-linux-x64`, `by-linux-arm64`, `by-darwin-x64`, `by-darwin-arm64` and `by-windows-x64.exe` with `pnpm run compile --target=bun-<target>` in `packages/cli`, checks that `by-linux-x64 --version` prints the release's version, copies `docker-compose.yml` next to them, writes the `SHA256SUMS` of all six, and keeps the seven files as the workflow artifact `release-files` (7 days). The macOS binaries carry only Bun's ad hoc signature: a `by-darwin-arm64` built on Linux with Bun 1.4.5 passes `codesign --verify` and runs on macOS 27 (M-series), while `by-darwin-x64` fails `codesign --verify` (`invalid signature`) and still ran there under Rosetta; on an Intel Mac it is unchecked;
- builds the npm package with `pnpm run bundle` and `pnpm pack` (after checking that `node dist/by.js --version` prints the version) and keeps the tarball as the workflow artifact `npm-package`. It is not published: npm is public while the repository is private, and publishing waits for the owner's approval (plan U20).

### The draft and its publication

The job `draft` downloads `release-files`, checks its `SHA256SUMS`, and creates the draft GitHub Release `v<version>` with GitHub's generated notes (the pull requests merged since the previous release; the first release lists the whole history), marked as a prerelease when the version is `0.x`. It attaches the seven files: the five binaries, `docker-compose.yml` and `SHA256SUMS`. A draft of the same tag left by an earlier run is reused and its files of the same names are replaced, so a re-run after a partial upload passes; a published release fails the job with `v<version> is already published; it is not changed`.

Publishing the draft is the owner's step. `publish-release.yml` then runs on `release: published`: for a version from 1.0.0 on, without a prerelease part, its job `image-tags` adds the tags `<major>.<minor>`, `<major>` and `latest` to the published image with `docker buildx imagetools create`, without a rebuild; a `0.x` version keeps only its exact tag and the job says so.

### A rehearsal

Run `release.yml` by hand (Actions, Release, "Run workflow", on any branch; or `gh workflow run release.yml --ref <branch>`) to try the `image` and `cli` jobs without a release. The version is the one the files hold (`release-version.ts current`), and the jobs do everything a release does except publishing: both images are built and smoke-tested, the binaries and the npm package are built and checked, but nothing is tagged, nothing is pushed to GHCR and no draft is created. The binaries and the compose file stay as the artifact `release-files` for 7 days (to try the macOS ones on a Mac), next to `npm-package`. Run one before the first release, so the runner's QEMU, buildx and Bun setup is proven before a tag exists: once the tag exists, a job that fails can only be re-run on that tag. GitHub offers "Run workflow" only once `release.yml` is on `main`.

### esptool in the image

`docker/esptool-requirements.txt` pins esptool 5.7.0 and every package it pulls in, each with the SHA-256 of its files for both architectures, and `docker/esptool-build-requirements.txt` pins setuptools 84.2.1, the build backend of esptool's source archive. The image installs the second, then the first with `--no-build-isolation`, both with `pip install --require-hashes`, so no file enters the venv unchecked ([the decision](../decisions/tooling.md#esptool-in-the-image-is-pinned-by-hash-for-both-architectures)). To move to another esptool, for each of `linux/amd64` and `linux/arm64`: start the base image of `docker/Dockerfile`, install `python3-venv`, `pip install esptool==<version>` in a venv, take `pip freeze`, run `pip download --no-deps -r <freeze file>` there, and write each package with the `sha256sum` of its files (both architectures' wheels under one entry) into the file; then keep the esptool version of CI's `sim-e2e` job in step. A new esptool may need a newer setuptools (`requires` in its `pyproject.toml`): pin it the same way in `docker/esptool-build-requirements.txt`.
