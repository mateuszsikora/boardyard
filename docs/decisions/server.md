# Server and database decisions

Decisions taken while building the server's storage (plan U3): the SQLite schema, the migration runner and the pre-migration backup. What the schema holds is in [the server technical document](../features/server-technical.md).

## Times are stored as UTC milliseconds in integer columns

Status: decided

Every time column is an `integer` of milliseconds since the epoch, which Drizzle reads as a `Date` (`timestamp_ms`). An epoch number has no time zone to get wrong, so deadlines are absolute UTC as plan KTD3 needs, and comparisons such as `ended_at < ?` in retention are plain integer comparisons that use the indexes. The API's ISO strings are produced at the edge.

**Rejected:** ISO 8601 text, because ordering and arithmetic in SQL then depend on every writer using the same format and precision. **Rejected:** seconds, because heartbeats and the 30 s write throttle (plan KTD2) want finer times than that.

## Enum columns are not checked by SQLite

Status: decided

Enum columns (board status, lease mode, end reason, ticket state, …) take their values from the shared zod enums, so TypeScript refuses a wrong value at every write, but the table has no CHECK constraint for them. SQLite cannot alter a CHECK: adding a board status would make drizzle-kit rebuild the `board` table and copy every row, on an SD card, for a value the type checker already guards. Only structural rules that will not change get a CHECK: a lease item names a board or a resource, and a lease has an end reason exactly when it has ended.

**Rejected:** CHECK constraints on every enum, because each new value of a shared enum would cost a table rebuild migration.

## Lease and ticket items name a board or a resource

Status: decided

A `lease_item` or `ticket_item` has a `kind` (`board`, `wifi-ap`, `ble`, `sim`). A board item points at `board.id`, any other kind at `resource.id`, and a CHECK requires exactly that pair. Boards stay out of the `resource` table, which the spec defines for network resources, so a board has one identity and no `resource` row to keep in step with it, while multi-resource leases (plan R6) are first-class from the first migration.

**Rejected:** a `resource` row for every board, because every board would need a second row created and deleted with it, and every lookup of a lease's boards would go through it.

## Line state is stored per lease item, not per lease

Status: decided

Plan U3 says the lease carries its persisted line state. Each board of a multi-item lease has its own tunnel and its own baud, DTR and RTS (plan KTD8, plan KTD22), so `baud`, `dtr`, `rts` and the RFC2217 `telnet_state` are columns of `lease_item`. A single-board lease has one item, so it reads the same.

**Rejected:** columns on `lease`, because a two-board lease could not keep two baud rates.

## Boards are never deleted, and history keeps no foreign keys to what it describes

Status: decided

v1 has no way to forget a board: a board that disappears stays a row with its status, so its tags, settings and odometer are there when it comes back (plan KTD4, KTD24). The tables that only describe a board (`board_interface`, `board_settings`, `board_health`) are deleted with it (`ON DELETE CASCADE`), so a future "forget board" removes them in one statement. The tables that record what happened to a board (`lease_item.board_id`, `operation.board_id`, `ticket_item.reserved_board_id`) refer to it without a cascade, so such a delete fails while history names the board, instead of silently erasing that history.

References from history and logs carry no foreign key at all: `lease.ticket_id`, `lease.end_board_id`, `log_segment.board_id`, `event.board_id` / `lease_id` / `ticket_id`, and `idempotency_key.lease_id` / `ticket_id`. Events outlive the rows they mention under their own retention, and `end_board_id` names a board that ended a lease even if the board row changes later. `ticket.lease_id` does refer to `lease` without a cascade. Nothing in v1 trims lease history, so this blocks nothing today; whatever trims it later deletes the tickets of the leases it removes, or sets their `lease_id` to null, first.

**Rejected:** cascading every reference to `board`, because deleting a board would then erase its lease history. **Rejected:** foreign keys on events, because retention would have to follow every referenced table.

## The migration runner is ours, on drizzle's migration files

Status: decided

Migrations are the SQL files drizzle-kit generates, read with drizzle's `readMigrationFiles` and recorded in drizzle's `__drizzle_migrations` table with the same pending rule, so drizzle-kit and the server agree on what is applied. The loop that applies them is in `src/db/migrate.ts` instead of drizzle's `migrate()`, because the server must know whether anything is pending before it takes the backup, and because drizzle's migrator runs inside a transaction with foreign keys on: SQLite ignores `PRAGMA foreign_keys = OFF` inside a transaction, so a generated table rebuild (drop and rename) would cascade or fail. Ours turns foreign keys off before the transaction and runs `PRAGMA foreign_key_check` before committing.

**Rejected:** drizzle's `migrate()` with a separate pending check, because the table-rebuild problem stays. **Rejected:** a migration library of its own (umzug and the like), because drizzle-kit already generates the SQL from the schema.

## Backups use SQLite's online backup and keep the last three

Status: decided

The pre-migration backup is better-sqlite3's `backup()`, which reads through the connection and includes transactions committed only to the WAL file; a copy of the main file misses them after an unclean shutdown, which is exactly when the last lease grants matter. Backups are named `boardyard-<UTC time>-schema<N>.db`, time first so they sort, with the schema version (the count of applied migrations) rather than the package version, because the schema version says which server can open the file and the package version is `0.0.0` until releases start. Three are kept: enough to step back over two upgrades, little enough for an SD card. The `backups/` directory is fsynced after the rename, so the backup exists on disk before the migration it guards commits. The backup just written is always one of them, whatever its name: the RPi has no RTC (plan KTD3), so a backup taken at startup before NTP syncs can be named older than the ones before it, and pruning by name alone would delete it at once.

**Rejected:** `VACUUM INTO`, because it rewrites the file instead of copying pages, which takes longer and is not what the plan asked for. **Rejected:** copying `boardyard.db` together with `-wal` and `-shm`, because the copy is only consistent if nothing writes while it runs.

## A database from a newer server is refused

Status: decided

If the newest applied migration is newer than every migration the running server ships (an image downgrade, for example), `openDatabase` refuses to start with a message that says so and points at the backups. Starting anyway would run old code on a schema it does not know, and a later upgrade would then find a database whose state the old code may have broken. The check compares only the newest applied migration's journal time with the newest shipped one, so a database whose applied migrations differ from the shipped ones under an older timestamp (a migration file edited after release, for example) is not detected.

**Rejected:** starting and hoping the newer migrations were additive, because nothing records whether they were.
