# Documentation contract decisions

Decisions taken while building the documentation contract: the check script, the ownership map, and the decisions index. How the contract works is in [the documentation guide](../guides/documentation.md).

## Documentation is written by hand and the check only enforces that it changes

Status: decided

The documents say what a feature is for, what users see, and why it works the way it does. Code can produce none of that. The check therefore proves only that the owning document changed with the code, and review checks that it is true.

**Rejected:** generating documentation from the code, because generated text describes structure (signatures, files) rather than behaviour and intent, and it cannot record rejected alternatives.

## The documentation tooling is TypeScript run directly by Node 24, with no dependencies

Status: decided

The scripts in `scripts/` use only `node:` built-ins and TypeScript that Node 24 runs by stripping types. They run on a fresh clone and in CI with `node` alone, before and without `pnpm install`, and they are written in the language of the rest of the repository.

**Rejected:** Python scripts, because they would add a second toolchain to a TypeScript repository. **Rejected:** scripts that import workspace packages or npm dependencies, because the check would then need an install step and could not run before the workspace exists.

## The documentation tooling is tested with node:test, not Vitest

Status: decided

`node:test` ships with Node, so the tests of the check run with the same zero-install setup as the check itself.

**Rejected:** Vitest, which the product packages will use (plan U1), because it would make the documentation tooling depend on an install.

## The check runs in CI on pull requests and on pushes to main, not as a pre-commit hook

Status: decided

The check looks at the whole branch since the merge base. A pull request is where code and its documentation must meet; a single commit is not. It also runs on every push to `main`, against the commit before the push: the integrity checks cover the whole tree, so two pull requests that each pass (one removes a heading, the other links to it) can still break `main` together, and every later pull request would then fail for a reason it did not cause.

**Rejected:** a pre-commit hook, because it would block a code-only commit whose documentation comes in the next commit of the same pull request. **Rejected:** pull requests only, because without a required, up-to-date branch rule nothing stops two passing pull requests from breaking `main` together.

## SKIP_DOCS_CHECK works locally and is ignored in CI

Status: decided

The skip exists for work in progress on a developer's machine. When the `CI` variable is set the check ignores it and says so.

**Rejected:** honouring the skip everywhere, because one environment variable in a workflow would switch the contract off unnoticed.

## Ownership rules use carve-outs instead of lists of files

Status: decided

A rule matches a whole directory, minus the sub-parts other rules own (regex lookaheads), so a new file is owned from its first line. Only `scripts/` lists files by name, because its files have unrelated owners.

**Rejected:** listing owned files by name, because every new file would start unowned and the check would pass silently.

## Version-only bumps need no documentation, documented pins do

Status: decided

A change where every line differs only in a version (a GitHub Action ref, a dependency pin, a package's own `version`, and the compose image line a release's version pull request changes) is removed from the source side. Versions the documentation states, such as the Node and pnpm versions, are not filtered. If the filter fails on a file, the check fails rather than letting the file through.

**Rejected:** no filter, because automated dependency bumps would each need a meaningless documentation edit. **Rejected:** ignoring whole manifest files, because a real change to scripts or dependencies would then slip through.

## Test files are left out of the source side

Status: decided

Tests describe behaviour rather than change it, so a test-only change needs no documentation. The repository keeps tests in separate files (`test/` directories, `*.test.ts`), never inline in production code, so a path pattern finds all of them.

**Rejected:** treating tests as sources, because a pull request that only adds tests would need a documentation edit.

## The catch-all rule needs a new feature document

Status: decided

Code under `packages/*/src/` or `firmware/` that no rule owns needs a feature document added on the branch, plus a new rule. Moving a document with `git mv` does not count as new.

**Rejected:** accepting any edit under `docs/features/`, because a blank line in an unrelated document would satisfy it.

## The decisions index is generated

Status: decided

`docs/decisions/README.md` is written by `scripts/decisions-index.ts` and the check fails when it is stale. Agents read the index to find out whether a question was settled already.

**Rejected:** a hand-kept index, because it goes stale, and a stale index answers "no such decision" for one that exists.

## Planning decisions stay in the plan; implementation decisions go to docs/decisions

Status: decided

The Key Decisions and KTDs in `docs/plan.md` were made before any code existed and are cited by the GitHub issues. They stay there. A decision made while implementing a unit is recorded in `docs/decisions/<domain>.md`.

**Rejected:** copying every plan decision into `docs/decisions/` now, because two copies of each decision would drift apart.

## Feature documents are written with the code, not ahead of it

Status: decided

The ownership map already covers every source path the plan names (a test keeps it so), but no feature document exists until its code does. The documents describe what is true, and before the code exists only the plan is true.

**Rejected:** writing feature documents for planned features now, because they would describe behaviour that does not exist.

## Plan citations use plan IDs, not section numbers

Status: decided

The plan has no numbered sections; it has stable IDs (`R`, `U`, `KTD`, `AE`, `Q`). A citation is written `plan KTD9` or `plan U12`, and the check verifies that the ID exists.

**Rejected:** citing sections by number (`plan §4.2`), because the plan has none.

## The documentation check is not a required status check yet

Status: superseded

Replaced by [CI checks are required on main, except the end-to-end suite](#ci-checks-are-required-on-main-except-the-end-to-end-suite).

The workflow runs on every pull request, but merging is not blocked by it. While the repository was private, the account's GitHub plan offered no branch protection or rulesets for it. The repository is public now, where both are available; making the check required is the owner's step in a ruleset.

**Rejected:** changing repository settings from this change, because that is the owner's decision and outside the repository's files.

## CI checks are required on main, except the end-to-end suite

Status: decided (#131, #187)

Since the repository became public, the repository ruleset `main` (on the default branch, enforced) requires the checks `scope`, `checks`, `firmware`, `image`, `conventional-commits` and `docs-contract`, each from GitHub Actions, before anything reaches `main`. The branch need not be up to date with `main` first, because squash merges of unrelated pull requests rarely conflict and the run of the push to `main` tests the result. A job skipped by its `if:` counts as passed, which is what a version-only change needs: its `firmware` and `image` are skipped ([the decision](tooling.md#a-version-only-change-skips-the-firmware-end-to-end-and-image-jobs-of-ciyml)). The ruleset also blocks force pushes to `main` and deleting it, because every change reaches `main` as a squash merge and the history of `main` is what the releases list.

**Rejected:** requiring `sim-e2e`, because its check is named after the matrix entry (for example `sim-e2e (esp32s3, cleanup mcp)`), and a version-only change skips the job before the matrix expands, so it reports only `sim-e2e`, and the required name would never arrive. Its failure still turns a pull request back into a draft ([CONTRIBUTING.md](../../CONTRIBUTING.md#pull-requests)). **Rejected:** a bypass for the owner, because the owner can still change the ruleset when a check is broken, and a bypass would make a merge past red checks one click.

## CI runs on the self-hosted runner

Status: superseded

Replaced by [CI runs on GitHub-hosted runners](#ci-runs-on-github-hosted-runners).

The workflow runs on the repository's self-hosted runner (`[self-hosted, Linux, X64]`), because GitHub-hosted jobs on this account are not started ("recent account payments have failed or your spending limit needs to be increased"). The repository is private, so only its collaborators can start jobs on that machine. Before the repository becomes public, pull requests from forks must not reach this runner: either move the jobs back to GitHub-hosted runners or require approval for workflows from outside contributors.

**Rejected:** GitHub-hosted `ubuntu-24.04`, because its jobs do not start on this account.

## CI runs on GitHub-hosted runners

Status: decided

Every job of every workflow runs on `ubuntu-24.04`, a GitHub-hosted x64 runner, and the repository has no self-hosted runner. The repository is public: a pull request from a fork runs the workflows of its own branch, so it can change `runs-on` and send any code to any runner the repository has, and a self-hosted machine keeps what one job leaves behind for the next. Standard GitHub-hosted runners are free for public repositories, which is what [the decision this replaces](#ci-runs-on-the-self-hosted-runner) lacked, and each job gets a fresh machine, so nothing a job does outlives it. The cost is that nothing stays between runs: the pnpm store, the Docker build cache and the ESP-IDF image are downloaded again (the idle firmware still comes from the Actions cache), and the jobs of a run no longer wait for each other on one machine.

**Rejected:** keeping the self-hosted runner and requiring approval for workflows from outside contributors, because the approval is a click away from running a stranger's code on a machine in the owner's network, and it leaves every contributor's pull request waiting on the owner. **Rejected:** `ubuntu-latest`, because the image would move to a new Ubuntu without a change in the repository.

## The root README summarises for strangers and links to the owning documents

Status: decided (#114)

The repository becomes public, and its first readers do not know boardyard: a README that only links into `docs/` does not tell them what the farm does, what it runs on or how to start. So the root `README.md` may summarise what boardyard does, its hardware and a quick start, each summary linking to the document that owns the fact, which stays the one place to change it. The rest of the style rules still hold there: what is true now, no roadmap.

**Rejected:** keeping the README a list of links, because a stranger landing on the repository could not tell what it is for without opening several documents.

## No path-scoped agent rule file

Status: postponed

`AGENTS.md` holds the "you changed, you must also update" table and is small enough for agents to read whole.

**Rejected:** a `.claude/rules/` file that restates the table for edited paths, because it would be a third copy of the map that nothing checks; reconsider if agents miss the table in practice.
