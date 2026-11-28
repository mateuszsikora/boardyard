# Server runtime and database: technical

How `packages/server` (`@boardyard/server`) stores its state: the SQLite database in the data directory, its Drizzle schema, the migrations applied at startup with a backup taken first, the repository layer the domain core writes through (plan U3, plan KTD2, plan R7, plan R28), and the clock every timer of the server runs on (plan KTD3). The rest of the server runtime (configuration, the HTTP app, the entry point that calls `openDatabase`) arrives with plan U4 and extends this document.

Nothing a user sets reaches this code yet: the data directory is a parameter of `openDatabase`, and plan U4 adds the configuration that chooses it. There is no user document until then.

## Data flow

| Module | What it holds |
|---|---|
| `src/db/schema.ts` | The Drizzle schema: one `sqliteTable` per table below, and the value lists `ITEM_KINDS`, `RESOURCE_TYPES`, `CLEANUP_MODES`, `OPERATION_KINDS` and `OPERATION_STATES`, with the JSON column types `EraseRegion` and `TelnetState`. |
| `src/db/client.ts` | `openSqlite` (a connection with the server's pragmas), `openDatabase` (directory, file, migrations, Drizzle handle), `DATABASE_FILE`, `BUSY_TIMEOUT_MS`, and the `Database` type. |
| `src/db/migrate.ts` | `migrateDatabase`, `pendingMigrations`, `MigrationError`, `MIGRATIONS_FOLDER`, `MIGRATIONS_TABLE`. |
| `src/db/backup.ts` | `backupDatabase`, `listBackups`, `pruneBackups`, `backupFileName`, `BACKUP_DIR`, `KEPT_BACKUPS`. |
| `src/db/repository.ts` | The `Repository` class (transactions, settings, retention), `EVENT_RETENTION_MS`, `IDEMPOTENCY_KEY_TTL_MS`, and the `Transaction` and `Queryable` types. |
| `drizzle/` | The migrations drizzle-kit generated from `schema.ts`: `0000_initial.sql`, `0001_ticket_end_reason.sql` (adds `ticket.end_reason`), and `meta/_journal.json` with one snapshot per migration. |
| `src/clock.ts` | `Clock`, `systemClock`, `FakeClock`, `TimeoutHandle` and `MAX_TIMEOUT_MS` (see [Clock](#clock)). |
| `drizzle.config.ts` | drizzle-kit's configuration: dialect `sqlite`, schema `./src/db/schema.ts`, output `./drizzle`. |

Startup, as `openDatabase({ dataDir, now?, migrationsFolder? })` runs it:

1. Creates `dataDir` if missing and opens `<dataDir>/boardyard.db` with `openSqlite`, which creates the file if missing and sets, in this order, `busy_timeout = 5000` (first, so the switch to WAL also waits for a lock), `journal_mode = WAL`, `synchronous = FULL` (a committed transaction survives a power loss, plan KTD2) and `foreign_keys = ON`. It reads back the journal mode the switch reports and refuses the database when it is not `wal`, which happens on some network file systems and for an in-memory database (see Failure modes).
2. `migrateDatabase` reads the migrations with drizzle's `readMigrationFiles` from `migrationsFolder` (default `MIGRATIONS_FOLDER`, the package's `drizzle/`) and the applied ones from `__drizzle_migrations`. A migration is pending when its journal time (`when`) is newer than the newest applied one, the rule drizzle's own migrator uses.
3. If the newest applied migration is newer than every migration the server ships, it throws a `MigrationError` (see Failure modes) and changes nothing.
4. If nothing is pending, it returns `{ applied: 0, schemaVersion, backupPath: null }`. The schema version is the number of rows in `__drizzle_migrations`.
5. If the database already holds something (any row in `sqlite_master`), `backupDatabase` copies it to `<dataDir>/backups/` first. A new, empty database is not backed up. A failed backup throws a `MigrationError` and no migration runs.
6. With `PRAGMA foreign_keys = OFF` (SQLite ignores the pragma inside a transaction, and a migration that rebuilds a table drops the old one, which with foreign keys on would delete the rows of every `ON DELETE CASCADE` child), it runs `BEGIN IMMEDIATE` and reads the applied set again under the write lock, so a database another process migrated while the backup ran is not migrated twice, and one it migrated past this server is refused as in step 3: if nothing is pending any more, it rolls back and returns `applied: 0` with the backup it took. Otherwise it creates `__drizzle_migrations` if missing, executes each pending migration's statements and records it with its hash and journal time, runs `PRAGMA foreign_key_check`, and commits. Any error rolls the whole transaction back, so no migration is half applied. Foreign keys are turned back on either way.
7. `openDatabase` returns `{ db, sqlite, path, migration, close }`: the Drizzle handle with the schema, the raw connection, the file path, the `MigrationResult` (`applied`, `schemaVersion`, `backupPath`), and a function that closes the connection. On any error it closes the connection and rethrows.

The runner is ours rather than drizzle's `migrate()`, so it can back up first and check foreign keys before committing; it writes the same `__drizzle_migrations` rows, so drizzle-kit sees the same applied set.

### Backups

`backupDatabase(sqlite, { dir, schemaVersion, now })` uses better-sqlite3's `backup()`, SQLite's online backup API, which reads pages through the open connection and so includes transactions committed to the WAL file but not yet checkpointed into the main file. A copy of `boardyard.db` alone would miss them after an unclean shutdown. The backup is written as `<name>.partial` and renamed when complete, so a crash mid-backup never leaves a file that looks finished; the `.partial` files an interrupted backup leaves behind (power loss, `docker stop`) are deleted at the start of the next backup, before it copies anything, so leftovers cannot fill the disk that backup needs. One server owns a data directory, so no `.partial` file is being written at that moment. After the rename, `backupDatabase` fsyncs the `backups/` directory, so the rename is on disk before the migration commits with `synchronous = FULL`; a power loss in between cannot leave a migrated database whose backup was never made final. When `backups/` is created by this backup (the first migration after install), its parent `<dataDir>` is fsynced as well, so the directory entry itself is on disk. If the fsync of `backups/` fails (for example `EIO`), the renamed backup is deleted before the error is thrown, because the caller then reports no backup. Where a directory cannot be opened or fsynced (`EISDIR`, `EPERM`, `EINVAL`, `ENOTSUP`, as on Windows), that step is skipped.

Names are `boardyard-<UTC time>-schema<N>.db`, where the time is `now` in ISO 8601 with `-`, `:` and `.` removed and `N` is the schema version before the migration, for example `backups/boardyard-20261127T101500123Z-schema1.db`. The time comes first, so names sort oldest first. After each backup, `pruneBackups(dir, keep, { protect })` keeps the newest `KEPT_BACKUPS` (3) by name and deletes the older ones; files in `backups/` with other names are left alone. The backup just written is always kept, plus the newest two of the others: the RPi has no RTC (plan KTD3), so after a power loss the clock can be behind until NTP syncs, and a backup taken at startup can be named older than the ones before it. The reverse is not handled: a backup taken while the clock was ahead sorts as the newest and keeps one of the three places until three newer names exist. A deleted backup's `-wal` and `-shm` files go with it.

A backup is an ordinary SQLite database in WAL mode. Opening it, even read-only, makes SQLite create `-wal` and `-shm` files next to it, so to inspect one, copy it out of `backups/` and open the copy.

### Restoring a backup

1. Stop the server, so nothing has the database open.
2. Delete `<dataDir>/boardyard.db-wal` and `<dataDir>/boardyard.db-shm` if they exist. Left in place, SQLite would replay the old WAL onto the restored file and corrupt it.
3. Copy the backup over `<dataDir>/boardyard.db`, for example `cp <dataDir>/backups/boardyard-20261127T101500123Z-schema1.db <dataDir>/boardyard.db`.
4. Start a server version whose migrations end at the backup's schema version `N`, or a newer one, which migrates it again (taking a new backup first).

Everything committed after the backup was taken is lost.

### Clock

`src/clock.ts` is the clock the server injects wherever time matters (plan KTD3), so tests run on a fake one. A `Clock` has `now()`, the wall time as a `Date` (UTC; it can jump either way when NTP syncs, because the RPi has no RTC, so it is never used to measure time), `monotonic()`, milliseconds on a clock with an arbitrary origin that never goes back, and `setTimeout(callback, ms)` / `clearTimeout(handle)` on that monotonic clock. Deadlines are kept on the monotonic clock and converted to UTC only to store or show them.

- `systemClock` uses `Date`, `performance.now()` and Node timers. Its timers are unref'd, so a pending one never keeps the process alive, and a delay longer than `MAX_TIMEOUT_MS` (2^31 − 1 ms, about 24.8 days, the longest Node's `setTimeout` takes) is split into several timeouts instead of firing at once.
- `FakeClock(start = "2026-11-27T10:00:00Z")` moves only when told: `advance(ms)` moves both clocks and runs every timeout that falls due within the step, earliest first (ties in the order they were set), with both clocks at the timeout's due time while it runs, including timeouts that a callback sets within the step; a negative step throws a `RangeError` (`FakeClock.advance: time cannot go back`). `setWall(date)` moves wall time alone, like an NTP step, and runs nothing. `pending` counts the timeouts not yet run.

### Repository layer

`new Repository(db)` wraps the Drizzle handle. Every method takes an optional last argument `q`, the database or an open transaction, so the domain core can call them inside its own transaction.

- `transaction(work)` runs `work(tx)` in one `BEGIN IMMEDIATE` transaction: it commits when `work` returns and rolls back when it throws. `work` must be synchronous (better-sqlite3 transactions are), so a scheduler transition reads and writes with nothing else running in between (plan KTD2). A `work` that returns a promise is rolled back with `Repository.transaction: work must be synchronous; it returned a promise.`; the type of `work` refuses one too. Only what ran before the first `await` is rolled back: code after it still holds `tx`, and its writes run in autocommit, outside any transaction. A later rejection of that promise cannot end the process as an unhandled rejection: it is reported with `process.emitWarning` as `Repository.transaction: refused async work failed later: <message>`, because its writes may already have been committed.
- `getSetting(key)` returns the stored JSON value or `undefined`; `setSetting(key, value, now)` inserts or overwrites it.
- `pruneEvents(now)` deletes events older than `EVENT_RETENTION_MS` (30 days), so `GET /events?since=` has a defined horizon. A notification (`notification = 1`) is kept while unread, and until 30 days after `read_at`. Returns the number of deleted rows.
- `pruneIdempotencyKeys(now)` deletes idempotency keys older than `IDEMPOTENCY_KEY_TTL_MS` (10 minutes, plan KTD11). Returns the number of deleted rows.

The lease engine calls both every 10 minutes from its maintenance timer ([the leases technical document](leases-technical.md#startup-and-maintenance)).

## Schema

The database is `<dataDir>/boardyard.db`. Column names are snake_case. Times are UTC milliseconds since the epoch in an `integer` column, which Drizzle reads as a `Date` (`timestamp_ms`); deadlines are therefore absolute UTC, as plan KTD3 needs. Booleans are `integer` 0 or 1. JSON columns are `text`. Enum columns take their values from `@boardyard/shared` (for example `BoardStatusSchema.options`) or from the lists in `schema.ts`; SQLite does not check them ([the decision](../decisions/server.md#enum-columns-are-not-checked-by-sqlite)). The auth tables (`user`, `session`, `account`, `api_key`) come from Better Auth's generator in plan U22.

### Topology

**`hub`**: a USB hub. `path` (primary key, the USB path), `vid`, `pid`, `first_seen_at`.

**`slot`**: a hub socket. `id` (primary key, e.g. `1-2.1:3`), `hub_path` (→ `hub.path`), `port`, `usb3_twin` (USB path of the USB3 twin port, nullable), `power_backend` (`none` by default, `fake`, `uhubctl`), `power_verdict` (`unverified` by default, `none`, `per-port`, `ganged`), `power_verdict_at`, `power_state` (`unknown` by default, `on`, `off`; kept across restarts, plan R7), `first_seen_at`. Unique on (`hub_path`, `port`).

### Boards

**`board`**: one row per fingerprint (plan KTD4). `id` (primary key, e.g. `c6-a1b2c3`), `family`, `chip` (null for generic-serial), `fingerprint_kind` (`mac`, `usb-serial`, `slot`) and `fingerprint_value`, unique together; `status` (a `BoardStatus`), `status_detail` (refines the status, e.g. `flash_worn`), `recoverable` (default 0), `flash_size` (bytes), `last_slot_id` (→ `slot.id`), `needs_cleanup` (default 0; set when a lease ends, cleared only by a finished cleanup, plan KTD20), `efuse_baseline` (JSON from `espefuse summary --format json`) and `efuse_baseline_at`, `first_seen_at`, `last_seen_at`. Because the board ID is derived from the fingerprint, the tables keyed by `board_id` below follow the fingerprint.

**`board_interface`**: one USB serial interface of a board. `id` (autoincrement), `board_id` (→ `board.id`, deleted with it), `type` (`uart`, `usb-serial-jtag`, `usb-cdc`), `slot_id` (→ `slot.id`), `vid`, `pid`, `usb_serial` (nullable), `last_seen_at`. Unique on (`board_id`, `type`); indexed on `slot_id`. Whether an interface is present, and its tty, are runtime state and not stored.

**`board_settings`**: what the owner edits in the UI. `board_id` (primary key, → `board.id`), `tags` (JSON array, default `[]`), `note`, `efuse_protection` (default 1), `keep_powered` ("don't power off", default 0), `cleanup` (`full` by default, or `reset`), `excluded` (out of the pool, default 0), `updated_at`.

**`board_health`**: flash health and the odometer (plan KTD24), part of the backup export (plan R29). `board_id` (primary key, → `board.id`), `scope` (`fingerprint`, or `slot` for a weak, slot-bound fingerprint), `since` (first seen), `erase_regions` (JSON array of `{offset, size, cycles}`, default `[]`), the counters `flash_writes`, `leases`, `leased_seconds`, `powered_seconds`, `cleanups`, `resets`, `power_cycles` (all default 0), `failures` (JSON object of counts by kind, default `{}`), and the last results `last_verify_at` / `last_verify_ok`, `last_self_test_at` / `last_self_test_flash` (`ok`, `fail`) / `last_self_test_psram` (e.g. `8MB`), `last_deep_test_at` / `last_deep_test_ok`.

**`resource`**: a network or virtual resource (plan M4). `id` (primary key), `type` (`wifi-ap`, `ble`, `sim`), `interface`, `settings` (JSON object, default `{}`). Boards are not rows here.

### Leases and the queue

**`lease`**: every lease, active or ended; ended rows are the lease history. `id` (primary key), `owner_kind` (`token`, `owner`) and `owner_name` (the token's name, or `owner`), `mode` (`normal`, `long`, `hold`), `label`, `note` (a hold's note), `ticket_id` (the ticket it was granted from, if any), `idle_timeout` and `max_duration` (seconds, nullable), `created_at`, `claimed_at` (plan KTD11), `last_activity_at` (written at most once per 30 s, plan KTD2), the UTC deadlines `idle_expires_at`, `hard_expires_at` and `until`, and the end: `ended_at`, `end_reason` (a `LeaseEndReason`), `end_detail`, `end_board_id`. A CHECK (`lease_end_reason_with_end`) makes `end_reason` set exactly when `ended_at` is. Indexed on `ended_at` and on the owner.

**`lease_item`**: one resource of a lease (plan R6, plan KTD22). `id` (autoincrement), `lease_id` (→ `lease.id`, deleted with it), `position` (unique per lease), `kind` (`board`, `wifi-ap`, `ble`, `sim`), `board_id` (→ `board.id`) or `resource_id` (→ `resource.id`), `selector` (JSON, the selector as requested), `tunnel_flashed` (default 0; set once the agent flashed through the tunnel, so cleanup erases the whole flash, plan U12, plan U15), and the persisted line state of the item's tunnel (plan KTD8, plan KTD20): `baud`, `dtr`, `rts`, `telnet_state` (JSON `{options}`). A CHECK (`lease_item_target`) requires `board_id` and no `resource_id` for a `board` item, and the reverse for any other kind ([the decision](../decisions/server.md#lease-and-ticket-items-name-a-board-or-a-resource)). Indexed on `board_id`.

**`ticket`**: a place in the queue. `id` (primary key), `owner_kind`, `owner_name`, `state` (a `TicketState`), `queue_order` (unique; lower is older), `mode` (`normal`, `long`), `idle_timeout`, `until`, `label`, `created_at`, `last_heartbeat_at` (null for owner tickets, plan KTD12; written at most once per 30 s), `starving_since`, `lease_id` (→ `lease.id`, the granted lease), `ended_at`, `end_error_code` (e.g. `no_matching_board`), `end_reason` (refines the code: who cancelled the ticket, `client`, `owner`, `token_revoked` or `token_expired`; added by `0001_ticket_end_reason.sql`). Indexed on `state`.

**`ticket_item`**: one selector of a ticket. `id` (autoincrement), `ticket_id` (→ `ticket.id`, deleted with it), `position` (unique per ticket), `kind`, `selector` (JSON), `reserved_board_id` (→ `board.id`, unique: the board held for a starving ticket, plan U32) and `reserved_at`.

**`idempotency_key`**: `POST /leases` idempotency keys (plan KTD11). Primary key (`owner_kind`, `owner_name`, `key`); `request_hash`, `lease_id`, `ticket_id` (what the first request produced), `created_at` (indexed). Kept 10 minutes (`pruneIdempotencyKeys`).

### Operations and logs

**`operation`**: a server-side operation on a lease item. `id` (primary key), `lease_id` (→ `lease.id`, deleted with it), `board_id` (→ `board.id`), `kind` (`flash`, `capture`, `reset`, `power`), `state` (`running`, `succeeded`, `failed`, `interrupted`), `started_at`, `finished_at`, `error_code`. Indexed on `state` and `lease_id`. An operation still `running` at startup was interrupted by the restart (plan U10).

**`log_segment`**: the index of session log segment files under `/data/logs/<lease>/<board>/` (plan KTD7). `id` (autoincrement), `lease_id` (→ `lease.id`, deleted with it), `board_id`, `seq` (unique per lease and board), `path`, `boot_id`, `started_at` and `started_mono_us` (the wall and monotonic anchors of the segment's start, plan KTD3), `ended_at`, `size_bytes` (default 0).

### Events and settings

**`event`**: the event store behind `GET /events?since=` and the UI notifications. `id` (autoincrement; it increases, so it is the cursor), `type` (e.g. `ticket.granted`), `level` (`info`, `warning`, `error`), `at`, `board_id`, `lease_id`, `ticket_id`, `data` (JSON object), `notification` (default 0), `read_at`. Indexed on `at` and on (`notification`, `read_at`). Retention: `pruneEvents`.

**`setting`**: `key` (primary key), `value` (JSON), `updated_at`.

**`__drizzle_migrations`**: drizzle's record of applied migrations: `id`, `hash` (SHA-256 of the SQL file), `created_at` (the journal's `when`).

## Interfaces

Changing the schema:

1. Edit `src/db/schema.ts`.
2. Run `pnpm --filter @boardyard/server db:generate` (`drizzle-kit generate`), which writes the next `drizzle/<NNNN>_<name>.sql`, its snapshot and the journal entry. `--name <name>` names it.
3. Commit `drizzle/` with the schema change. The generated files are not edited by hand, and Biome skips the folder (`!packages/server/drizzle` in `biome.json`), so its formatting stays the generator's.

A migration must work on a database that has data: SQLite cannot add a `NOT NULL` column without a default, and drizzle-kit rebuilds a table (creates `__new_<table>`, copies, drops, renames) for changes SQLite cannot `ALTER`. CHECK constraints in `schema.ts` therefore name columns without their table, which would break in the renamed copy. Foreign keys are off while migrations run (see Data flow, step 6), so `ON DELETE CASCADE` does not fire inside a migration either: a data migration that deletes parent rows deletes their children itself, or `PRAGMA foreign_key_check` fails and the migration is rolled back with `foreign key check failed after migrating: …`.

## Failure modes

`openDatabase` throws a `MigrationError` (with `backupPath`, the backup or `null`) in three cases. The caller prints the message and exits; the server entry point that does so arrives with plan U4.

- A migration fails, including the foreign key check after it: everything is rolled back and the database is as it was before the migration. The message is `Database migration failed: <SQLite's message>. The database was left as it was; a copy taken before the migration is <backup path>.`, or ends with `The database was left as it was.` when the database was empty and so not backed up. A dangling foreign key reads `foreign key check failed after migrating: <the first five rows of PRAGMA foreign_key_check as JSON>`.
- The backup before the migration fails (a full disk, missing permissions, a file in place of `backups/`): no migration runs, `backupPath` is `null`, and the message is `Database backup before migration failed: <cause>. No migration was applied; the database was left as it was.`, where `<cause>` is the error's message. A `.partial` file the failed backup had started is deleted, and so is the backup itself when only the fsync after the rename failed.
- The database was migrated by a newer server (its newest applied migration is newer than every one shipped, for example after a downgrade): `The database <path> was migrated by a newer boardyard (schema version <applied>; this server knows <shipped>). Run the newer version, or restore a backup from <dataDir>/backups.`

`openSqlite` (and so `openDatabase`) throws a plain `Error` when SQLite does not switch the file to WAL mode: `SQLite could not switch <path> to WAL mode (journal mode is <mode>); the data directory must be on a local file system.` It closes the connection first. The caller handles it like a `MigrationError`: it prints the message and exits (plan U4).

A missing or broken migrations folder is a deployment error, also thrown as a plain `Error` by drizzle's `readMigrationFiles` before anything is opened for writing: `Can't find meta/_journal.json file`, or `No file <folder>/<tag>.sql found in <folder> folder` for a journal entry without its SQL file. The caller handles it the same way.

## Tests

| Test file | What it covers |
|---|---|
| `packages/server/test/db/migrate.test.ts` | `openDatabase` on an empty data directory (WAL, `synchronous = FULL`, foreign keys on, every table, no backup); a pending migration backs up first, the backup has the old schema and the data, and the migrated database (version N+1) keeps the data of version N; no backup when nothing is pending; a transaction committed only in the WAL file (connection left open, autocheckpoint off) is in the backup although a copy of the main file lacks it; a failing migration is rolled back, the error message names the backup, and the same server starts again on the database; a migration leaving a dangling foreign key is rolled back; a database from a newer server is refused; only the newest 3 backups are kept, and the `-wal` and `-shm` files next to a deleted one go with it; the backup just written is kept although a clock that is behind names it older than the three before it; a planted `.partial` file is deleted by the next backup and an unrelated file is kept; an old `.partial` file is deleted even when the backup after it fails (a non-empty directory at the new backup's path makes the rename fail), and the failed backup's own `.partial` file is deleted too; a failing backup (a file in place of `backups/`) is a `MigrationError` and applies nothing; a migration that rebuilds `board` the way drizzle-kit does (`__new_board`, copy, drop, rename) keeps the `board_settings` and `board_interface` rows and the `ON DELETE CASCADE` reference, which drizzle's own `migrate()` would delete; `openSqlite(":memory:")` is refused because it cannot use WAL. Pending migrations come from a copy of `drizzle/` with extra SQL files (`test/db/helpers.ts`); the expected schema versions and backup names count from the number of shipped migrations in `drizzle/meta/_journal.json`, so a new migration does not change the tests. |
| `packages/server/test/db/repository.test.ts` | `Repository.transaction` commits, rolls back on a throw, and refuses a promise at run time, and at compile time through a `@ts-expect-error` that `pnpm typecheck` checks; a refused promise that rejects later leaves no unhandled rejection and is reported as a process warning; settings round-trip as JSON; event retention, including unread and read notifications; idempotency-key retention; the `lease_item_target` and `lease_end_reason_with_end` CHECKs and a foreign key. |
| `packages/server/test/db/schema.test.ts` | `schema.ts` matches the last migration's snapshot, using `generateSQLiteMigration` from `drizzle-kit/api`: a schema change without `db:generate` fails it. |

Not covered: the fsyncs of `backups/` and its parent (their effect shows only on a power loss), and the deletion of the backup when that fsync fails (it needs an `EIO`); an unclean shutdown in the middle of a migration (SQLite's rollback is relied on) or of a backup (the test plants the `.partial` file instead of killing a process); a really full disk (the backup failure is provoked with a file in place of `backups/`); and two processes migrating the same database at once, where the applied set read again under the write lock is relied on, because a test of the race would be flaky.

## See also

- [The API technical document](api-technical.md): the shared enums the schema stores.
- [Server and database decisions](../decisions/server.md).
- [The development guide](../guides/development.md): commands and workspace.
