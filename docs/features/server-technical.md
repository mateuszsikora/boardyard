# Server runtime and database: technical

How `packages/server` (`@boardyard/server`) runs and stores its state: the entry point and its commands, the configuration from the environment, the HTTP app every route goes through, startup and shutdown (plan U4, plan R21), the SQLite database in the data directory, its Drizzle schema, the migrations applied at startup with a backup taken first, the repository layer the domain core writes through (plan U3, plan KTD2, plan R7, plan R28), and the clock every timer of the server runs on (plan KTD3). What a user sets is in [the server user document](server-user.md). The principal seam and the scope check are in [the auth technical document](auth-technical.md), the admin socket in [the admin CLI technical document](admin-cli-technical.md), and the routes in [the API technical document](api-technical.md#server-routes).

## Data flow

| Module | What it holds |
|---|---|
| `src/main.ts` | The `boardyard` command (`main(args)`, run when the file is the entry point: `import.meta.main`, or on Node 24.0 and 24.1, which lack it, the real path of `process.argv[1]` equal to this module's), `startServer(config, options)`, `StartupError`, and the types `StartOptions` and `RunningServer`. |
| `src/config.ts` | `loadConfig(env)`, `dataDirFrom(env)`, `ConfigError`, `CONFIG_DEFAULTS`, `ENV` (the variable names), `ADMIN_SOCKET_FILE`, and the `Config` type. |
| `src/app.ts` | `createApp(options)`, the HTTP app, and the types `AppEnv`, `Services` and `AppOptions`. |
| `src/log.ts` | `Logger` (`info`, `warn`, `error(message, error?)`) and `consoleLogger`. |
| `src/db/schema.ts` | The Drizzle schema: one `sqliteTable` per table below, and the value lists `ITEM_KINDS`, `RESOURCE_TYPES`, `CLEANUP_MODES`, `OPERATION_KINDS` and `OPERATION_STATES`, with the JSON column types `EraseRegion` and `TelnetState`. |
| `src/db/client.ts` | `openSqlite` (a connection with the server's pragmas), `openDatabase` (directory, file, migrations, Drizzle handle), `DATABASE_FILE`, `BUSY_TIMEOUT_MS`, and the `Database` type. |
| `src/db/migrate.ts` | `migrateDatabase`, `pendingMigrations`, `MigrationError`, `MIGRATIONS_FOLDER`, `MIGRATIONS_TABLE`. |
| `src/db/backup.ts` | `backupDatabase`, `listBackups`, `pruneBackups`, `backupFileName`, `BACKUP_DIR`, `KEPT_BACKUPS`. |
| `src/db/repository.ts` | The `Repository` class (transactions, settings, retention), `EVENT_RETENTION_MS`, `IDEMPOTENCY_KEY_TTL_MS`, and the `Transaction` and `Queryable` types. |
| `drizzle/` | The migrations drizzle-kit generated from `schema.ts`: `0000_initial.sql`, `0001_ticket_end_reason.sql` (adds `ticket.end_reason`), `0002_session_log_gaps.sql` (records failed segment tails), `0003_lease_power_slot.sql` (stores the target slot and pending power recovery on each lease item), `0004_sim_boards.sql` (simulated board definitions), and `meta/_journal.json` with one snapshot per migration. |
| `src/clock.ts` | `Clock`, `systemClock`, `FakeClock`, `TimeoutHandle` and `MAX_TIMEOUT_MS` (see [Clock](#clock)). |
| `drizzle.config.ts` | drizzle-kit's configuration: dialect `sqlite`, schema `./src/db/schema.ts`, output `./drizzle`. |

### The boardyard command

`packages/server/package.json` declares `src/main.ts` as the `bin` `boardyard`; Node 24 runs it directly, stripping the types, and the `start` script is `node src/main.ts`. `main(args)` resolves to the exit code (`EXIT_CODES` of `@boardyard/shared`):

| Arguments | What runs |
|---|---|
| none, or `serve` | Sets `UV_THREADPOOL_SIZE` to `THREADPOOL_SIZE` (16) when it is unset or empty, before anything uses the libuv thread pool, which reads it once at its first use. The serial transports' reads and control calls, the session log writes ([the serial logs technical document](serial-logs-technical.md)) and the database backups all run on the pool, and its default of 4 threads is short for seven boards at once (plan U8). Then `startServer(loadConfig(process.env), { drivers, devices })`, where `drivers` is `[new EspDriver()]` ([the esp driver](boards-technical.md#the-esp-driver)) and `devices` is `new LinuxDeviceSource({ logger: consoleLogger })` on Linux and left out elsewhere; on another platform it then logs `device detection is off: it reads Linux sysfs and udev, and this is <process.platform>` at `warn`. Then it waits for `SIGTERM` or `SIGINT`, logs `<signal>: shutting down`, closes the server, and resolves 0 (1 when closing fails, logged as `shutdown failed`). |
| `admin …` | `runAdmin` ([the admin CLI technical document](admin-cli-technical.md#the-client)). |
| `openapi`, `openapi --out <file>` | Prints the OpenAPI document of an app built with `services: null`, or writes it to the file. Other arguments print the help to stderr and exit 2. The `openapi` script of the package runs `node src/main.ts openapi --out openapi.json`. |
| `--help`, `-h`, `help` | The help, exit 0. |
| anything else | The help on stderr, exit 2. |

A start that fails prints `boardyard: <message>` and exits 1 for a `StartupError`, a `ConfigError` or a `MigrationError`, whose messages are written for the owner; any other error is logged with `consoleLogger.error("boardyard could not start", error)` (stack included) and exits 1.

### The HTTP app

`createApp({ resolve, services, version?, logger?, operations? })` builds an `OpenAPIHono` app (`@hono/zod-openapi`) with:

1. `app.onError(errorHandler(logger))` and `app.notFound(notFoundHandler)`, which answer in the shared error format (`src/api/errors.ts`), and `validationHook` as the default hook of every route, so a request that fails its schema is `invalid_request`.
2. For every request, in order: the security headers, `principalMiddleware(resolve)` and `scopeMiddleware(operationResolver(operations))` ([the auth technical document](auth-technical.md#data-flow)).
3. The routes, each defined from its registry entry with `defineRoute` (`src/api/route.ts`): `registerVersionRoutes`, `registerBoardRoutes`, `registerLeaseRoutes`, `registerPowerRoute`, `registerFlashRoute`, `registerResetRoute`, `registerLogRoute`, `registerTunnel` (a WebSocket upgrade), `registerTicketRoutes`, `registerEventRoutes` (whose WebSocket handler is a plain `app.get`, outside the document), `registerAdminRoutes`, and last `registerOpenApiRoute`, so the document lists every HTTP route.
4. `checkRoutesRegistered(app.routes, operations)`: a route missing from the registry throws `UnregisteredRouteError` and the app is not built.

`services` is `{ dataDir, repo, engine, events, retention, logCursor, power?, operations?, readLog?, tunnel?, presence? }`, the data directory (flash uploads wait under its `uploads/`), the `Repository`, the `LeaseEngine`, the `EventBus` of `WS /events`, the log retention, the `LogCursorSource` of lease items ([the API technical document](api-technical.md#lease-and-ticket-routes)), the `PowerService`, the `BoardOperations` of flash and reset and the session log reader of `GET /leases/:id/log` ([the API technical document](api-technical.md#board-operation-routes); without them those routes answer `board_unavailable`), the tunnel's port and reset seam, and the board registry as the `BoardPresence` of board and lease answers (optional: without it a board that is not `offline` counts as present) the handlers use; `null` builds an app whose handlers throw `createApp: this app was built without services` (answered `internal_error`), which is enough for the OpenAPI document. `version` defaults to `SERVER_VERSION` (the `version` of `packages/server/package.json`), `logger` to `consoleLogger`, `operations` to `OPERATIONS`.

The HTTP listener serves the lease tunnel through the same authenticated WebSocket adapter as the event stream. It resolves a lease item's recording port before upgrade. A recognised ESP reset runs the driver's line sequence on that port on a UART bridge, and lends the port to the board driver's esptool run on USB-Serial/JTAG. The recording owns the abort signal used by the line controller and the reset for the duration of the lease item. See [RFC2217 tunnel internals](tunnel-technical.md).

The security headers are Hono's `secureHeaders` with `Content-Security-Policy: default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`, `X-Frame-Options: DENY`, and no `Strict-Transport-Security`, because v1 serves plain HTTP on the home network and HSTS would lock browsers out of a host that serves HTTP again; the rest are Hono's defaults (`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy: same-origin`, `Origin-Agent-Cluster`, `X-DNS-Prefetch-Control: off`, `X-Download-Options: noopen`, `X-Permitted-Cross-Domain-Policies: none`, `X-XSS-Protection: 0`). Error answers carry them too.

### Startup and shutdown

`startServer(config, { logger?, clock?, resolve?, devices?, drivers?, openTransport?, idleImages?, healthcheck?, cleanup? })`:

1. Throws `StartupError` (`OPEN_MODE_REFUSAL`) unless `config.insecureOpen` ([the auth technical document](auth-technical.md#open-mode)).
2. `listenAdminSocket(config.adminSocket)`: creates the data directory if needed and binds the admin socket, which answers 503 until step 5. It throws, rethrown as a `StartupError`, when another server answers on the socket or binds it first, or a non-socket is at its path ([the admin CLI technical document](admin-cli-technical.md#the-socket)). Binding comes before the database, so a second server on a data directory never starts a lease engine on it.
3. `openDatabase({ dataDir })` (below), then `clearUploads(dataDir)`, which removes flash uploads a crash left in `<dataDir>/uploads/`, then `new LeaseEngine({ repo, clock?, onError })`. The engine's `onError` logs `lease engine:` with the error. Then a `BoardRegistry` on the engine, with `new DriverRegistry(drivers ?? [])` (generic-serial alone when `drivers` is left out; `boardyard serve` passes the esp driver, tests the fake driver), the clock and the logger ([the boards technical document](boards-technical.md#the-board-registry)). The server registers lease recording listeners before the engine starts, to restore active sessions. Before that it also builds the cleanup pipeline (images from `idleImages`, default `idleImagesIn(config.idleFirmwareDir)`), registers it with `engine.setCleanupHandler` (a `cleanup` handler given in the options replaces it, wrapped so a simulated board's simulator is still released; tests of other features pass `resetOnlyCleanup()`), registers `countLeases`, and builds the healthcheck and the board actions ([the cleanup technical document](cleanup-technical.md#server)). Then `new RestartRecovery({ engine, timesyncDir: config.timesyncDir, present: registry.isPresent, logger })` starts the engine with the restart grace and watches the clock before it enforces deadlines from before the restart ([the leases technical document](leases-technical.md#restart-recovery)). Then, when `devices` (a `DeviceSource`) is given, `devices.start(listener)`, which resolves after the events of its first scan: the listener logs every event at `info` with `describeEvent` and hands it to `registry.handle`, which records hubs and their slots (`recordHub`, logging `hub at <path> changed from <vid>:<pid> to <vid>:<pid>; the power settings of its slots start over` at `warn` when another hub was recorded at that path, [the boards technical document](boards-technical.md#hubs-and-slots-in-the-database)) and turns devices into boards. Without `devices` the server sees no device. Then `registry.reconcile()`, which marks the boards that the first scan did not find `offline` (a `cleaning` board whose device waits for its probe stays `cleaning`, and a board under a lease is left to restart recovery), then `recovery.checkBoards()`, which ends with `server_restart` the leases whose board the scan did not find, then `power.recover` and `operations.recover()`, and the healthcheck of free boards starts (unless `healthcheck: false`). Then `new EventBus(engine.scheduler, repo.db, onError)`, whose `onError` logs `events:` with the error.
4. Two apps on the same services (`logCursor` reads the recording position, `presence` the registry): one with `resolve` (default `openModeResolver`) for TCP, and one with `adminSocketResolver`, which the admin socket starts serving (`serve`).
5. The TCP app is served on `config.host:config.port` by `createAdaptorServer` of `@hono/node-server`, given a `WebSocketServer` of `ws` with `noServer: true`, so WebSocket upgrades go through the app like any request ([the decision](../decisions/server.md#websockets-are-served-by-ws-through-the-node-adapter)).
6. Logs `openModeWarning(url)` at `warn` and `boardyard <version> listening on <url>; admin socket <path>` at `info`, where `url` is `http://<address>:<port>` as bound (an IPv6 address in brackets).

It resolves to a `RunningServer`: `url`, `port` (the bound one, useful with port 0), `adminSocket`, `engine`, `repo`, `devices` (the device source, or null), `boards` (the board registry), `sims`, `recordings`, `cleanup` (the pipeline), `healthcheck`, `recovery` (the `RestartRecovery`), `events`, and `close()`. `close()` first closes the event bus (each `WS /events` subscriber gets `1001`) and every other WebSocket with `1001` and `The server is shutting down.`, because the HTTP server's close waits for upgraded sockets. It waits up to `WEBSOCKET_CLOSE_GRACE_MS` (1000 ms) for the clients to answer, then terminates the sockets left (a dead network, a client that stopped reading), and terminates any upgrade that completes during the shutdown, so no client can hold it up. Then it closes the admin socket and the HTTP server (ending open connections), stops the cleanup pipeline (its running steps are aborted, and every cleanup from then on ends `aborted`, which the engine never applies, so a board being cleaned keeps `cleaning` with `needs_cleanup` whatever the order of the steps below; [the cleanup technical document](cleanup-technical.md#the-cleanup-pipeline)) and the healthcheck, stops the device source and the board registry (`stop`: its re-enumeration windows are cleared and its probes and eFuse reads aborted; `close` waits for them to return with `settled`), then the clock watch of restart recovery and the engine, waits for the aborted cleanups to release their boards and simulators (`engine.settled()`), closes serial ports and flushes session logs before closing the database. It runs once: a second call returns the same promise. A failure in steps 3 to 6 runs `close()` (closing what was opened so far) before rethrowing.

The recording service starts log retention with the disk guard and waits for an in-flight sweep before closing the database. Retention uses the data directory and the same SQLite segment index as the recording service.

### The database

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

`src/clock.ts` is the clock the server injects wherever time matters (plan KTD3), so tests run on a fake one. A `Clock` has `now()`, the wall time as a `Date` (UTC; it can jump either way when NTP syncs, because the RPi has no RTC, so it is never used to measure time), `monotonic()`, milliseconds on a clock with an arbitrary origin that never goes back, and `setTimeout(callback, ms)` / `clearTimeout(handle)` on that monotonic clock. Deadlines are kept on the monotonic clock and converted to UTC only to store or show them. Whether the wall clock is synchronized after a restart is restart recovery's question: it waits for systemd-timesyncd's `synchronized` file in `config.timesyncDir` ([the leases technical document](leases-technical.md#restart-recovery)).

- `systemClock` uses `Date`, `performance.now()` and Node timers. Its timers are unref'd, so a pending one never keeps the process alive, and a delay longer than `MAX_TIMEOUT_MS` (2^31 − 1 ms, about 24.8 days, the longest Node's `setTimeout` takes) is split into several timeouts instead of firing at once.
- `FakeClock(start = "2026-11-27T10:00:00Z")` moves only when told: `advance(ms)` moves both clocks and runs every timeout that falls due within the step, earliest first (ties in the order they were set), with both clocks at the timeout's due time while it runs, including timeouts that a callback sets within the step; a negative step throws a `RangeError` (`FakeClock.advance: time cannot go back`). `setWall(date)` moves wall time alone, like an NTP step, and runs nothing. `pending` counts the timeouts not yet run.

### Repository layer

`new Repository(db)` wraps the Drizzle handle. Every method takes an optional last argument `q`, the database or an open transaction, so the domain core can call them inside its own transaction.

- `transaction(work)` runs `work(tx)` in one `BEGIN IMMEDIATE` transaction: it commits when `work` returns and rolls back when it throws. `work` must be synchronous (better-sqlite3 transactions are), so a scheduler transition reads and writes with nothing else running in between (plan KTD2). A `work` that returns a promise is rolled back with `Repository.transaction: work must be synchronous; it returned a promise.`; the type of `work` refuses one too. Only what ran before the first `await` is rolled back: code after it still holds `tx`, and its writes run in autocommit, outside any transaction. A later rejection of that promise cannot end the process as an unhandled rejection: it is reported with `process.emitWarning` as `Repository.transaction: refused async work failed later: <message>`, because its writes may already have been committed.
- `getSetting(key)` returns the stored JSON value or `undefined`; `setSetting(key, value, now)` inserts or overwrites it.
- `pruneEvents(now)` deletes events older than `EVENT_RETENTION_MS` (30 days), so `GET /events?since=` has a defined horizon. A notification (`notification = 1`) is kept while unread, and until 30 days after `read_at`. Before deleting, it raises the setting `events.prunedThrough` (`EVENTS_PRUNED_THROUGH_KEY`) to the highest ID it deletes, so a crash in between leaves the mark too high rather than too low. Returns the number of deleted rows.
- `eventsPrunedThrough()` is that mark, 0 before any event was deleted (or for a stored value that is not a positive whole number); `GET /events` refuses a cursor below it ([the API technical document](api-technical.md#event-routes)).
- `pruneIdempotencyKeys(now)` deletes idempotency keys older than `IDEMPOTENCY_KEY_TTL_MS` (10 minutes, plan KTD11). Returns the number of deleted rows.

The lease engine calls both every 10 minutes from its maintenance timer ([the leases technical document](leases-technical.md#startup-and-maintenance)).

## Schema

The database is `<dataDir>/boardyard.db`. Column names are snake_case. Times are UTC milliseconds since the epoch in an `integer` column, which Drizzle reads as a `Date` (`timestamp_ms`); deadlines are therefore absolute UTC, as plan KTD3 needs. Booleans are `integer` 0 or 1. JSON columns are `text`. Enum columns take their values from `@boardyard/shared` (for example `BoardStatusSchema.options`) or from the lists in `schema.ts`; SQLite does not check them ([the decision](../decisions/server.md#enum-columns-are-not-checked-by-sqlite)). The auth tables (`user`, `session`, `account`, `api_key`) come from Better Auth's generator in plan U22.

### Topology

**`hub`**: a USB hub. `path` (primary key, the USB path), `vid`, `pid`, `first_seen_at`.

**`slot`**: a hub socket. `id` (primary key, e.g. `1-2.1:3`), `hub_path` (→ `hub.path`), `port`, `usb3_twin` (USB path of the USB3 twin port, nullable), `power_backend` (`none` by default, `fake`, `uhubctl`), `power_verdict` (`unverified` by default, `none`, `per-port`, `ganged`), `power_verdict_at`, `power_state` (`unknown` by default, `on`, `off`; kept across restarts, plan R7), `first_seen_at`. Unique on (`hub_path`, `port`).

### Boards

**`board`**: one row per fingerprint (plan KTD4). `id` (primary key, e.g. `c6-a1b2c3`), `family`, `chip` (null for generic-serial), `fingerprint_kind` (`mac`, `usb-serial`, `slot`) and `fingerprint_value`, unique together; `status` (a `BoardStatus`), `status_detail` (refines the status, e.g. `flash_worn`), `recoverable` (default 0), `flash_size` (bytes), `last_slot_id` (→ `slot.id`), `needs_cleanup` (default 0; set when a lease ends, cleared only by a finished cleanup, plan KTD20), `efuse_baseline` (JSON: each eFuse's raw value from `espefuse summary --format json`, [the boards technical document](boards-technical.md#the-esp-driver)) and `efuse_baseline_at`, `first_seen_at`, `last_seen_at`. Because the board ID is derived from the fingerprint, the tables keyed by `board_id` below follow the fingerprint.

**`board_interface`**: one USB serial interface of a board. `id` (autoincrement), `board_id` (→ `board.id`, deleted with it), `type` (`uart`, `usb-serial-jtag`, `usb-cdc`), `slot_id` (→ `slot.id`), `vid`, `pid`, `usb_serial` (nullable), `last_seen_at`. Unique on (`board_id`, `type`); indexed on `slot_id`. Whether an interface is present, and its tty, are runtime state and not stored.

**`board_settings`**: what the owner edits in the UI. `board_id` (primary key, → `board.id`), `tags` (JSON array, default `[]`), `note`, `efuse_protection` (default 1), `keep_powered` ("don't power off", default 0), `cleanup` (`full` by default, or `reset`), `excluded` (out of the pool, default 0), `led` (the LED `identify` blinks: `auto` by default, `none`, `gpio:<n>` or `ws2812:<n>`, plan R35; migration `0005_cleanup`), `updated_at`.

**`board_health`**: flash health and the odometer (plan KTD24), part of the backup export (plan R29). `board_id` (primary key, → `board.id`), `scope` (`fingerprint`, or `slot` for a weak, slot-bound fingerprint), `since` (first seen), `erase_regions` (JSON array of `{offset, size, cycles}`, default `[]`), the counters `flash_writes`, `leases`, `leased_seconds`, `powered_seconds`, `cleanups`, `resets`, `power_cycles` (all default 0), `failures` (JSON object of counts by kind, default `{}`), and the last results `last_verify_at` / `last_verify_ok`, `last_self_test_at` / `last_self_test_flash` (`ok`, `fail`) / `last_self_test_psram` (e.g. `8MB`), `last_deep_test_at` / `last_deep_test_ok`, and `flash_warnings` (JSON array of `{sector, at}`, the self-test sectors whose failure a passing deep test turned into a warning, at most 20, default `[]`; migration `0005_cleanup`). What writes them is in [the cleanup technical document](cleanup-technical.md#flash-health-and-the-deep-test).

**`resource`**: a network or virtual resource (plan M4). `id` (primary key), `type` (`wifi-ap`, `ble`, `sim`), `interface`, `settings` (JSON object, default `{}`). Boards are not rows here.

### Leases and the queue

**`lease`**: every lease, active or ended; ended rows are the lease history. `id` (primary key), `owner_kind` (`token`, `owner`) and `owner_name` (the token's name, or `owner`), `mode` (`normal`, `long`, `hold`), `label`, `note` (a hold's note), `ticket_id` (the ticket it was granted from, if any), `idle_timeout` and `max_duration` (seconds, nullable), `created_at`, `claimed_at` (plan KTD11), `last_activity_at` (written at most once per 30 s, plan KTD2), the UTC deadlines `idle_expires_at`, `hard_expires_at` and `until`, and the end: `ended_at`, `end_reason` (a `LeaseEndReason`), `end_detail`, `end_board_id`. A CHECK (`lease_end_reason_with_end`) makes `end_reason` set exactly when `ended_at` is. Indexed on `ended_at` and on the owner.

**`lease_item`**: one resource of a lease (plan R6, plan KTD22). `id` (autoincrement), `lease_id` (→ `lease.id`, deleted with it), `position` (unique per lease), `kind` (`board`, `wifi-ap`, `ble`, `sim`), `board_id` (→ `board.id`) or `resource_id` (→ `resource.id`), `selector` (JSON, the selector as requested), `tunnel_flashed` (default 0; set once the agent flashed through the tunnel, so cleanup erases the whole flash, plan U12, plan U15), `flash_regions` (JSON array of `{offset, size}`, default `[]`: the ranges server-side flashes wrote during the lease, which cleanup's partial erase covers too; migration `0005_cleanup`), and the persisted line state of the item's tunnel (plan KTD8, plan KTD20): `baud`, `dtr`, `rts`, `telnet_state` (JSON `{options}`). A CHECK (`lease_item_target`) requires `board_id` and no `resource_id` for a `board` item, and the reverse for any other kind ([the decision](../decisions/server.md#lease-and-ticket-items-name-a-board-or-a-resource)). Indexed on `board_id`.

**`ticket`**: a place in the queue. `id` (primary key), `owner_kind`, `owner_name`, `state` (a `TicketState`), `queue_order` (unique; lower is older), `mode` (`normal`, `long`), `idle_timeout`, `until`, `label`, `created_at`, `last_heartbeat_at` (null for owner tickets, plan KTD12; written at most once per 30 s), `starving_since`, `lease_id` (→ `lease.id`, the granted lease), `ended_at`, `end_error_code` (e.g. `no_matching_board`), `end_reason` (refines the code: who cancelled the ticket, `client`, `owner`, `token_revoked` or `token_expired`; added by `0001_ticket_end_reason.sql`). Indexed on `state`.

**`ticket_item`**: one selector of a ticket. `id` (autoincrement), `ticket_id` (→ `ticket.id`, deleted with it), `position` (unique per ticket), `kind`, `selector` (JSON), `reserved_board_id` (→ `board.id`, unique: the board held for a starving ticket, plan U32) and `reserved_at`.

**`idempotency_key`**: `POST /leases` idempotency keys (plan KTD11). Primary key (`owner_kind`, `owner_name`, `key`); `request_hash`, `lease_id`, `ticket_id` (what the first request produced), `created_at` (indexed). Kept 10 minutes (`pruneIdempotencyKeys`).

### Operations and logs

**`operation`**: a server-side operation on a lease item: power actions, and the flash and reset of plan U13 (`BoardOperations`, [the leases technical document](leases-technical.md#flash-and-reset-operations)), which write no `capture` rows; a capture is part of its flash or reset. `id` (primary key), `lease_id` (→ `lease.id`, deleted with it), `board_id` (→ `board.id`), `kind` (`flash`, `capture`, `reset`, `power`), `state` (`running`, `succeeded`, `failed`, `interrupted`), `started_at`, `finished_at`, `error_code`. Indexed on `state` and `lease_id`. An operation still `running` at startup was interrupted by the restart (plan U10).

**`log_segment`**: the index of session log segment files under `/data/logs/<lease>/<board>/` (plan KTD7). `id` (autoincrement), `lease_id` (→ `lease.id`, deleted with it), `board_id`, `seq` (unique per lease and board), `path`, `boot_id` (the ID of the server run that wrote the segment), `started_at` and `started_mono_us` (the wall time of the segment's start and the log's µs timestamp at that moment, plan KTD3), `ended_at`, `size_bytes` (confirmed bytes, default 0), `lost_bytes` (default 0), and `gap_us` (null unless a write lost data). The serial module writes and reads it ([the serial logs technical document](serial-logs-technical.md#schema)).

### Events and settings

**`event`**: the event store behind `GET /events?since=` and the UI notifications. `id` (autoincrement; it increases, so it is the cursor), `type` (e.g. `ticket.granted`), `level` (`info`, `warning`, `error`), `at`, `board_id`, `lease_id`, `ticket_id`, `data` (JSON object), `notification` (default 0; 1 for the `board.status` of `error`, `tainted` and `unreachable` and for `board.flash_health` warnings and errors other than `verify_failed`), `read_at`. Indexed on `at` and on (`notification`, `read_at`). Retention: `pruneEvents`.

**`setting`**: `key` (primary key), `value` (JSON), `updated_at`. Besides the lease settings it holds `events.prunedThrough`, which `pruneEvents` writes and nobody sets by hand.

**`__drizzle_migrations`**: drizzle's record of applied migrations: `id`, `hash` (SHA-256 of the SQL file), `created_at` (the journal's `when`).

## Interfaces

Changing the schema:

1. Edit `src/db/schema.ts`.
2. Run `pnpm --filter @boardyard/server db:generate` (`drizzle-kit generate`), which writes the next `drizzle/<NNNN>_<name>.sql`, its snapshot and the journal entry. `--name <name>` names it.
3. Commit `drizzle/` with the schema change. The generated files are not edited by hand, and Biome skips the folder (`!packages/server/drizzle` in `biome.json`), so its formatting stays the generator's.

A migration must work on a database that has data: SQLite cannot add a `NOT NULL` column without a default, and drizzle-kit rebuilds a table (creates `__new_<table>`, copies, drops, renames) for changes SQLite cannot `ALTER`. CHECK constraints in `schema.ts` therefore name columns without their table, which would break in the renamed copy. Foreign keys are off while migrations run (see Data flow, step 6), so `ON DELETE CASCADE` does not fire inside a migration either: a data migration that deletes parent rows deletes their children itself, or `PRAGMA foreign_key_check` fails and the migration is rolled back with `foreign key check failed after migrating: …`.

## Configuration

`loadConfig(env = process.env)` reads the variables of `ENV`; an empty value counts as unset.

| Variable | Field | Default | Check |
|---|---|---|---|
| `BOARDYARD_DATA_DIR` | `dataDir` | `/data` | none; `adminSocket` is `<dataDir>/admin.sock`. |
| `BOARDYARD_HOST` | `host` | `0.0.0.0` | none; `listen` fails on an address the machine does not have. |
| `BOARDYARD_PORT` | `port` | `80` | one to five digits, 0 to 65535 (0: a free port). |
| `BOARDYARD_INSECURE_OPEN` | `insecureOpen` | `false` | `1` gives true; any other value is a `ConfigError`. |
| `BOARDYARD_TIMESYNC_DIR` | `timesyncDir` | `/run/systemd/timesync` (`CONFIG_DEFAULTS.timesyncDir`) | none; a directory that does not exist means the clock is trusted 2 minutes after the start ([the leases technical document](leases-technical.md#restart-recovery)). |
| `BOARDYARD_IDLE_FIRMWARE_DIR` | `idleFirmwareDir` | `DEFAULT_IDLE_FIRMWARE_DIR`: `firmware/idle/dist` three directories above `src/config.ts`, the checkout's own | none; a missing image fails the cleanup of that chip ([the cleanup technical document](cleanup-technical.md#failure-modes)). |

`boardyard serve` also sets Node's `UV_THREADPOOL_SIZE` to 16 when it is unset or empty ([The boardyard command](#the-boardyard-command)); a value the owner sets is kept. `startServer` does not touch it, so tests run with Node's default.

Simulated boards (plan KTD16) are off: no variable turns them on.

Port 80 is the default so `boardyard.local`, the CLI's default server address, needs no port ([the decision](../decisions/server.md#the-server-listens-on-port-80-by-default)). Lease settings are not configuration: they are rows of the `setting` table ([the leases technical document](leases-technical.md#configuration)).

## Failure modes

`openDatabase` throws a `MigrationError` (with `backupPath`, the backup or `null`) in three cases. `main` prints `boardyard: <message>` and exits 1.

- A migration fails, including the foreign key check after it: everything is rolled back and the database is as it was before the migration. The message is `Database migration failed: <SQLite's message>. The database was left as it was; a copy taken before the migration is <backup path>.`, or ends with `The database was left as it was.` when the database was empty and so not backed up. A dangling foreign key reads `foreign key check failed after migrating: <the first five rows of PRAGMA foreign_key_check as JSON>`.
- The backup before the migration fails (a full disk, missing permissions, a file in place of `backups/`): no migration runs, `backupPath` is `null`, and the message is `Database backup before migration failed: <cause>. No migration was applied; the database was left as it was.`, where `<cause>` is the error's message. A `.partial` file the failed backup had started is deleted, and so is the backup itself when only the fsync after the rename failed.
- The database was migrated by a newer server (its newest applied migration is newer than every one shipped, for example after a downgrade): `The database <path> was migrated by a newer boardyard (schema version <applied>; this server knows <shipped>). Run the newer version, or restore a backup from <dataDir>/backups.`

`openSqlite` (and so `openDatabase`) throws a plain `Error` when SQLite does not switch the file to WAL mode: `SQLite could not switch <path> to WAL mode (journal mode is <mode>); the data directory must be on a local file system.` It closes the connection first. `main` logs it as `ERROR: boardyard could not start` with the error and exits 1.

A missing or broken migrations folder is a deployment error, also thrown as a plain `Error` by drizzle's `readMigrationFiles` before anything is opened for writing: `Can't find meta/_journal.json file`, or `No file <folder>/<tag>.sql found in <folder> folder` for a journal entry without its SQL file. `main` handles it the same way.

Startup failures of the runtime:

| Condition | Error | Message |
|---|---|---|
| No `BOARDYARD_INSECURE_OPEN=1` | `StartupError` | See [the auth technical document](auth-technical.md#failure-modes). |
| A variable that cannot be used | `ConfigError` | `BOARDYARD_PORT must be a TCP port number from 0 to 65535; got "<value>".`, `BOARDYARD_INSECURE_OPEN must be 1 or unset; got "<value>".` |
| Another server on the data directory, or a non-socket at the socket path | `StartupError` | `Another boardyard server answers on <path>; stop it first, since one server owns a data directory.`, `<path> exists and is not a socket; move it away so the admin socket can be created there.` |
| A route missing from the operation registry | `UnregisteredRouteError` | See [the auth technical document](auth-technical.md#failure-modes); logged with its stack, since it is a bug. |
| The port is taken, or the host is not an address of the machine | the `listen` error (`EADDRINUSE`, `EADDRNOTAVAIL`) | Node's message, logged with its stack. |

## Tests

| Test file | What it covers |
|---|---|
| `packages/server/test/config.test.ts` | The defaults with no variable at all (the idle firmware directory ending in `/firmware/idle/dist`); every variable read, and an empty one treated as unset; ports that are not a number from 0 to 65535 refused; `BOARDYARD_INSECURE_OPEN` other than `1` refused. |
| `packages/server/test/db/migrate.test.ts` | `openDatabase` on an empty data directory (WAL, `synchronous = FULL`, foreign keys on, every table, no backup); a pending migration backs up first, the backup has the old schema and the data, and the migrated database (version N+1) keeps the data of version N; no backup when nothing is pending; a transaction committed only in the WAL file (connection left open, autocheckpoint off) is in the backup although a copy of the main file lacks it; a failing migration is rolled back, the error message names the backup, and the same server starts again on the database; a migration leaving a dangling foreign key is rolled back; a database from a newer server is refused; only the newest 3 backups are kept, and the `-wal` and `-shm` files next to a deleted one go with it; the backup just written is kept although a clock that is behind names it older than the three before it; a planted `.partial` file is deleted by the next backup and an unrelated file is kept; an old `.partial` file is deleted even when the backup after it fails (a non-empty directory at the new backup's path makes the rename fail), and the failed backup's own `.partial` file is deleted too; a failing backup (a file in place of `backups/`) is a `MigrationError` and applies nothing; a migration that rebuilds `board` the way drizzle-kit does (`__new_board`, copy, drop, rename) keeps the `board_settings` and `board_interface` rows and the `ON DELETE CASCADE` reference, which drizzle's own `migrate()` would delete; `openSqlite(":memory:")` is refused because it cannot use WAL. Pending migrations come from a copy of `drizzle/` with extra SQL files (`test/db/helpers.ts`); the expected schema versions and backup names count from the number of shipped migrations in `drizzle/meta/_journal.json`, so a new migration does not change the tests. |
| `packages/server/test/db/repository.test.ts` | `Repository.transaction` commits, rolls back on a throw, and refuses a promise at run time, and at compile time through a `@ts-expect-error` that `pnpm typecheck` checks; a refused promise that rejects later leaves no unhandled rejection and is reported as a process warning; settings round-trip as JSON; event retention and the `events.prunedThrough` mark it raises, including unread and read notifications; idempotency-key retention; the `lease_item_target` and `lease_end_reason_with_end` CHECKs and a foreign key. |
| `packages/server/test/db/schema.test.ts` | `schema.ts` matches the last migration's snapshot, using `generateSQLiteMigration` from `drizzle-kit/api`: a schema change without `db:generate` fails it. |

`startServer` itself is exercised by the tests of [the auth](auth-technical.md#tests) and [admin CLI](admin-cli-technical.md#tests) technical documents (open mode, the refusal, the admin socket, a second server on the same data directory) and of [the boards technical document](boards-technical.md#tests) (a device source, `recordHub` at startup, the source stopped by `close`, `GET /boards` listing the plugged boards), and the app by those of [the API technical document](api-technical.md#tests) (security headers, error format, the lease, ticket and event routes over HTTP, `WS /events` and its `1001` close at shutdown). `test/helpers.ts` starts a server on `127.0.0.1` and port 0 in a temporary data directory, with a `MemoryLogger` that keeps what it logged, and closes it after each test; its cleanup is `resetOnlyCleanup()` unless the test asks for the pipeline (`pipeline: true`, as `test/cleanup/admin.test.ts` does).

Not covered: the signal handling of `boardyard serve` (the tests call `startServer` and `close` directly); a port already in use; the entry-point check on Node 24.0 and 24.1 (the tests run a Node with `import.meta.main`). Also not covered: the fsyncs of `backups/` and its parent (their effect shows only on a power loss), and the deletion of the backup when that fsync fails (it needs an `EIO`); an unclean shutdown in the middle of a migration (SQLite's rollback is relied on) or of a backup (the test plants the `.partial` file instead of killing a process); a really full disk (the backup failure is provoked with a file in place of `backups/`); and two processes migrating the same database at once, where the applied set read again under the write lock is relied on, because a test of the race would be flaky.

## See also

- [The API technical document](api-technical.md): the shared enums the schema stores.
- [Server and database decisions](../decisions/server.md).
- [The development guide](../guides/development.md): commands and workspace.

The server constructs a shared `PowerService` for both HTTP apps, and a `BoardOperations` whose board reservation is the power service's `withBoard`. Its driver calls go through `registry.operate`, or for a simulated board through `withDeadline` with the esp driver on the simulator's RFC2217 loopback port (`LeasedSimBoards.driverPort`) and four times the deadline (`simDeadlineMs`, [the simulated boards technical document](sim-boards-technical.md)); a `sim` board's driver is the esp driver. After `power.recover`, `operations.recover()` marks flashes and resets a restart cut off as `interrupted`, and shutdown stops running operations (`operations.close()`, answered `interrupted`) before it drains power operations. It uses the lease recording's logical port and the board registry's driver for reset and fingerprint verification. Shutdown drains power operations before closing the database. See [slot power backends](power-technical.md).

## Simulated boards

Migration `0004_sim_boards.sql` stores the board ID, chip, MAC and initial image filename in `sim_board`. Closing the server also closes the RFC2217 listeners and simulator processes. See [simulated boards](sim-boards-technical.md).
