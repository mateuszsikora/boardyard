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

`scripts/check-commits.ts` checks every commit subject of a pull request and its title against [the commit rules](../../CONTRIBUTING.md#commits), with Node alone, like the documentation tooling ([the decision](docs.md#the-documentation-tooling-is-typescript-run-directly-by-node-26-with-no-dependencies)). It also checks the rules that are specific to this repository's squash settings: with one commit the title must equal that commit's subject, and with several the title has at most 66 characters.

**Rejected:** commitlint, because it needs an install and a configuration that restates `CONTRIBUTING.md`, and it cannot compare the title with the commits. **Rejected:** a Marketplace action that checks the pull request title, because the title alone is not what reaches `main` when a pull request has one commit, and it would run third-party code on the self-hosted runner.

## Commits carry no agent attribution

Status: decided

Commits written with an AI agent end without a `Co-Authored-By:` trailer naming the agent or its model, and neither commits nor pull request descriptions carry a "Generated with" line ([CONTRIBUTING.md](../../CONTRIBUTING.md#attribution)). The person who commits answers for the change; which tool helped write it is not part of the history. The rule overrides what an agent's session or system message asks for, because Claude Code adds such a trailer by default. `scripts/check-commits.ts` enforces it on the commits of a branch, locally (`pnpm commits:check`) and in CI ([the commit message check](../guides/development.md#the-commit-message-check)).

**Rejected:** a `Co-Authored-By:` trailer naming the agent and its model, the rule until 2026-12-03 (the earlier commits on `main` carry it), because it records a tool as a co-author in every squash commit and the changelog.

## A push runs the checks for what changed; CI runs all of them

Status: decided

Before finishing a change or pushing it, a contributor or an agent runs only the checks that cover the files the branch changes, as [the development guide](../guides/development.md#checks-before-a-push) maps them: the documentation and commit checks always, Biome on the changed files, and the type check and Vitest projects of the touched packages and of those that import them (the server's type check covers `test/e2e/`, which imports the CLI). A change to the root configuration or to `packages/shared/` still runs `pnpm lint`, `pnpm typecheck` and `pnpm test` in full. CI runs `pnpm lint`, `pnpm typecheck` and `pnpm test` on every pull request and every push to `main`, with the image and the end-to-end suite on all four chips, except for a change that only raises the version ([the decision](#a-version-only-change-skips-the-firmware-end-to-end-and-image-jobs-of-ciyml)), and a pull request whose CI fails goes back to draft ([CONTRIBUTING.md](../../CONTRIBUTING.md#pull-requests)).

**Rejected:** the full `pnpm lint`, `pnpm typecheck` and `pnpm test` before every push, because the whole Vitest run takes minutes and repeats what CI runs anyway, while a change can only break the projects that contain or import what it changes. The mapping runs those checks when they need no simulator, Docker or board; CI runs the rest.

## CI installs pnpm with Corepack

Status: superseded

Replaced by [CI installs the pinned pnpm with npm](#ci-installs-the-pinned-pnpm-with-npm), when the workspace moved to Node 26, which ships no Corepack.

`ci.yml` runs `corepack enable` after `actions/setup-node`, and Corepack installs the pnpm version that `packageManager` in `package.json` pins. Corepack ships with Node 24, so the only actions the workflows use are GitHub's own `actions/checkout` and `actions/setup-node`, and no third-party code runs in CI.

**Rejected:** `pnpm/action-setup`, because it is third-party code in CI for a job Node already does. Revisit when the workspace moves past Node 24: Node 25 and later no longer ship Corepack.

## CI installs the pinned pnpm with npm

Status: decided

The jobs of `ci.yml` and `release.yml` that install the workspace, and `docker/Dockerfile`, run `npm install -g --allow-scripts=pnpm "$(node -p 'require("./package.json").packageManager')"`. The value of `packageManager` in `package.json` (`pnpm@<version>`) is also a package npm can install, so the version stays pinned in that one place. npm comes with Node, so the workflows still need no action beyond GitHub's own for it. `--allow-scripts=pnpm` names the package whose install scripts may run, because npm warns about any other.

**Rejected:** installing Corepack from npm, because it is one more package to pin, only to download pnpm. **Rejected:** `pnpm/action-setup`, because it is third-party code in CI for a job npm already does, and the Dockerfile could not use it.

## by supports Node 24 while the workspace runs on Node 26

Status: decided

The workspace and the server need Node 26 (`engines.node` is `^26`), but the npm package of `by` keeps `>=24` in `packages/cli/package.json`, because it runs on the machines of its users, and Node 24 is still a supported LTS release. The type check uses the typings of Node 26 and would let through an API that Node 24 lacks, so the job `checks` of `ci.yml` also runs the CLI's tests on Node 24. The dependencies are those the job installed on Node 26, because `pnpm install` refuses a Node outside the workspace's `engines` (`engineStrict`). Vitest is started with `node`, so the step does not depend on the pnpm installed for Node 26.

**Rejected:** raising the CLI to `>=26`, because it would make users upgrade Node for nothing the CLI needs. **Rejected:** keeping `>=24` without the test, because only a user of the npm package would find a break.

## Install scripts stay off unless a package needs one

Status: decided

pnpm 12 runs no dependency's install script unless `allowBuilds` in `pnpm-workspace.yaml` allows it, and fails the install (`ERR_PNPM_IGNORED_BUILDS`) when a dependency with one is not listed at all. `better-sqlite3` 13 ships prebuilt binaries for Linux (glibc and musl, x64 and arm64), macOS and Windows and has no install script, so it needs no entry. esbuild, which drizzle-kit pulls in, has one that only checks the binary its platform package already installed, so it is listed as `esbuild: false`: denied, and the install passes.

**Rejected:** allowing esbuild's script, because it would run third-party code on every install, also in CI, for no effect.

## Biome skips the generated migrations

Status: decided

`packages/server/drizzle/` holds what drizzle-kit generates: SQL files and JSON snapshots. Biome would reformat the JSON (it joins short arrays onto one line), and every later `db:generate` would rewrite those lines back, so each schema change would carry a formatting diff in files nobody edits. `biome.json` excludes the folder (`!packages/server/drizzle`).

**Rejected:** formatting the folder after each generate, because it is a step to forget and the files are never read by hand.

## Every full CI run tests all four chips, in three jobs a chip

Status: decided

The `sim-e2e` job of `ci.yml` runs the end-to-end suite on all four M1 chips on every pull request, every push to `main` and nightly, except for [a version-only change](#a-version-only-change-skips-the-firmware-end-to-end-and-image-jobs-of-ciyml). Pull requests used to run esp32s3 alone, as plan U19 asks, so a failure on another chip showed only after the merge. Each chip's files are split into three groups, each a job on a runner of its own. As one job a chip, the suite decided how long CI took: 5.8 to 8.2 minutes for esp32s3 and 7.8 to 9.2 for esp32c3, the slowest, while every other job ended within about 2.5 minutes. Four files take about 90 % of that time, so the groups are listed by hand to be about equally long, and `scripts/test/ci-e2e.test.ts` fails when a file is in no group or in two, or when a chip is missing. The nightly run stays the `schedule` trigger of `ci.yml`, because the job takes the idle images from the `firmware` job of the same run, as plan U14 asks. The cost is 12 runners a run instead of one on a pull request and four on `main`: standard runners are free for a public repository, but the account's limit on concurrent jobs can make runs wait for each other.

**Rejected:** several files at a time on one runner, because the simulators would compete for its CPU and slow each other down, while another runner costs nothing. **Rejected:** `node --test --test-shard`, because it deals the files out by name and not by length, and puts the two longest in the same one of three shards. **Rejected:** esp32s3 alone on pull requests, because the jobs of the other chips run next to it and lengthen the run only by the difference between the chips. **Rejected:** `.github/workflows/nightly.yml`, because it would duplicate the job and the firmware build, and the two copies would drift.

## The full end-to-end matrix runs in ci.yml, not in a nightly workflow

Status: superseded (#20)

Replaced by [Every full CI run tests all four chips, in three jobs a chip](#every-full-ci-run-tests-all-four-chips-in-three-jobs-a-chip).

Plan U19 runs the end-to-end suite on esp32s3 for every pull request and on all four M1 chips nightly and on every push to `main`, and names a `nightly.yml` for the full matrix. The `sim-e2e` job of `ci.yml` already does both: its matrix is `["esp32s3"]` on a pull request and the four chips otherwise, and `ci.yml` has a nightly `schedule` (02:25 UTC) next to its `pull_request` and `push` triggers. The job takes the idle images from the `firmware` job of the same run, as plan U14 asks (the images are built in the same workflow as the tests, without cross-workflow artifacts). A separate nightly workflow would need the firmware job, the tool installation and the matrix a second time, or an artifact from another workflow.

**Rejected:** `.github/workflows/nightly.yml` with the four-chip matrix, because it would duplicate the job and the firmware build, and the two copies would drift.

## The arm64 image is built on the x64 runner under QEMU, with node_modules installed natively

Status: decided (#21)

Plan KTD21 builds the multi-arch image on native amd64 and arm64 runners. When this was decided the repository had one runner, a self-hosted x64 machine, and no GitHub-hosted arm64 runner was available on this account. The `image` job of `release.yml` therefore builds both architectures on one x64 runner with `docker buildx`, today GitHub-hosted `ubuntu-24.04` ([the decision](docs.md#ci-runs-on-github-hosted-runners)), and the arm64 half runs under QEMU, which the job installs from Ubuntu's `qemu-user-static`. What KTD21 wanted to avoid, a Node install under emulation, still does not happen: the first stage of `docker/Dockerfile` runs on the build machine's platform (`--platform=$BUILDPLATFORM`) and installs the workspace with `--cpu`, `--os` and `--libc` of the target. better-sqlite3 and `@serialport/bindings-cpp` ship the prebuilt binaries of every platform inside their packages, so the installed tree is the same for both architectures and is copied into the final stage. Only `apt-get` and `pip install` of ready wheels run emulated, and the smoke test of the arm64 image, which the job runs before it publishes; on a MacBook (M-series) the emulated amd64 build took about 55 s, against 24 s for the native arm64 one.

Revisit now that the repository is public and GitHub's `ubuntu-24.04-arm` runner is free for it: the build then splits into one job per architecture, merged into one manifest, as KTD21 describes.

**Rejected:** registering the farm's Raspberry Pi as an arm64 runner, because it would build on the machine that serves the farm and run CI jobs next to leased boards. **Rejected:** the whole build under QEMU, because the Node install is the slow part under emulation, which is the reason KTD21 gives for native runners.

## esptool in the image is pinned by hash for both architectures

Status: decided (#21)

`docker/esptool-requirements.txt` lists esptool 5.7.0 and the 15 packages it pulls in, each at the version pip resolved in the base image and with the SHA-256 of its files for `linux/amd64` and `linux/arm64`, and the image installs them with `pip install --require-hashes`. esptool itself is a source archive with the hash CI's `sim-e2e` job pins, and building it needs setuptools: with build isolation pip would fetch the newest setuptools without checking it, so `docker/esptool-build-requirements.txt` pins setuptools 84.2.1 by hash, the venv gets it first, and esptool is installed with `--no-build-isolation`. Two builds of the same tag then get the same tools, and a file changed on PyPI fails the build instead of entering the image. Every dependency has a wheel for both architectures, so nothing is compiled under emulation.

**Rejected:** `pip install esptool==5.7.0` alone, because its dependencies (cryptography, cffi, PyYAML among them) would float between builds. **Rejected:** Debian's `esptool` package, because Debian 13 ships esptool 4, and the esp driver needs esptool 5 ([the decision](boards.md#the-esp-driver-needs-esptool-5)).

## The CLI npm package is one bundled file with no dependencies

Status: decided (#21)

The npm package of the CLI (`@boardyard/cli` in the workspace) holds `dist/by.js`, which `bun build --target=node` bundles from `src/main.ts` with `@boardyard/shared`, `ws`, `smol-toml` and `zod` inside, as [the shared package decision](api.md#the-shared-package-ships-typescript-source-with-no-build-step) requires. Its `package.json` therefore lists those packages as development dependencies, and the packed package has no `dependencies`: `npm install` of the tarball adds one package and nothing else. `publishConfig.bin` points `by` at `dist/by.js` in the packed manifest, while `bin` stays `src/main.ts` in the workspace, where Node runs the TypeScript sources.

**Rejected:** keeping them as dependencies next to the bundle, because npm would install packages the bundle already carries, and `@boardyard/shared`, which is not on npm, would make the install fail.

## A release starts from the version the owner enters

Status: decided (#21)

Plan KTD21 releases with release-please, which keeps a release pull request open and computes the next version from the commit types on `main`. The owner wants to choose the version instead, as esp32-testing-library does: `prepare-release.yml`, run by hand with the version, writes it into the version files with `scripts/release-version.ts` and opens a normal pull request; when that pull request is merged, `release.yml` recognizes a push that only raises the version, tags that commit, builds and publishes the image, and creates a draft GitHub Release. Publishing the draft is the last, manual step. The version reaches `main` through the same review and checks as any change, and the release notes are GitHub's generated list of the merged pull requests, so there is no changelog file to keep. This also departs from docs/spec.md ("Releases and updates": semver, Conventional Commits, CHANGELOG and GitHub Releases generated automatically, e.g. release-please): versions are still semver and commits still Conventional Commits, but the version is chosen, and the GitHub Release notes take the place of a CHANGELOG.

The push is recognized by its content, not by its message, branch or labels: it must change exactly the version files, each only in its version, to a greater one. A version change mixed with other changes releases nothing. The tag is pushed with `GITHUB_TOKEN`, which starts no workflow, so `release.yml` builds the release in the same run rather than on a tag push.

**Rejected:** release-please (KTD21), because the version would follow from commit types rather than from the owner's choice, and it brings a manifest, a configuration and a pull request that stays open between releases. **Rejected:** a workflow that commits the version to `main` itself, because that bypasses the pull request and its checks. **Rejected:** a personal access token or GitHub App so that the tag push starts a workflow of its own, because it adds a stored credential for no gain.

## Releases before 1.0 are prereleases tagged with their exact version

Status: decided (#21)

Plan U20 asks for prereleases only before 1.0 (`0.x.y-…` image tags, no `X`, `X.Y` or `latest`). Versions stay plain `0.x.y` (`scripts/release-version.ts` takes `MAJOR.MINOR.PATCH` only): the draft of a `0.x` version is marked as a prerelease, and its image keeps only its exact tag. From 1.0.0 on, the image gets `X.Y`, `X` and `latest` when the owner publishes the release (`publish-release.yml`), so `latest` never points at a version still in draft. A `0.x` version already says that anything may change, and the CLI's version check compares plain versions ([the decision](api.md#the-client-range-ends-at-the-servers-minor)).

**Rejected:** semver prerelease versions such as `0.1.0-alpha.1`, because the suffix says nothing a `0.x` version does not, and every version comparison, the client range among them, would have to order prerelease parts. **Rejected:** pushing the floating tags with the exact one, because `latest` would then move before the release is published.

## M3 closes on its checks, not on a 1.0 release

Status: decided (#35)

Plan U35 ended M3 with the 1.0 release ("Release 1.0 is tagged after the checklist and the performance test pass"), and the spec's release plan says "Release 1.0 after M3". The owner chooses each version ([above](#a-release-starts-from-the-version-the-owner-enters)), the next release is 0.2.0, and 1.0 has no date. So U35, and with it M3, closes when the seven-board recording test and the hardware checks of M1 to M3 pass on the Raspberry Pi; which release becomes 1.0 is the owner's choice, made outside any unit. Until then releases stay `0.x` prereleases ([above](#releases-before-10-are-prereleases-tagged-with-their-exact-version)).

**Rejected:** keeping U35 open until 1.0, because a unit whose work is done would wait for a choice that is not part of it. **Rejected:** releasing the next version as 1.0.0 to close the unit, because the version would then follow from the plan rather than from the owner.

## The reference compose file takes BOARDYARD_INSECURE_OPEN from .env and refuses to start without it

Status: superseded (#21, #23)

Replaced by [BOARDYARD_INSECURE_OPEN is ignored, not refused](auth.md#boardyard_insecure_open-is-ignored-not-refused): with accounts the compose file needs no variable to start.

`docker-compose.yml` sets `BOARDYARD_INSECURE_OPEN: ${BOARDYARD_INSECURE_OPEN:?…}`, so the owner writes `BOARDYARD_INSECURE_OPEN=1` into `.env` before the first start, and without it `docker compose` stops with a message that says why, before any container starts. The server's own refusal (plan U4) would only show in the log of a container that `restart: unless-stopped` starts again and again.

**Rejected:** `BOARDYARD_INSECURE_OPEN: "1"` in the compose file, because copying the reference file would then accept an open server without the owner ever deciding to.

## The image is built and smoke-tested in every CI run

Status: superseded (#21, #113)

Replaced by [a version-only change skips the firmware, end-to-end and image jobs of ci.yml](#a-version-only-change-skips-the-firmware-end-to-end-and-image-jobs-of-ciyml), which keeps the image job for every other change.

The `image` job of `ci.yml` builds the image for the runner and runs the container smoke test on every pull request and push, so a dependency, a moved file or a Dockerfile change that breaks the image fails before it is merged, not when a release is cut. The runner's build cache keeps the dependency layers, so a run that changes none rebuilds only the source layers.

**Rejected:** building the image only in `release.yml`, because a broken image would then surface only after the version pull request is merged, with the tag already pushed.

## The image has no web UI until the web package is built

Status: superseded (#21, #25)

Replaced by [the web UI built in a stage of its own](web.md#the-image-builds-the-web-ui-in-a-stage-of-its-own-and-keeps-only-its-files).

Plan U20 puts the web build into the image. `packages/web` is still a stub with no sources and no build script (plan U24 creates the UI), so there is nothing to copy, and a build stage for it would run a build that does not exist. The unit that adds the web build adds its stage to `docker/Dockerfile` and its files to `docker/Dockerfile.dockerignore`.

**Rejected:** a placeholder page in the image, because the server does not serve static files yet either, and it would be code without a feature behind it.

## A version-only change skips the firmware, end-to-end and image jobs of ci.yml

Status: decided (#113)

A pull request or push whose only change raises the version, by the rule `release.yml` releases on (`scripts/release-version.ts classify`), runs `checks` of `ci.yml` and skips `firmware`, `sim-e2e` and `image`. Its tree differs from the last tested `main` only in the six version files, and on the single self-hosted runner CI had then, the full run cost a release about an hour: the pull request ran the image and the esp32s3 suite, its merge ran them again with all four chips, and `release.yml` queued behind that run, though its own `image` job builds and smoke-tests both architectures of the tagged tree. `checks` stays because the version is read at runtime and sets the client range the server accepts. Every other change, the nightly run, and any doubt (no base in the history, `classify` failing, the `scope` job failing) run everything, so a mistake in the detection costs time, not coverage. What the version-only run gives up is the end-to-end suite on the new version, whose handshake of `by` and the server only the unit tests of the client range cover before the tag; the next full run of `ci.yml` on `main` (the nightly run, or the run of a later push that is not version-only) runs it on all four chips against `main`, which then holds the new version, and the draft release waits for the owner, who publishes it after that run. That run tests `main`, not the tag: a commit merged after the tag is in it too, so a failure there may come from that commit. The image is still built and smoke-tested on every other pull request and push, for the reason of [the decision this replaces](#the-image-is-built-and-smoke-tested-in-every-ci-run).

**Rejected:** a `paths-ignore` filter on the version files, because it would skip the whole workflow, `checks` included, and with it any change confined to those files, such as a new dependency in a `package.json`: a path filter cannot tell a raised version from any other edit. **Rejected:** skipping `checks` too, because the bump changes what the server reports and accepts at runtime, and `checks` is cheap.

## Dependabot updates the npm packages and the GitHub Actions

Status: decided (#187)

`.github/dependabot.yml` keeps two ecosystems current: the npm packages of the pnpm workspace and the GitHub Actions of the workflows. Their bumps change only version lines, which the documentation check already treats as needing no documentation (`BUMPS` in `scripts/check-docs.ts`), so a Dependabot pull request passes every required check when the update itself works and its subject fits in 72 characters; the few that do not are reworded by hand ([the development guide](../guides/development.md#dependabot)). Minor and patch updates of npm come grouped in one weekly pull request and each major in its own, so a breaking release is reviewed alone; all Actions come in one. A version is proposed only 7 days after its release (`cooldown`), so a compromised or broken release has time to be pulled before it reaches the lockfile; security updates ignore the cooldown. The commit prefix is `build` or `ci` without a scope, because `scripts/check-commits.ts` knows no `deps` scope. The group names are short (`npm`, `actions`), because Dependabot titles a group with one update `<prefix>: bump <package> from <old> to <new> in the <group> group`, which has to fit in the 72 characters of the subject. Major updates of `@types/node` are ignored while the runtime is Node 26. In the generated release notes Dependabot's pull requests, which carry the label `dependencies`, come in a section `Dependencies` after the other changes (`.github/release.yml`), so the weekly bumps do not bury what changed for the users.

**Rejected:** the `docker` ecosystem for the Node image of `docker/Dockerfile`, because the image is named through the `NODE_IMAGE` argument rather than in its `FROM` lines, and its tag is stated in `docs/guides/install.md`, so each bump would fail the documentation check without an edit by hand. **Rejected:** the `pip` ecosystem for `docker/esptool-requirements.txt` and `docker/esptool-build-requirements.txt`, because they pin hashes for linux/amd64 and linux/arm64 only, esptool's hash is pinned in `sim-e2e` too, and moving esptool follows the steps of the release guide. **Rejected:** letting `scripts/check-commits.ts` accept longer subjects from `dependabot[bot]`, because the subjects are the history of `main` and the rule holds for everyone; the rare package name too long for it gets its commit reworded by hand. **Rejected:** leaving Dependabot's pull requests out of the release notes, because a dependency update, a security one above all, is part of what a release changes. **Rejected:** Renovate, because it needs an app or a workflow of its own, while Dependabot comes with the repository and also opens its security updates.
