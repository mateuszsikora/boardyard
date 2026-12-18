# Backup: technical

How the backup export and import work (plan U31, R29; docs/spec.md, "Backup"): `packages/server/src/backup/export.ts` reads the farm into one `Backup` document, `packages/server/src/backup/import.ts` plans and writes an import, `packages/server/src/api/backup.ts` serves both, and `packages/web/src/routes/backup.tsx` is the UI. What the owner sees is in [the user document](backup-user.md).

## Data flow

### Export

`exportBackup(repo, { now, server })` reads, in one read transaction so the parts agree:

- `settings.lease`: `readLeaseSettings(repo, tx)` ([leases](leases-technical.md)), the values in force (stored or default);
- `settings.logs`: `retentionLimits(repo)` ([session logs](serial-logs-technical.md)), likewise;
- `settings.host`: `readHostSettings(repo, tx)` (`events/host-health.ts`, [the API technical document](api-technical.md#notifications-host-health-and-the-version-check)), likewise;
- `boards`: every `board` row whose family is not `sim` (`SIM_FAMILY`), by ID, with its `board_settings` row (`DEFAULT_BOARD_SETTINGS` when it has none, whose `cleanup` is the schema's `DEFAULT_CLEANUP`) and its `board_health` row as `odometerOf(row)` (`emptyOdometer(scope, firstSeenAt)` when it has none);
- `slots`: every `slot` row with its `hub` row, by ID;
- `tokens`: every `apikey` row, oldest first, with `key` (the plugin's SHA-256 of the token) as `keyHash`;
- `account`: the `user` row with its `credential` `account` row, the scrypt hash in `passwordHash`; null without an account or without a password.

Before it returns, `exportBackup` checks the document with `BackupSchema` and throws `internal_error` (`The backup of this farm would not import (<path>: <message>); nothing was exported.`) when the schema refuses it, so a farm never saves a file that no server reads. Token names are not checked against `TokenNameSchema`: a token created before that rule keeps its name (`docs/decisions/auth.md`), and the file takes any name of 1 to 64 characters.

`GET /api/v1/backup` (`exportBackup`, owner scope) answers it with `cache-control: no-store` and `content-disposition: attachment; filename="boardyard-backup-<YYYY-MM-DDTHH-MM-SS>.json"` (`backupFileName(now)`). The server's clock gives `exportedAt`; `server` is `SERVER_VERSION`.

### Import

`planImport(repo, q, backup, { mode, now })` reads the farm through `q` and returns an `ImportPlan`: the `BackupPreview` (`changes`, `unchanged`, the file's `exportedAt` and `server`), the `writes` that make the `add` and `update` changes, the `tokens` it adds (for the expiry schedule) and, in `first-run` mode, the `account` it creates. It writes nothing. The sections are planned in this order, which is the order of `changes`:

1. Account. `first-run`: `forbidden` when a `user` row exists, `invalid_request` (`NO_ACCOUNT_IN_BACKUP`) when the file has no account; otherwise an `add` whose write inserts the `user` row with the file's ID, name, email, `emailVerified` and `createdAt`, and a `credential` `account` row with a new random ID and the file's `passwordHash`. `merge`: a `skip` when the file has an account. Tokens belong to the created account, or in `merge` mode to the farm's own (`referenceId`).
2. Settings. Each lease setting (`LEASE_SETTINGS`, then `longLeaseLimitPerChip`), each log limit (`logs.maxAgeDays`, `logs.maxBytes`, `logs.longLeaseMaxBytes`) and each host setting (`host.diskUsagePercent`, `host.temperatureCelsius`, `host.versionCheck`, under `HOST_SETTING_KEYS`) whose value in force differs is an `update` (`<from> → <to>`, `none` for no long-lease cap) written with `Repository.setSetting`; a null `longLeaseLimitPerChip` deletes its row, as `PATCH /settings` does. An equal one counts in `unchanged`.
3. Boards. A `sim` board is a `skip`. The farm's board with the same fingerprint (`fingerprint_kind`, `fingerprint_value`, the unique index) is updated: the settings that differ from the file's go to `updateBoardSettingsIn` (`boards/settings.ts`), the function behind `PATCH /boards/:id/settings`, in the import's command, so the pool (`excluded` turns a `free` or `unidentified` board `disabled` and a `disabled` one back), the queue and the `board.settings` event follow as for the owner's change ([boards](boards-technical.md)); its `board_health` row becomes `mergeOdometer(local, file)`. The change lists each setting that differs (`tags: psram → psram, lab`) and the odometer counters that rose; a board with neither counts in `unchanged`. Two settings that `updateBoardSettingsIn` would refuse are left as they are, so the import does not fail on them: the eFuse protection of a board under an agent's lease (`activeLeaseOn`, any mode but `hold`) or with `needs_cleanup` set (`efuseBusy`; [the decision](../decisions/boards.md#efuse-protection-cannot-change-during-an-agents-lease)), with a `skip` `eFuse protection stays <on|off> while the board is <leased by token <name>|leased by the owner|waiting for its cleanup|<status> after a lease> (the backup has it <off|on>); import the file again once the board has been cleaned.`; and an LED that `ledRefusal(family, chip, led, psramOf(q, id, tags))` refuses, with a `skip` `LED <led> is refused on this board (it stays <led>): <reason>`. The plan then has the board's `update` for its other settings and odometer (when any differ) and the `skip`; a board with a setting left out does not count in `unchanged`. Without a board of that fingerprint, a board row with the file's ID is a `skip` (another fingerprint has that ID); so is a board whose fingerprint is its slot (`kind` `slot`, value `<hub path>:<port>:<vid>:<pid>[:<interface>]`) when no `hub` row has that hub path, since such a board is found only in that slot (plan KTD4) and would stay `offline` for good. Otherwise an `add` inserts the `board` row (`status` `offline`, `needs_cleanup` set, `last_slot_id` null, `recoverable` false, first and last seen at `now`), its settings and its odometer as in the file. The write emits `board.added` with the board's view (`boardViews`), as the registry does for a board it adds. The board registry matches it by fingerprint when it appears, and the lease engine cleans it before it enters the pool ([boards](boards-technical.md), [cleanup](cleanup-technical.md)).
4. Slots. A slot whose result is backend `none` and verdict `unverified` (a slot the power verification has not tested) has nothing to import; it counts in `unchanged` when the farm has the slot, and in nothing otherwise. A hub recorded at the slot's hub path with another VID or PID makes it a `skip`. A recorded slot is updated (backend, verdict, verdict time) when its backend or verdict differs and its own verdict is `unverified` or older than the file's; a slot not recorded is an `add` of the `hub` row (if missing) and the `slot` row, power state `unknown`.
5. Tokens. A token whose ID and hash, or whose hash alone, the farm has counts in `unchanged`. A `skip`: an ID the farm has with another hash, a name the farm has (names are unique), an expiry at or before `now`, or (`merge` without an account) no account to own it. Otherwise an `add` inserts the `apikey` row with the file's ID, name, `start`, `prefix`, hash, `createdAt`, last use (`last_request`) and expiry, `enabled` true and the plugin's rate limit off.

`mergeOdometer(local, file)`: each counter (`leases`, `leasedSeconds`, `poweredSeconds`, `flashWrites`, `cleanups`, `resets`, `powerCycles`, each `failures` kind) is the higher of the two; each erase region (`offset`, `size`) keeps its higher `cycles`; `lastVerify`, `lastSelfTest` and `lastDeepTest` are the newer of the two; `since` the earlier; `flashWarnings` the union, the newest `FLASH_WARNINGS_KEPT` (20); `scope` the farm's. Both odometers count the same board from below (plan KTD24), so the higher count is the better lower bound ([the decision](../decisions/server.md#a-backup-import-merges-settings-from-the-file-and-odometers-by-the-higher-count)).

An update's detail lists the settings that differ and the counters the merge raised (`odometer: leases 3 → 10, failures verify 0 → 1`), or `odometer: tests and erase counts` when only those changed. Changed board settings emit `board.settings` (from `updateBoardSettingsIn`); no event is emitted for a raised odometer, for the farm's settings or for tokens (no event type carries them; open pages read them at their next load).

The routes (`src/api/backup.ts`):

- `POST /api/v1/backup/preview` (`previewBackupImport`, owner) and `POST /api/v1/first-run/restore/preview` (`previewFirstRunRestore`, public) run `planImport` on `repo.db` in `merge` and `first-run` mode and answer the preview.
- `POST /api/v1/backup/import` (`importBackup`, owner) and `POST /api/v1/first-run/restore` (`restoreFirstRun`, public) run `runImport`: one lease engine command (`importBackup`, `restoreBackup`) plans again inside its transaction and runs the writes, so the import is applied whole or not at all and a concurrent first run or restore loses to the account check (and to the single-user trigger of migration 0008). After the commit, `TokenService.adopt` puts the added tokens with an expiry on the expiry schedule ([auth](auth-technical.md#agent-token-management)), and `engine.boardsChanged()` lets the queue see changed board settings. The import answers the plan's preview; the restore answers it with `user` (201).

The restore does not sign the browser in ([the decision](../decisions/auth.md#a-first-run-restore-does-not-sign-the-browser-in)). No lease, ticket, session or existing token row is written by an import.

### The web UI

`packages/web/src/routes/backup.tsx`:

- `BackupSection`, the **Backup** section of Settings: **Export** calls `api.exportBackup()` (which keeps the server's answer as it is, `BackupFile`, a loose object) and saves `JSON.stringify(file, null, 2)` as `backupFileName(exportedAt)`; the `merge` `BackupImport`, which invalidates every farm query after an import and shows its changes under **Last import**.
- `BackupImport({ mode, onImported })`: a file input; `readBackupFile(file)` parses the file as JSON (`NOT_JSON` otherwise, shown inline without a request); the preview mutation (`api.previewBackupImport` or `api.previewFirstRunRestore`) runs at once; `BackupChanges` shows the file's server and export time, how many changes and matches, and one table row per change (`data-action` `add`, `update`, `skip`); **Import** (or **Restore**) appears only when a change would be written, and **Cancel** clears the form. Errors of both mutations show inline (`meta: { toast: false }`).
- `RestorePage` in `routes/setup.tsx`: the `first-run` `BackupImport` in a wide `AuthCard`; after the restore it sets the first-run query to `{ needed: false }`, shows the toast `Backup restored.` with `Sign in as <email>.`, and goes to `/login`.

## Schema

`packages/shared/src/schemas/backup.ts`. `BACKUP_FORMAT` is `boardyard-backup`; `BACKUP_SCHEMA_VERSION` is 1, raised whenever a field is added, removed or changes meaning. Every object of the file is strict: a field the server does not know is refused.

| Field | Type |
|---|---|
| `format` | `"boardyard-backup"` |
| `schemaVersion` | `1` |
| `exportedAt` | timestamp |
| `server` | semantic version of the server that wrote it |
| `settings.lease` | `maxDuration`, `ticketTtl`, `leaseLimitPerToken`, `starvationTimeout`, `longLeaseMaxDuration`, `longLeaseLimitPerChip` (or null for no cap), each within `LEASE_SETTING_MAX`, as `PATCH /settings` takes them |
| `settings.logs` | `maxAgeDays`, `maxBytes`, `longLeaseMaxBytes`, positive whole numbers |
| `settings.host` | `diskUsagePercent` and `temperatureCelsius` within `HOST_THRESHOLD_BOUNDS`, `versionCheck`, as `HostSettingsSchema` has them |
| `boards[]` | `id`, `family`, `chip` (or null), `fingerprint` `{ kind, value }`, `flashSize` (or null), `settings`, `odometer` |
| `boards[].settings` | `tags` (`TagSchema` each), `note` (or null), `efuseProtection`, `keepPowered`, `cleanup` (`full`, `reset`), `excluded`, `led` (`auto`, `none`, `gpio:<n>`, `ws2812:<n>`, `LedSettingSchema`) |
| `boards[].odometer` | `scope` (`fingerprint`, `slot`), `since`, `eraseRegions[]` (`offset`, `size`, `cycles`), `flashWrites`, `leases`, `leasedSeconds`, `poweredSeconds`, `cleanups`, `resets`, `powerCycles`, `failures` (kind to count), `lastVerify` (`at`, `ok`, or null), `lastSelfTest` (`at`, `flash` `ok`/`fail`, `psram`, or null), `lastDeepTest` (`at`, `ok`, or null), `flashWarnings[]` (`sector` or null, `at`) |
| `slots[]` | `id`, `hub` `{ path, vid, pid }`, `port`, `usb3Twin` (or null), `power` `{ backend, verdict, verdictAt }` |
| `tokens[]` | `id`, `name` (1 to 64 characters, not checked against `TokenNameSchema`), `start`, `prefix`, `keyHash`, `createdAt`, `lastUsedAt`, `expiresAt` (each time or null) |
| `account` | `id`, `name`, `email`, `emailVerified`, `createdAt`, `passwordHash`; or null |

The answers: `BackupPreviewSchema` `{ exportedAt, server, changes, unchanged }`, each change `BackupChangeSchema` `{ section (account, settings, boards, slots, tokens), target (the email, setting, board ID, slot ID or token name), action (add, update, skip), detail }`; `FirstRunRestoreResultSchema` adds `user` (`AccountSchema`).

Token hashes do not depend on the server's `auth-secret` (the plugin's `defaultKeyHasher` is a plain SHA-256), and Better Auth's password hash carries its own salt, so both work on an install with another secret. A new secret signs browsers out, which a restore does anyway.

## Interfaces

| Function | Module |
|---|---|
| `exportBackup(repo, { now, server })`, `backupFileName(now)`, `odometerOf(row)`, `emptyOdometer(scope, since)`, `DEFAULT_BOARD_SETTINGS` | `src/backup/export.ts` |
| `planImport(repo, q, backup, { mode, now })`, `mergeOdometer(local, file)`, `NO_ACCOUNT_IN_BACKUP`, the types `ImportMode`, `ImportPlan`, `ImportedToken` | `src/backup/import.ts` |
| `registerBackupRoutes(app, services, version)` | `src/api/backup.ts` |

The routes are in [the API technical document](api-technical.md#backup-routes).

## Configuration

None.

## Failure modes

The routes that read a file refuse a body over `MAX_BACKUP_BYTES` (4 MiB) with Hono's `bodyLimit` before reading it: `payload_too_large` (413), `A backup file is at most 4194304 bytes.`, `details.limit`. The first-run routes are public, so this bounds what any client on the network can make the server parse. Then they validate it with `BackupSchema` and a hook of their own (`backupHook`), which answers `invalid_request` (400):

| Message | `reason` | Cause |
|---|---|---|
| `This file is not a boardyard backup: it lacks "format": "boardyard-backup".` | `not_a_backup` | The body is not an object with that `format`; hint `Choose a file that Settings, Backup, Export wrote (boardyard-backup-<date>.json).`, `details.field` `format`. |
| `This backup was written by boardyard <server> with schema version <n>; this server reads backups up to schema version 1.` | `newer_schema_version` | `schemaVersion` is a whole number above `BACKUP_SCHEMA_VERSION` (` by boardyard <server>` is left out when the file has no string `server`); hint `Update this server to the version that wrote the backup or a newer one, then import it again.`, `details` `{ field, schemaVersion, supported }`. Checked before any other field, so a newer file's new fields do not show. |
| `<path>: <problem> …` | none | Any other field fails `BackupSchema`; `details` `{ target: "json", issues }`, as every route's validation ([the API technical document](api-technical.md#how-the-server-answers-errors)). |

The first-run routes also answer `forbidden` (403) `The owner account already exists; a backup restores in place of the first run only on an empty install.` (hint `Sign in, then import the backup from Settings, Backup: it merges into this farm and keeps its account.`), and `invalid_request` `This backup has no owner account, so it cannot replace the first run: create the account, then import the backup from Settings.` (`details.field` `account`). The owner routes refuse agent tokens with `forbidden`.

An import whose writes fail (a database error) rolls back whole and answers `internal_error`. An export that its own schema refuses answers `internal_error` with the message under [Export](#export).

## Tests

| File | What it covers |
|---|---|
| `packages/server/test/backup/roundtrip.test.ts` | Against running servers with real accounts: an export holds the account and tokens without the token or the password, and with `content-disposition` and `no-store`; a restore into an empty install brings the settings, the board (`offline`, `needs_cleanup`) with its tags, settings and odometer, the slot's power result, the account, whose old password signs in, and both tokens, which authenticate and list as before; an export of the restored farm equals the first. The first-run preview lists the changes in order and writes nothing. A newer schema version is refused on the import and preview routes and on the restore, with its message, and a file that is no backup and a malformed field are refused. A restore once an account exists is `forbidden`, and an agent token cannot export. An import into a running farm keeps the farm's account (its password signs in, the backup's does not), its lease row by row on a board whose settings the import changes, and its token of the same name as the backup's, adds the backup's other token, which works and belongs to the farm's account, raises the odometer to the higher counts, and a second import writes nothing. `mergeOdometer` counter by counter, by region, and with the newest test. The edges: the added board's `board.added` event; an imported `offline` board found by its fingerprint when its device (`FakeDeviceSource`, `FakeDriver`) is plugged in afterwards, cleaned and `free`, still one board row, with the file's tags and counts; a leased board keeping its eFuse protection (an `update` and a `skip` row) and taking the backup's once the lease ended and the board is free; an `offline` board with `needs_cleanup` keeping it too, with only the `skip` row and one fewer `unchanged`; a free board `disabled` by an import and `free` again by the next; the `skip` of a board ID another fingerprint has, of a slot-fingerprint board without its hub, of a slot under another hub, of an expired token and of a token ID the farm has with another key, the farm's own token still working; tokens left out on a farm without an account; an imported token with an expiry ended by the schedule on `FakeClock`; a body over `MAX_BACKUP_BYTES` refused `payload_too_large` on a public route; an export refused `internal_error` when a lease setting is above its maximum. |
| `packages/web/test/backup.test.tsx` | `BackupImport` in jsdom against a fake `fetch`: a file that is not JSON shows `NOT_JSON` and sends nothing; a file is previewed (one request, the rows with their actions and details) and imported only on **Import**, after which the form is empty; **Cancel** imports nothing; a refused newer schema version shows inline with no **Import** button. |

Not covered: the `RestorePage` of the setup screen and the export download in a browser (no test renders the router with a file chosen; both were checked by hand in Chromium against two development servers); the `cleaning` and `probing` statuses of the eFuse rule (the tests cover a leased board and an `offline` one with `needs_cleanup`).

On real hardware, check 13 of [the hardware checklist](../guides/hardware-checklist.md#m2-checks) passed on 2026-12-04 ([the result](../guides/hardware-checklist.md#13-a-backup-moves-the-farm-to-a-new-install-2026-12-04)).

## See also

- [The user document](backup-user.md)
- [The API technical document](api-technical.md#backup-routes)
- [The decisions](../decisions/server.md#a-backup-import-merges-settings-from-the-file-and-odometers-by-the-higher-count)
- The specification: [Backup](../spec.md#backup); [the plan](../plan.md): plan U31, plan R29, plan KTD24
