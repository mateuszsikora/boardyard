# Features

Each feature has two documents in this directory: `<feature>-user.md` (what a user can do and what they see) and `<feature>-technical.md` (how it works, for whoever changes it). How to write them is in [the documentation guide](../guides/documentation.md#feature-documents).

## Feature list

| Feature | User doc | Technical doc | Code paths |
|---|---|---|---|
| API contract (`@boardyard/shared`), routes and events | [api-user.md](api-user.md) | [api-technical.md](api-technical.md) | `packages/shared/src/`, `packages/server/src/api/`, `packages/server/src/events/` |
| Server runtime and database | [server-user.md](server-user.md) | [server-technical.md](server-technical.md) | `packages/server/src/` (files directly in it), `packages/server/src/db/`, `packages/server/drizzle/` |
| Authentication and scopes | [auth-user.md](auth-user.md) | [auth-technical.md](auth-technical.md) | `packages/server/src/auth/` |
| Admin CLI (`boardyard admin`) | [admin-cli-user.md](admin-cli-user.md) | [admin-cli-technical.md](admin-cli-technical.md) | `packages/server/src/admin/` |
| Leases, tickets and the queue | [leases-user.md](leases-user.md) | [leases-technical.md](leases-technical.md) | `packages/server/src/leases/` |
| Boards and slots (device detection) | [boards-user.md](boards-user.md) | [boards-technical.md](boards-technical.md) | `packages/server/src/devices/` (except `sim/`), `packages/server/src/drivers/`, `packages/server/src/boards/` |
| Serial ports and session logs | [serial-logs-user.md](serial-logs-user.md) | [serial-logs-technical.md](serial-logs-technical.md) | `packages/server/src/serial/` |
| Simulated boards | [sim-boards-user.md](sim-boards-user.md) | [sim-boards-technical.md](sim-boards-technical.md) | `packages/server/src/devices/sim/` |
| RFC2217 tunnel | [tunnel-user.md](tunnel-user.md) | [tunnel-technical.md](tunnel-technical.md) | `packages/server/src/tunnel/` |
| Slot power control | [power-user.md](power-user.md) | [power-technical.md](power-technical.md) | `packages/server/src/power/` |
| Agent CLI (`by`) | [cli-user.md](cli-user.md) | [cli-technical.md](cli-technical.md) | `packages/cli/src/` (except `mcp/`) |
| MCP server (`by mcp`) | [mcp-user.md](mcp-user.md) | [mcp-technical.md](mcp-technical.md) | `packages/cli/src/mcp/` |
| Cleanup, board health and idle firmware | [cleanup-user.md](cleanup-user.md) | [cleanup-technical.md](cleanup-technical.md) | `packages/server/src/cleanup/`, `firmware/idle/` |
| Web UI | [web-ui-user.md](web-ui-user.md) | [web-ui-technical.md](web-ui-technical.md) | `packages/web/src/`, `packages/web/index.html`, `packages/web/vite.config.ts` |
| Backup export and import | [backup-user.md](backup-user.md) | [backup-technical.md](backup-technical.md) | `packages/server/src/backup/` (the routes are `packages/server/src/api/backup.ts`, the UI `packages/web/src/routes/backup.tsx`) |

Each implementation unit of [the plan](../plan.md) adds the documents of the feature it builds, in the same pull request as the code; the ownership map below says which document a path needs.

## Ownership map

A rule fails when a changed path matches its source regex and no changed path matches its documentation regex. The catch-all rule F0 owns any path under `packages/*/src/` or `firmware/` that no other rule owns, and it is satisfied only by a feature document added on the branch (an edit to an existing document does not count). `RULES` in `scripts/check-docs.ts` is the source of truth; `node scripts/check-docs.ts` fails when this table differs from it. In a cell, `\|` stands for `|`.

| # | source path regex | doc path regex | message |
|---|---|---|---|
| F1 | `^packages\/server\/src\/(devices\/(?!sim\/)\|drivers\/\|boards\/)` | `^docs\/features\/boards-(user\|technical)\.md$` | Board detection, identity or drivers changed: update docs/features/boards-technical.md (and boards-user.md if users see it) |
| F2 | `^packages\/server\/src\/leases\/` | `^docs\/features\/leases-(user\|technical)\.md$` | Leases, tickets or the queue changed: update docs/features/leases-technical.md (and leases-user.md if users see it) |
| F3 | `^packages\/server\/src\/serial\/` | `^docs\/features\/serial-logs-(user\|technical)\.md$` | Serial ports or session logs changed: update docs/features/serial-logs-technical.md (and serial-logs-user.md if users see it) |
| F4 | `^packages\/server\/src\/tunnel\/` | `^docs\/features\/tunnel-(user\|technical)\.md$` | RFC2217 tunnel changed: update docs/features/tunnel-technical.md (and tunnel-user.md if users see it) |
| F5 | `^(packages\/server\/src\/cleanup\/\|firmware\/idle\/)` | `^docs\/features\/cleanup-(user\|technical)\.md$` | Cleanup, healthcheck or idle firmware changed: update docs/features/cleanup-technical.md (and cleanup-user.md if users see it) |
| F6 | `^packages\/server\/src\/power\/` | `^docs\/features\/power-(user\|technical)\.md$` | Power backends changed: update docs/features/power-technical.md (and power-user.md if users see it) |
| F7 | `^packages\/server\/src\/auth\/` | `^docs\/features\/auth-(user\|technical)\.md$` | Authentication or scopes changed: update docs/features/auth-technical.md (and auth-user.md if users see it) |
| F8 | `^(packages\/server\/src\/(api\|events)\/\|packages\/shared\/src\/)` | `^docs\/features\/api-(user\|technical)\.md$` | API, events or shared contracts changed (routes, schemas, error codes): update docs/features/api-technical.md (and api-user.md if users see it) |
| F9 | `^packages\/server\/src\/admin\/` | `^docs\/features\/admin-cli-(user\|technical)\.md$` | boardyard admin CLI changed: update docs/features/admin-cli-user.md (and admin-cli-technical.md) |
| F10 | `^packages\/cli\/src\/(?!mcp\/)` | `^docs\/features\/cli-(user\|technical)\.md$` | Agent CLI (by) changed (commands, flags, output, exit codes): update docs/features/cli-user.md (and cli-technical.md) |
| F11 | `^packages\/cli\/src\/mcp\/` | `^docs\/features\/mcp-(user\|technical)\.md$` | MCP server changed (tools, schemas, lifetime rules): update docs/features/mcp-user.md (and mcp-technical.md) |
| F12 | `^packages\/web\/(src\/\|index\.html$\|vite\.config\.ts$)` | `^docs\/features\/web-ui-(user\|technical)\.md$` | Web UI changed: update docs/features/web-ui-user.md (and web-ui-technical.md) |
| F13 | `^packages\/server\/src\/devices\/sim\/` | `^docs\/features\/sim-boards-(user\|technical)\.md$` | Simulated boards (esp32sim transport) changed: update docs/features/sim-boards-technical.md (and sim-boards-user.md) |
| F14 | `^packages\/server\/(src\/[^/]+$\|src\/db\/\|drizzle\/)` | `^docs\/features\/server-(user\|technical)\.md$` | Server runtime, configuration or database schema changed: update docs/features/server-technical.md (and server-user.md for configuration users set) |
| F15 | `^packages\/server\/src\/backup\/` | `^docs\/features\/backup-(user\|technical)\.md$` | Backup export or import changed: update docs/features/backup-user.md (and backup-technical.md) |
| F0 | `^(packages\/[^/]+\/src\/\|firmware\/)` | `^docs\/features\/[^/]+\.md$` | Code that no rule owns changed: add new feature documents under docs/features/ and add the path to the ownership map (RULES in scripts/check-docs.ts and docs/features/README.md) |
| C1 | `^\.github\/(workflows\/\|(dependabot\|release)\.ya?ml$)` | `^docs\/guides\/development\.md$` | CI workflow, Dependabot or release notes configuration changed: update the CI or Releases section of docs/guides/development.md |
| C2 | `^(docker\/\|docker-compose\.yml$)` | `^docs\/guides\/install\.md$` | Container image or compose file changed: update docs/guides/install.md |
| C3 | `^(package\.json\|pnpm-workspace\.yaml\|tsconfig[^/]*\.json\|vitest\.config\.ts\|\.nvmrc\|\.npmrc\|\.editorconfig\|biome\.jsonc?\|eslint\.config\.[cm]?[jt]s\|\.prettierrc[^/]*\|packages\/[^/]+\/(package\.json\|tsconfig[^/]*\.json\|vitest\.config\.ts))$` | `^docs\/guides\/development\.md$` | Workspace manifest, toolchain or lint and format configuration changed: update docs/guides/development.md |
| C4 | `^scripts\/release-version\.ts$` | `^docs\/guides\/development\.md$` | Release configuration changed: update the releases section of docs/guides/development.md |
| C5 | `^scripts\/(check-docs\.ts\|decisions-index\.ts\|lib\/)` | `^(docs\/guides\/documentation\.md\|AGENTS\.md)$` | The documentation check or the decisions index generator changed: update docs/guides/documentation.md and/or AGENTS.md |
| C6 | `^scripts\/check-commits\.ts$` | `^(CONTRIBUTING\.md\|docs\/guides\/development\.md)$` | The commit message check changed: update the commit rules in CONTRIBUTING.md and/or docs/guides/development.md |

### Left out on purpose

These paths need no documentation, because they describe behaviour instead of changing it, or because they are documentation or rules themselves:

- test files: any path with a `test/`, `tests/` or `__tests__/` directory, and `*.test.*` or `*.spec.*` files;
- lock files (`pnpm-lock.yaml`), test data, `LICENSE`, `.gitignore`;
- `docs/`, `README.md`, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, and the repository's own rules under `.github/` other than workflows, Dependabot and the release notes configuration: `pull_request_template.md`, `CODEOWNERS`, `ISSUE_TEMPLATE/`;
- agent tooling: `.agents/`, `.claude/`, `skills/`. The skill `.agents/skills/create-pr/SKILL.md` repeats `CONTRIBUTING.md`, and `GUIDE` in `packages/cli/src/guide.ts` repeats the instructions of `docs/guides/agent-instructions.md`, which `test/e2e/parity.test.ts` keeps word for word, as it keeps `skills/boardyard/SKILL.md` equal to the skill `by skill install` writes; nothing checks that the first pair agrees;
- files in the repository root that rules C3 and C4 do not name;
- files under `scripts/` other than the ones rules C5 and C6 name. `scripts/` has several owners, so its rules list files by name: a new script matches no rule until someone adds one.

Version-only bumps of a GitHub Action (`uses: x@ref`), of a dependency in a `package.json`, of a package's own `version`, or of the image tag in `docker-compose.yml` (release commits) need no documentation either. A change to the Node or pnpm version (`engines`, `packageManager`) is not a bump, because the development guide states those versions.
