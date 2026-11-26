# Development guide

For anyone setting up a working copy of boardyard to change it. It covers the toolchain, the commands that exist today, CI, and releases.

The repository is at the start of [the plan](../plan.md): it holds the specification, the plan, and the documentation tooling. The pnpm workspace, the packages, and their build, lint and test commands arrive with plan U1, which extends this guide.

## Setup

- Node.js 24 or newer (`engines.node` in `package.json`). The documentation scripts run as TypeScript directly on Node 24, which strips types natively, so nothing needs installing for them.
- git, on `PATH`.
- pnpm is optional today: `pnpm <script>` runs the scripts below, and `node` runs the same files directly.

## Commands

| Command | What it does |
|---|---|
| `pnpm docs:check`, or `node scripts/check-docs.ts [--base REF] [-v]` | Runs the documentation check against `origin/main` (else `main`). See [the documentation guide](documentation.md#the-check). |
| `pnpm docs:index`, or `node scripts/decisions-index.ts` | Regenerates `docs/decisions/README.md`. `--check` only verifies it. |
| `pnpm test:docs`, or `node --test "scripts/test/**/*.test.ts"` | Runs the tests of the documentation tooling. See [the testing guide](testing.md). |

The scripts use only `node:` built-ins and modern TypeScript that Node can strip: no `enum`, no `namespace`, no parameter properties, and imports name the `.ts` file. No TypeScript compiler is installed yet, so the scripts are not type-checked.

## CI

GitHub Actions workflows live in `.github/workflows/`.

| Workflow | Runs on | Jobs |
|---|---|---|
| `docs-contract.yml` | pull requests, pushes to `main` | `docs-contract` (timeout 5 min, on the self-hosted runner, see below): checks out with full history (`fetch-depth: 0`, so the merge base exists), sets up Node 24, and runs the `Documentation contract` step: `node scripts/check-docs.ts --base origin/<base branch>` on a pull request, `--base <commit before the push>` on `main`, or `HEAD~1` with a notice when that commit is not in the history (the branch was just created, or `main` was force-pushed). Then it runs the documentation tooling tests, also when the check failed. |

Jobs run on the repository's self-hosted runner (`runs-on: [self-hosted, Linux, X64]`, today the machine `hp600g1`), because GitHub-hosted runners are not available on this account; see [the decision](../decisions/docs.md#ci-runs-on-the-self-hosted-runner). When that runner is offline, jobs wait in the queue instead of failing. The runner needs git; `actions/setup-node` installs Node 24 into its tool cache.

The documentation check is not a required status check yet; see [the decision](../decisions/docs.md#the-documentation-check-is-not-a-required-status-check-yet).

## Releases

There is no release automation in the repository yet. [The plan](../plan.md) describes the intended setup in plan KTD21 and plan U20.
