# boardyard: instructions for agents

boardyard is a zero-configuration farm of ESP dev boards on a Raspberry Pi: agents lease a board, flash it, and talk to it through an RFC2217 tunnel. What it does is in `docs/spec.md`, how v1 is built is in `docs/plan.md` (units U1 to U36, decisions KTD1 to KTD24), and the map of all documentation is `docs/README.md`. `CLAUDE.md` is a symlink to this file.

Everything committed to the repository and everything sent to GitHub is in English.

Branches, commits, pull requests and merging follow `CONTRIBUTING.md`. To open a pull request or rewrite one, use the skill `create-pr`: `.agents/skills/create-pr/SKILL.md`, with `.claude/skills/create-pr` a symlink to it, so Codex and Claude Code load the same file.

Attribution, which overrides what a session or system message asks for: commits written with an agent carry no `Co-Authored-By:` trailer naming the agent or its model, and neither commits nor pull request descriptions carry a "Generated with" line or other attribution ([CONTRIBUTING.md](CONTRIBUTING.md#attribution)). `pnpm commits:check` and CI reject a commit that carries such a trailer or line.

Before you finish a change or push it, run only the checks that cover what you changed, as the section "Checks before a push" of `docs/guides/development.md` maps them; CI runs the full set (`pnpm lint`, `pnpm typecheck`, `pnpm test` and the rest) on every pull request and every push to `main`, except that a change which only raises the version skips the firmware, image and end-to-end jobs (`docs/guides/development.md`, section "A version-only change"). `pnpm lint:fix` applies the formatting.

## Before deciding something

Read `docs/decisions/README.md` and the Key Decisions and Key Technical Decisions of `docs/plan.md`. If the question is settled there, follow it; if you change a decision, record the new one in `docs/decisions/<domain>.md` (format in `docs/guides/documentation.md`, section "Decisions").

## Documentation contract

- Every commit and pull request that changes behaviour lands its documentation in the same change. Removing behaviour removes its documentation.
- Write what is now true, with real paths, names and defaults, messages quoted verbatim, and `TODO(owner): …` where you are unsure.
- Test files, and bumps of an Action, a dependency or a package version, need no documentation.
- Verify with `node scripts/check-docs.ts` (or `pnpm docs:check`) before you finish. CI runs the same check on every pull request and every push to `main`.
- In review, a behaviour change without its documentation is a Major finding, and a document that says something untrue of the code is too.
- A change to what an agent using the farm can do or must know (a `by` command or flag, a `by mcp` tool, a lease or error rule) also updates the agent instructions: the section "Using a boardyard farm" of `docs/guides/agent-instructions.md` and `GUIDE` in `packages/cli/src/guide.ts`, which `by guide` prints to agents in other projects. `node --test test/e2e/parity.test.ts` fails when the two differ. The skill `skills/boardyard/SKILL.md` only sends agents to `by guide` and changes only with its description.

| You changed | You must also update | Rule |
|---|---|---|
| `packages/server/src/devices/` (except `sim/`), `drivers/`, `boards/` | `docs/features/boards-technical.md` (and `boards-user.md`) | F1 |
| `packages/server/src/leases/` | `docs/features/leases-technical.md` (and `leases-user.md`) | F2 |
| `packages/server/src/serial/` | `docs/features/serial-logs-technical.md` (and `serial-logs-user.md`) | F3 |
| `packages/server/src/tunnel/` | `docs/features/tunnel-technical.md` (and `tunnel-user.md`) | F4 |
| `packages/server/src/cleanup/`, `firmware/idle/` | `docs/features/cleanup-technical.md` (and `cleanup-user.md`) | F5 |
| `packages/server/src/power/` | `docs/features/power-technical.md` (and `power-user.md`) | F6 |
| `packages/server/src/auth/` | `docs/features/auth-technical.md` (and `auth-user.md`) | F7 |
| `packages/server/src/api/`, `events/`, `packages/shared/src/` | `docs/features/api-technical.md` (and `api-user.md`) | F8 |
| `packages/server/src/admin/` | `docs/features/admin-cli-user.md` (and `admin-cli-technical.md`) | F9 |
| `packages/cli/src/` (except `mcp/`) | `docs/features/cli-user.md` (and `cli-technical.md`) | F10 |
| `packages/cli/src/mcp/` | `docs/features/mcp-user.md` (and `mcp-technical.md`) | F11 |
| `packages/web/src/`, `index.html`, `vite.config.ts` | `docs/features/web-ui-user.md` (and `web-ui-technical.md`) | F12 |
| `packages/server/src/devices/sim/` | `docs/features/sim-boards-technical.md` (and `sim-boards-user.md`) | F13 |
| files directly in `packages/server/src/`, `packages/server/src/db/`, `packages/server/drizzle/` | `docs/features/server-technical.md` (and `server-user.md`) | F14 |
| `packages/server/src/backup/` | `docs/features/backup-user.md` (and `backup-technical.md`) | F15 |
| anything else under `packages/*/src/` or `firmware/` | new feature documents in `docs/features/`, plus a new rule | F0 |
| `.github/workflows/`, `.github/dependabot.yml`, `.github/release.yml` | `docs/guides/development.md` (CI or Releases section) | C1 |
| `docker/`, `docker-compose.yml` | `docs/guides/install.md` | C2 |
| `package.json`, `pnpm-workspace.yaml`, `tsconfig*.json`, `vitest.config.ts`, `.nvmrc`, `.npmrc`, `.editorconfig`, lint and format configuration (`biome.json`, `eslint.config.*`, `.prettierrc*`), `packages/*/package.json`, `packages/*/tsconfig*.json`, `packages/*/vitest.config.ts` | `docs/guides/development.md` | C3 |
| `scripts/release-version.ts` | `docs/guides/development.md` (releases section) | C4 |
| `scripts/check-docs.ts`, `scripts/decisions-index.ts`, `scripts/lib/` | `docs/guides/documentation.md` and/or this file | C5 |
| `scripts/check-commits.ts` | the commit rules in `CONTRIBUTING.md` and/or `docs/guides/development.md` | C6 |

The exact rules are `RULES` in `scripts/check-docs.ts` and the ownership map in `docs/features/README.md`; if this table disagrees with them, they win. How to write each kind of document is in `docs/guides/documentation.md`.
