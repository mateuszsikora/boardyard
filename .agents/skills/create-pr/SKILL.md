---
name: create-pr
description: Opens a pull request in the boardyard repository (mateuszsikora/boardyard) following its own conventions, or rewrites the title and description of an existing one. Use when asked to open, create or ship a PR, to push work for review, or to rewrite a PR's title or description in boardyard. Prefer it over generic PR or commit-push-PR skills in this repository.
allowed-tools: Bash(gh auth status), Bash(gh repo view *), Bash(gh pr list *), Bash(gh pr view *), Bash(gh pr diff *), Bash(gh pr checks *), Bash(gh pr create *), Bash(gh pr edit *), Bash(gh issue list *), Bash(gh issue view *), Bash(gh label list *), Bash(git status *), Bash(git fetch origin *), Bash(git log *), Bash(git show *), Bash(git diff *), Bash(git rev-list *), Bash(git rev-parse *), Bash(git merge-base *), Bash(git merge-tree *), Bash(git ls-remote *), Bash(git branch --show-current), Bash(git branch -r --contains *), Bash(git branch -m feat/*), Bash(git branch -m fix/*), Bash(git branch -m perf/*), Bash(git branch -m refactor/*), Bash(git branch -m docs/*), Bash(git branch -m test/*), Bash(git branch -m build/*), Bash(git branch -m ci/*), Bash(git branch -m chore/*), Bash(git branch -m revert/*), Bash(git switch -c *), Bash(git add *), Bash(git commit *), Bash(git worktree add --detach /tmp/boardyard-pr/*), Bash(git worktree remove --force /tmp/boardyard-pr/*), Bash(git worktree prune), Bash(env -u SKIP_DOCS_CHECK node scripts/check-docs.ts*), Bash(node scripts/*), Bash(node --test *), Bash(pnpm docs:*), Bash(pnpm lint*), Bash(pnpm typecheck*), Bash(pnpm test*), Bash(pnpm build*), Bash(pnpm exec biome check *), Bash(pnpm exec vitest run *), Bash(pnpm exec tsc -p tsconfig.json), Bash(pnpm --filter @boardyard/server --filter @boardyard/cli typecheck), Bash(pnpm --filter @boardyard/server typecheck), Bash(pnpm commits:check), Bash(pnpm install --frozen-lockfile --offline), Bash(gh pr ready * --undo), Bash(actionlint .github/workflows/*), Bash(command -v actionlint), Bash(mkdir -p /tmp/boardyard-pr), Bash(mktemp -d /tmp/boardyard-pr/*), Bash(git stripspace), Bash(diff - /tmp/boardyard-pr/*), Bash(cat /tmp/boardyard-pr/*), Read, Grep, Glob, Write(//tmp/boardyard-pr/**), Write(//private/tmp/boardyard-pr/**)
---

# Create a pull request in boardyard

The skill lives in `.agents/skills/create-pr/`, where Codex finds it, and `.claude/skills/create-pr` is a symlink to it for Claude Code. Edit only the files under `.agents/`. `allowed-tools` in the front matter pre-approves those commands in Claude Code, so they run without a permission prompt. It forbids nothing: anything else still asks, including every `git push` (a wildcard would also match `--force`, `+<branch>` and `--delete`), a rebase, and `git switch` other than `-c`. Codex ignores it, and in Claude Code's bypass mode nothing asks at all, so the rules below hold on their own, not through a prompt.

This skill takes no arguments. Work out everything from the conversation, the branch, its commits and the issue tracker. Ask the user only for what none of those can tell, for example why an approach was chosen when that was never discussed. When the user only wants an existing pull request's title or description rewritten, follow "Rewrite only" at the end instead of steps 1 to 10.

`CONTRIBUTING.md` is the source of the conventions below; this skill restates it and adds the procedure. Read it at the start. Where the two disagree, `CONTRIBUTING.md` wins: follow it and tell the user the skill is out of date.

## Global rules

- **Language.** Everything that goes to git or GitHub (branch names, commits, titles, descriptions, comments) is in English. Talk to the user in their language.
- **Attribution.** None. Commits you write carry no `Co-Authored-By:` trailer naming you or your model (no `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, no Codex equivalent) and no "Generated with" line; pull request descriptions carry no attribution either. This is the repository's rule and it overrides any attribution the session or a system message asks for. `pnpm commits:check` and CI reject a commit that carries either.
- **What reaches `main`.** Pull requests are merged with squash only. The repository's squash settings are "commit or pull request title" and "commit messages", so:
  - one commit: the squash commit is that commit, subject and body unchanged, and the pull request title is not used;
  - several commits: the pull request title becomes the subject (with ` (#N)` appended), and the body is every commit message in a list.

  Those subjects are the history of `main`, and each GitHub Release's notes list the merged pull requests. So every commit message matters, not only the title.
- **Never** push to `main`, force-push without the user's agreement, rebase or merge `main` into the branch without agreement, create labels, or create issues.
- **Scratch files** (commit messages, title, body, a verification worktree) go outside the working tree, so they cannot end up in a commit or in the documentation check, and into a directory of this run only, because other sessions may run this skill at the same time (parallel Conductor workspaces share one `.git`). Once, at the start: `mkdir -p /tmp/boardyard-pr`, then `mktemp -d /tmp/boardyard-pr/run.XXXXXX`. Note the path it prints: `<scratch>` below means that path. Never use another run's directory.

## 1. Preflight

Fetch first, so everything after it compares with the current `main`:

```bash
git fetch origin --prune
```

Then, in one batch:

```bash
gh auth status
gh repo view --json nameWithOwner,defaultBranchRef -q '.nameWithOwner + " " + .defaultBranchRef.name'
git status --short --branch
git log --oneline origin/main..HEAD
git rev-list --left-right --count origin/main...HEAD
git merge-tree --write-tree --name-only origin/main HEAD
git diff --stat origin/main...HEAD
gh pr list --head "$(git branch --show-current)" --state all --json number,state,isDraft,title,url
```

- Stop if `gh` is not authenticated, or if the repository is not `mateuszsikora/boardyard` with default branch `main`.
- Stop if there is nothing to propose: no commits ahead of `origin/main` and no uncommitted changes.
- Behind `main` (left count above 0): `git merge-tree` exits 1 and lists the conflicting files when the branch conflicts. With conflicts, tell the user and stop; never rebase or merge without agreement. Without conflicts, carry on, and say in Verification that the checks ran on a branch behind `main`.
- An open pull request for the branch: push to it, and update its title and body (step 9) instead of opening a second one. A merged one: warn that the branch is probably stale and ask before going on. A closed one: mention it and open a new one.

## 2. Gather context

- Read the full diff (`git diff origin/main...HEAD`, plus uncommitted changes) and every commit message (`git log --format='%H%n%B' origin/main..HEAD`).
- Go back over the conversation for the why: the problem, the alternatives that were rejected and why, measurements, what the user decided. These feed Decisions and Verification.
- Find the issue yourself, in this order, and stop at the first hit:
  1. the number in the branch name (`feat/4-lease-engine` → #4);
  2. `Closes #N` or `Refs #N` in the commits;
  3. the conversation;
  4. the plan unit the change implements: issue titles end with the unit ID, so `gh issue list --state all --limit 100 --json number,title,milestone,state` and match `(U9)`; otherwise match the issue titles against what the change does.

  Then `gh issue view N`. Never invent an issue, and never ask the user to create one. When none fits, say so in the report.
- Compare the change with the issue body (Files, Approach, Test scenarios, Verification): note which items this branch does. Everything done → `Closes #N`. Part of it → `Refs #N`, and the rest goes into Notes.

## 3. Verify

Run only the checks for what the branch touches, never the full `pnpm lint`, `pnpm typecheck` and `pnpm test` for a change that the narrower commands cover: CI runs the full set after the push (step 9; a version-only change skips the firmware, image and end-to-end jobs). The section "Checks before a push" of `docs/guides/development.md` maps changed files to checks; the table below adds what to read in the output of the checks this skill relies on. Read the output, not only the exit code. Never claim a check passes unless you ran it in this session, on the state that is pushed (step 6 says when to run them again).

| The change touches | Run | Read in the output |
|---|---|---|
| anything | `env -u SKIP_DOCS_CHECK node scripts/check-docs.ts` (add `-v` to list the files) | `docs-check: N changed files since origin/main (<sha>), each with the documentation it needs`. N counts committed, uncommitted and untracked changes, test files included. `<sha>` is the first 12 characters of `git merge-base origin/main HEAD`, which equals `origin/main` only when the branch is not behind. On failure each line is `✗ <path>: … [rule]`, and the fix is the document the rule names. |
| `scripts/` | `node --test "scripts/test/**/*.test.ts"` (the same as `pnpm test:docs`) | `ℹ fail 0` and the test count. It takes about a minute, because each test builds a temporary git repository. |
| `docs/decisions/` | `node scripts/decisions-index.ts --check`; regenerate with `node scripts/decisions-index.ts` | exit 0. The documentation check runs it too. |
| `.github/workflows/` | `actionlint .github/workflows/<file>` if `command -v actionlint` finds it | Workflows only really run on GitHub, after the push (step 9). |
| `package.json` scripts | each changed script through `pnpm <script>` | the script's own output |
| code, tests, configuration, `firmware/`, `docker/` | every row of "Checks before a push" in `docs/guides/development.md` that matches the changed files: Biome on the changed files, the type check and Vitest projects of the touched packages and of those that import them, or the full `pnpm lint`, `pnpm typecheck`, `pnpm test` for `packages/shared/` and root configuration | each exits 0. Biome prints `Checked N files`, Vitest the test count. That section is the mapping; follow it rather than a copy here. |
| every branch, after committing (step 6) | `node scripts/check-commits.ts --title "$(cat <scratch>/title.txt)"` once the title is written (step 8) | `commits-check: N commits since origin/main and the title follow the commit rules`. On failure each line is `✗ <sha> "<subject>": <problem>` or `✗ title "<title>": <problem>`. CI runs the same check (`.github/workflows/commits.yml`). |

Run `pnpm install --frozen-lockfile --offline` first if `node_modules` is missing or stale. Do not guess commands that are not in the Commands table or in "Checks before a push" of `docs/guides/development.md`.

Traps:

- `SKIP_DOCS_CHECK=1` in the environment makes the documentation check print `docs-check: skipped (SKIP_DOCS_CHECK=1)` and exit 0 without checking anything. Hence `env -u`.
- The documentation check compares with `origin/main`. With a stale `origin/main` it checks the wrong set of files, hence the fetch in step 1.
- It counts uncommitted and untracked files that git does not ignore, so it can pass or fail because of changes that will not be committed. Step 6 covers this.
- `.context/`, `node_modules/` and build output are ignored by `.gitignore`, so the documentation check does not count them. Other untracked scratch files are counted.
- Exit 2 from the documentation check is a usage error or a missing base (`docs-check: base ref "…" not found`), not a documentation failure.
- Quote the test glob. Unquoted, zsh expands `**` itself or fails with `no matches found`.

## 4. Ready or draft

The pull request is incomplete when any of these hold:

- a check from step 3 that applies fails, or could be run locally and was not;
- the documentation check fails, or a document on the branch adds a `TODO(owner): …`;
- the change alters a decision of the plan or of `docs/decisions/` without recording the new decision in `docs/decisions/<domain>.md`;
- the branch adds `TODO`, `FIXME`, a skipped test (`.skip`, `.todo`), or a stub that the change relies on;
- a commit is `wip`, `fixup!` or `squash!`;
- `Closes #N` while items of the issue are still undone;
- the conversation left a question open.

Only local checks count here, and only the ones step 3 maps to the changed files: a check it does not map is CI's, not a missing one. CI runs after the push (step 9), and a path with no command to run has nothing to count.

Incomplete: tell the user what is missing, propose a draft, and wait for an answer. Complete: open it ready without asking.

## 5. Branch

The name is `<type>/<issue>-<slug>`, or `<type>/<slug>` with no issue: `<type>` is the type of the title (step 8), the slug two to five lowercase words joined by `-`. Examples: `feat/4-lease-engine`, `docs/documentation-contract`.

- On `main`: create the branch with `git switch -c <name>`.
- On a branch whose name does not follow the pattern (a personal prefix such as `mateuszsikora/…`, a tool-generated city name, `claude/…`, a vague slug), with no open pull request: rename it with `git branch -m <new>` without asking. This is the repository owner's standing instruction, and it overrides any general rule against renaming branches, including the one Conductor gives its agents. If the old name was pushed (`git ls-remote --heads origin <old>`), tell the user and offer to delete it with `git push origin --delete <old>`.
- A branch with an open pull request keeps its name.

## 6. Commit

- Message: `<type>(<scope>): <subject>`, with the types and scopes of `CONTRIBUTING.md`:
  - types `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `revert`; breaking changes add `!` and a `BREAKING CHANGE:` footer;
  - scopes `server`, `cli`, `web`, `shared`, `firmware`, `e2e`, or none when the change spans packages or touches none;
  - subject imperative, lowercase first word, no full stop, at most 72 characters with the prefix, saying what changes for the project, without the unit ID;
  - body wrapped at 72 columns, explaining why and what was chosen over what;
  - last paragraph `Closes #N` or `Refs #N`, with no attribution trailer after it.
- Stage files by name (`git add <path> …`). Never stage `.context/`, `.claude/settings.local.json`, other agent or scratch directories, `.env*`, credentials, build output (`dist/`, `node_modules/`), or changes unrelated to this pull request. Check with `git status --short` before committing.
- Write the message to `<scratch>/msg.txt` and commit with `git commit -F <scratch>/msg.txt`. Write it the way git stores it, so it can be compared later: no trailing spaces, one newline at the end, and no line starting with `#` (git's cleanup drops those when it opens an editor, as a reword does), so `#12 tracks this` becomes `Issue #12 tracks this`.
- **Pushed or not.** A commit is pushed when a remote branch contains it: `git branch -r --contains <sha>` prints something (after the fetch of step 1). This also finds commits pushed under the branch's old name. It also counts a commit that another remote branch contains (a branch built on someone else's pull request); that is deliberate, because rewriting it would fork that history too, so ask first.
- Reword commits that break the rules and are not pushed yet, without asking:
  - the last commit: `git commit --amend -F <scratch>/msg.txt`;
  - an older one: if `git rev-list --merges "$(git merge-base origin/main HEAD)"..HEAD` lists anything, ask the user. Otherwise, with `<sha7>` the first 7 characters of the full SHA:

    ```bash
    env GIT_SEQUENCE_EDITOR="sed -i.bak 's/^pick \(<sha7>[0-9a-f]*\) /reword \1 /'" \
      GIT_EDITOR="cp <scratch>/msg.txt" \
      git rebase -i "$(git merge-base origin/main HEAD)"
    ```

    The rebase starts from the merge base, so the branch stays on the same commit of `main` and only the message changes. The prefix match holds whatever abbreviation length git uses in the todo list. Write the SHA into the command literally: from a shell variable, zsh reads `$SHA[0-9a-f]` as an array subscript (use `${SHA}`). Reword one commit per run. The commit keeps its position but gets a new SHA: find it with `git log --format='%h %s' "$(git merge-base origin/main HEAD)"..HEAD`, then confirm the whole message with `git log -1 --format=%B <new-sha> | git stripspace | diff - <scratch>/msg.txt`. Any difference means the `sed` matched nothing or the message was changed on the way, so do not report the commit as fixed. If the rebase stops for any reason, run `git rebase --abort` and tell the user.
- Pushed commits are rewritten only with the user's agreement, followed by a force push (step 7). Without it, say in Notes which commit message the squash merge must fix.
- **Verify what is committed.** If `git status --short` still lists changes after the commit (work left out on purpose, scratch files), the step 3 results may depend on them. Run the step 3 checks again on the committed state, in a temporary worktree that leaves the user's changes alone:

  ```bash
  git worktree add --detach <scratch>/verify HEAD
  ```

  Run the checks with `<scratch>/verify` as the working directory (the scripts find the repository from it, so this takes a `cd`). Run `pnpm install --frozen-lockfile --offline` there first: a new worktree has no `node_modules`, and the shared pnpm store makes this quick. If `--offline` fails because the branch adds a package the store does not have yet, run `pnpm install --frozen-lockfile` (it needs the network and asks first); that is not a failed check. Report those results. Remove the worktree with `git worktree remove --force <scratch>/verify` whatever happened, also after a failure, then `git worktree prune`: the `.git` is shared, so a leftover worktree shows up in every workspace.

## 7. Push

`git push -u origin <branch>`. Never push to `main`. A rewritten history needs the user's agreement and then `git push --force-with-lease`.

## 8. Title and description

**Title.** Conventional Commits, as in step 6: imperative, saying what changes for the project. A branch with one commit: the title is that commit's subject, word for word, so at most 72 characters. Several commits: at most 66 characters, because GitHub appends ` (#N)` to the squash subject.

| Avoid | Prefer |
|---|---|
| `update leases/engine.ts` | `feat(server): queue lease requests until a board frees up` |
| `fix tunnel bug` | `fix(server): keep the RFC2217 tunnel open across a board reset` |
| `docs changes` | `docs: document how agents release leases` |
| `feat(cli): MCP server (U33)` | `feat(cli): expose leases and boards as MCP tools` |
| `chore: misc CI fixes` | `ci: run the documentation check on pushes to main` |

**Description.** Fill `.github/pull_request_template.md`:

- Opening paragraph or two: the outcome first, what changes for the project, then `Closes #N` or `Refs #N` on its own line.
- **Changes**: grouped by meaning, not a list of files.
- **Decisions**: each as **the choice**, the rejected alternative, and why. Decisions recorded in `docs/decisions/` link there instead of repeating them.
- **Verification**: the exact commands from step 3 and their results, with numbers (test counts, the `docs-check` line, durations), and what was not verified locally because CI covers it (the checks step 3 did not need, workflows before their run on GitHub) or because it needs a real board.
- **Notes**: out of scope with issue numbers, follow-ups. For a draft, what is missing comes first.
- **Documentation**: tick the boxes that hold and fill in the `…`. Keep exactly one of "The documents this changes say what is now true" (naming the documents) and "No behaviour changes, so no documentation" (saying why), and delete the other. On a branch behind `main`, leave "passes on this branch, after the latest merge of the base branch" unticked and say why in Verification. This section is never deleted.
- Delete empty sections and every template comment.

Style: specific and checkable (SHAs, versions, counts, paths); plain words, without "comprehensive", "robust", "seamless", "enhance" or emoji; no hard line wrapping; length in proportion to the change.

Before submitting, check that:

- [ ] the title follows the format and its length limit, and with one commit it equals that commit's subject (`node scripts/check-commits.ts --title "$(cat <scratch>/title.txt)"` passes);
- [ ] every commit on the branch follows step 6;
- [ ] the description is understandable without this conversation;
- [ ] every verification claim was run in this session, on the committed state;
- [ ] `Closes` or `Refs` is right for how much of the issue is done;
- [ ] the attribution rule is respected: no `Co-Authored-By:` trailer naming an agent in any commit, and no attribution in the description;
- [ ] everything is in English.

## 9. Create or update

Write `<scratch>/title.txt` and `<scratch>/body.md` with your file-writing tool (or a quoted heredoc, `cat > … <<'EOF'`), then:

```bash
gh pr create --repo mateuszsikora/boardyard --base main --head <branch> \
  --title "$(cat <scratch>/title.txt)" \
  --body-file <scratch>/body.md \
  [--draft] [--label <label>] [--milestone "<milestone of the issue, if it has one>"]
```

Labels, only from `gh label list`, never new ones:

| Title type, or what the change touches | Label |
|---|---|
| `feat` | `enhancement` |
| `fix` | `bug` |
| `docs`, or a change to documentation only | `documentation` |
| anything else | none |

For an existing pull request: `gh pr edit <N> --title "$(cat <scratch>/title.txt)" --body-file <scratch>/body.md --add-label <label>`, plus `--milestone "<milestone>"` if the issue has one. If `gh pr edit` fails with "Projects (classic) is being deprecated", the whole command failed, so fall back to the REST API for each part:

```bash
gh api -X PATCH repos/mateuszsikora/boardyard/pulls/<N> -f title="$(cat <scratch>/title.txt)" -F body=@<scratch>/body.md
gh api -X POST repos/mateuszsikora/boardyard/issues/<N>/labels -f 'labels[]=<label>'
gh api -X PATCH repos/mateuszsikora/boardyard/issues/<N> -F milestone=<milestone number>
```

The milestone number comes from `gh api repos/mateuszsikora/boardyard/milestones --jq '.[] | "\(.number) \(.title)"'`.

Then wait for CI: `gh pr checks <N> --watch --fail-fast`, for at most 10 minutes. Run it with the tool's longest timeout (600000 ms in Claude Code) or in the background; macOS has no `timeout` command. Right after the push the workflow may not be registered yet: "no checks reported on the '<branch>' branch" is not a failure, so wait a few seconds and run it again. Exit 8 means checks are still pending. If a check fails on a pull request opened ready, turn it into a draft with `gh pr ready <N> --undo`, and report the failure. If CI is still running after 10 minutes, report it as pending and that turning the pull request into a draft on a failure is then up to the user. Never call CI green before it has finished.

## 10. Report

In the user's language:

- the pull request URL, and whether it is a draft and why;
- the branch name, and whether it was renamed (and from what);
- the title;
- the linked issue with `Closes` or `Refs`, or that none fit;
- the labels and the milestone;
- what was verified, with results, and what was not.

If the pull request is from a branch other than the one checked out, check it out (`git switch <branch>`) so the IDE and Conductor show it.

## Rewrite only

When the user asks only for a new title or description of an existing pull request (by number, URL, or "this PR"):

1. Read it: `gh pr view <N> --json number,title,body,state,isDraft,headRefName,baseRefName,commits,files,labels,milestone` and `gh pr diff <N>`.
2. Gather context as in step 2, from those commits and that diff instead of the local branch.
3. Write the title and description as in step 8. Verification quotes the CI results (`gh pr checks <N>`) and keeps claims from the old description only where CI or this session confirms them; say that nothing was run locally, unless the branch is checked out at the pull request's head and you ran step 3.
4. Update it as in step 9 (`gh pr edit`, or the REST fallback), the update only: no waiting for CI and no `gh pr ready --undo`, because nothing in the code changed. A failing check goes into Verification and the report. Commit nothing and push nothing.
5. Report as in step 10, saying that only the title and description changed.
