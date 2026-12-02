# Toolchain decisions

Decisions taken while setting up the workspace: package manager, compiler, linter and formatter, test runner, and the commit message check. How to use the toolchain is in [the development guide](../guides/development.md).

## Biome lints and formats code and JSON; Markdown and YAML are not formatted

Status: decided

One tool, `@biomejs/biome`, checks lint rules (the `recommended` preset), import order and formatting for TypeScript, JavaScript and JSON, configured in `biome.json`. It needs no plugins, and `pnpm lint` checks all of it in one pass. The formatter keeps the style the documentation tooling was written in: double quotes, semicolons, trailing commas, two spaces, lines up to 120 columns.

Markdown and YAML are excluded (`files.includes` in `biome.json`). Biome 2.6 formats Markdown, and on this repository it pads every table cell to the column width, so a one-cell edit would rewrite the whole table. The documents are written by hand ([the decision](docs.md#documentation-is-written-by-hand-and-the-check-only-enforces-that-it-changes)), and YAML is limited to the workflows and `pnpm-workspace.yaml`, which actionlint and pnpm check.

**Rejected:** ESLint with Prettier, because it is two tools and several plugins to keep in step for the same result. **Rejected:** formatting Markdown, because of the table rewrites above.

## Vitest projects are declared in vitest.config.ts, not vitest.workspace.ts

Status: decided

Plan U1 names a `vitest.workspace.ts`. Vitest 4 dropped that file, and Vitest 5 ignores it without a warning and runs the whole repository as one project. The projects (`packages/*`) are therefore listed in `test.projects` of the root `vitest.config.ts`, and rule C3 owns `vitest.config.ts` (root and per package) instead of `vitest.workspace.ts`.

**Rejected:** staying on Vitest 3, the last version that reads the workspace file (with a deprecation warning), because it would start the product on a test runner two majors behind.

## TypeScript 7 type-checks the workspace

Status: decided

`typescript` 7, the native compiler, is the current release. It only type-checks here (`noEmit`): Node strips types at run time, and the bundlers that later units add (Vite, `bun build`) compile TypeScript themselves. Nothing in the workspace uses the compiler's JavaScript API.

**Rejected:** TypeScript 6, because it is slower and older, and no tool in the workspace needs it. If a later dependency needs the compiler API, that is the moment to revisit this.

## Strict compiler settings for packages, plain strict for the documentation tooling

Status: decided

`tsconfig.base.json` turns on `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, and the settings that match Node's type stripping (`erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`). The root `tsconfig.json`, which type-checks `scripts/`, turns `noUncheckedIndexedAccess` off: the documentation tooling was written before a compiler was installed and indexes arrays and regex matches in about 50 places that are safe by construction.

**Rejected:** rewriting those 50 places in the scaffold, because it would change working, tested code for no behaviour change. **Rejected:** `exactOptionalPropertyTypes`, because every optional property passed through from library types then needs an explicit `| undefined`, for little gain.

## A package is type-checked once it has sources

Status: decided

Each package has its own `tsconfig.json` (the web package adds DOM and JSX settings), and the root `pnpm typecheck` runs `tsc` on the root project and then `pnpm -r --if-present run typecheck`. The stubs have no `typecheck` script: `tsc` fails with "No inputs were found in config file" (TS18003) on a project without files. The unit that adds a package's first source file adds `"typecheck": "tsc -p tsconfig.json"` to its `package.json`.

**Rejected:** placeholder source files in the stubs, because any file under `packages/*/src/` needs a feature document (rules F8, F10, F12, F14), and feature documents are written with the code ([the decision](docs.md#feature-documents-are-written-with-the-code-not-ahead-of-it)). **Rejected:** one root `tsconfig.json` over all packages, because the web package needs browser settings the server must not have.

## Commit messages are checked by a script of our own

Status: decided

`scripts/check-commits.ts` checks every commit subject of a pull request and its title against [the commit rules](../../CONTRIBUTING.md#commits), with Node alone, like the documentation tooling ([the decision](docs.md#the-documentation-tooling-is-typescript-run-directly-by-node-24-with-no-dependencies)). It also checks the rules that are specific to this repository's squash settings: with one commit the title must equal that commit's subject, and with several the title has at most 66 characters.

**Rejected:** commitlint, because it needs an install and a configuration that restates `CONTRIBUTING.md`, and it cannot compare the title with the commits. **Rejected:** a Marketplace action that checks the pull request title, because the title alone is not what reaches `main` when a pull request has one commit, and it would run third-party code on the self-hosted runner.

## CI installs pnpm with Corepack

Status: decided

`ci.yml` runs `corepack enable` after `actions/setup-node`, and Corepack installs the pnpm version that `packageManager` in `package.json` pins. Corepack ships with Node 24, so the only actions the workflows use are GitHub's own `actions/checkout` and `actions/setup-node`, and no third-party code runs on the self-hosted runner.

**Rejected:** `pnpm/action-setup`, because it is third-party code on the self-hosted runner for a job Node already does. Revisit when the workspace moves past Node 24: Node 25 and later no longer ship Corepack.

## Install scripts stay off unless a package needs one

Status: decided

pnpm 12 runs no dependency's install script unless `allowBuilds` in `pnpm-workspace.yaml` allows it, and fails the install (`ERR_PNPM_IGNORED_BUILDS`) when a dependency with one is not listed at all. `better-sqlite3` 13 ships prebuilt binaries for Linux (glibc and musl, x64 and arm64), macOS and Windows and has no install script, so it needs no entry. esbuild, which drizzle-kit pulls in, has one that only checks the binary its platform package already installed, so it is listed as `esbuild: false`: denied, and the install passes.

**Rejected:** allowing esbuild's script, because it would run third-party code on every install, also on the self-hosted runner, for no effect.

## Biome skips the generated migrations

Status: decided

`packages/server/drizzle/` holds what drizzle-kit generates: SQL files and JSON snapshots. Biome would reformat the JSON (it joins short arrays onto one line), and every later `db:generate` would rewrite those lines back, so each schema change would carry a formatting diff in files nobody edits. `biome.json` excludes the folder (`!packages/server/drizzle`).

**Rejected:** formatting the folder after each generate, because it is a step to forget and the files are never read by hand.

## The full end-to-end matrix runs in ci.yml, not in a nightly workflow

Status: decided (#20)

Plan U19 runs the end-to-end suite on esp32s3 for every pull request and on all four M1 chips nightly and on every push to `main`, and names a `nightly.yml` for the full matrix. The `sim-e2e` job of `ci.yml` already does both: its matrix is `["esp32s3"]` on a pull request and the four chips otherwise, and `ci.yml` has a nightly `schedule` (02:25 UTC) next to its `pull_request` and `push` triggers. The job takes the idle images from the `firmware` job of the same run, as plan U14 asks (the images are built in the same workflow as the tests, without cross-workflow artifacts). A separate nightly workflow would need the firmware job, the tool installation and the matrix a second time, or an artifact from another workflow.

**Rejected:** `.github/workflows/nightly.yml` with the four-chip matrix, because it would duplicate the job and the firmware build, and the two copies would drift.
