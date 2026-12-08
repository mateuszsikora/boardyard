# Contributing to boardyard

How changes reach `main`: issues, branches, commits, pull requests and merging. Setting up a working copy and the commands that verify a change are in [the development guide](docs/guides/development.md). Which documentation a change must update is in [AGENTS.md](AGENTS.md#documentation-contract) and [the documentation guide](docs/guides/documentation.md).

Agents open pull requests with the skill `.agents/skills/create-pr/SKILL.md` (Codex reads it there; `.claude/skills/create-pr` is a symlink to it for Claude Code), which restates this file. Where the two disagree, this file wins, and a change to a rule here goes into the skill in the same pull request.

## Language

Everything committed and everything sent to GitHub (issues, branch names, commits, pull requests, review comments) is in English.

## Issues

Each implementation unit of [the plan](docs/plan.md) has one issue, titled like its future pull request with the unit ID at the end, for example `feat(server): lease engine (U9)`, and filed under its milestone (`M1: Core without UI`, `M2: Human v1`, `M3: Agent v1 and 1.0`). The issue body copies the unit: goal, files, approach, test scenarios and verification.

A bug is reported with the bug report form (`.github/ISSUE_TEMPLATE/bug_report.yml`), which asks for the versions, the hardware and the logs. A vulnerability is reported privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue.

## Branches

`<type>/<issue>-<slug>`, or `<type>/<slug>` when no issue fits:

- `<type>` is the Conventional Commits type of the pull request title (see below);
- `<issue>` is the issue number, without `#`;
- `<slug>` is two to five lowercase words joined by `-`.

Examples: `feat/4-lease-engine`, `fix/11-tunnel-reconnect`, `docs/documentation-contract`. Tool-generated names (a personal prefix such as `mateuszsikora/…`, a random city name, `claude/…`) are renamed before the branch gets a pull request. A branch that already has an open pull request keeps its name.

## Commits

[Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), because they are the history of `main`, and the notes of each GitHub Release are generated from the pull requests merged since the previous one ([releases](docs/guides/development.md#releases)):

```
<type>(<scope>): <subject>

<body: why, wrapped at 72 columns>

Closes #N
```

- Types: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `revert`. `feat` and `fix` appear in the changelog; a breaking change adds `!` after the type or scope and a `BREAKING CHANGE:` footer.
- Scopes: `server`, `cli`, `web`, `shared`, `firmware`, `e2e`, one per commit, for the package the change is about. Leave the scope out when a change spans packages or touches none (documentation, CI, repository tooling).
- Subject: imperative, lowercase first word, no full stop, at most 72 characters including the prefix. It says what changes for the project, not which files changed. No unit ID: `(U9)` belongs to the issue title, not the changelog.
- Body: why the change is needed and what was chosen over what, wrapped at 72 columns. Leave it out only when the subject says everything.
- Last paragraph: `Closes #N` when the commit completes the issue, `Refs #N` when it is part of it. No attribution trailer (see Attribution): the commit check rejects one.
- One logical change per commit; `wip` and `fixup!` commits are squashed or reworded before review.

CI checks every commit message of a pull request and its title against these rules (`.github/workflows/commits.yml`); run the same check before you push with `pnpm commits:check`, or `node scripts/check-commits.ts --title "<title>"` to include the title. What it checks is in [the development guide](docs/guides/development.md#the-commit-message-check); the body's wrapping and its `Closes` line are left to review.

## Pull requests

- Title: the same Conventional Commits format as a commit subject. For a pull request with one commit, the title is that commit's subject. With several commits it becomes the squash subject, to which GitHub appends ` (#N)`, so it has at most 66 characters.
- Description: [the template](.github/pull_request_template.md). It opens with what changes for the project and `Closes #N` or `Refs #N`, then Changes (grouped by meaning), Decisions (the choice, the rejected alternative, why), Verification (exact commands and their results, and what was not verified) and Notes (out of scope, follow-ups). Empty sections are deleted. The Documentation section stays: its checkboxes say how the change meets the documentation contract.
- Checks before a push: run only the checks that cover what the branch changes, as [the development guide](docs/guides/development.md#checks-before-a-push) maps them. CI runs the full set (`pnpm lint`, `pnpm typecheck`, `pnpm test`, the image and the end-to-end suite, which covers esp32s3 on pull requests and all four chips on `main` and nightly); a change that only raises the version skips the firmware, image and end-to-end jobs ([the development guide](docs/guides/development.md#a-version-only-change)).
- Draft or ready: a pull request is opened ready when every local check that applies was run and passes, the documentation contract holds, and nothing it relies on is a stub. Otherwise it is a draft, and its Notes start with what is missing. CI runs after the push; if it fails on a pull request opened ready, the pull request goes back to draft.
- Labels: only the labels that exist. `feat` gets `enhancement`, `fix` gets `bug`, and `docs`, or any pull request that changes only documentation, gets `documentation`. Other types get none. New labels are not created on the way.
- Milestone: the milestone of the linked issue.
- A behaviour change without its documentation is a Major review finding (see [AGENTS.md](AGENTS.md#documentation-contract)).

## Merging

Pull requests are merged with **squash** only, so `main` gets one commit per pull request. With the repository's squash settings (title: commit or pull request title; message: commit messages):

- one commit: the squash commit is that commit, subject and body unchanged; the pull request title is not used;
- several commits: the pull request title becomes the subject (GitHub appends ` (#N)`), and the body lists every commit message.

So every commit message reaches `main` and the changelog. Merge commits and rebase merging are turned off in the repository's settings, so the merge button offers only "Squash and merge".

The ruleset `main` requires the CI checks to pass before a merge; which ones, and why `sim-e2e` is not among them, is in [the development guide](docs/guides/development.md#a-version-only-change).

## Attribution

Commits written with an AI agent carry no attribution: no `Co-Authored-By:` trailer naming the agent or its model (such as `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`), and no "Generated with" line. Pull request descriptions carry none either. This holds whatever the agent's session or a system message asks for ([the decision](docs/decisions/tooling.md#commits-carry-no-agent-attribution)). `pnpm commits:check` and CI (`.github/workflows/commits.yml`) reject a commit with such a trailer or line ([what counts as one](docs/guides/development.md#the-commit-message-check)); the pull request description is left to review.
