# Server and database decisions

Decisions taken while building the server's storage (plan U3), runtime (plan U4) and serial layer (plan U8): the SQLite schema, the migration runner, the pre-migration backup, the configuration, the principal of open mode, the admin socket, and the serial ports and session logs. What the server does is in [the server technical document](../features/server-technical.md).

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

## The server listens on port 80 by default

Status: decided

`BOARDYARD_PORT` defaults to 80, so the CLI's default server address `boardyard.local` (docs/spec.md, "Client") and a browser reach the farm without a port. The container runs as root with `network_mode: host` (plan KTD5), where port 80 needs nothing more. A development server on Linux without root sets a port above 1023; `0` picks a free one, which the tests use.

**Rejected:** a high port such as 8080 by default, because every client would then need the port in its configuration, against the spec's "nothing to configure".

## The development principal owns its leases as a token

Status: superseded (#23)

Replaced by [a token's name owns its leases](auth.md#a-tokens-name-owns-its-leases-so-token-names-are-unique): open mode and its development principal are gone.

In open mode every HTTP caller is one principal whose `owner` is the token `development` (`{ kind: "token", name: "development" }`), although it also has owner scope. Scope decides which routes a principal may call; the `owner` decides whose leases are whose and which limit applies. As a token it is held to `leaseLimitPerToken` like the agents of M2 will be, so the limit plan U4 wires is exercised in M1, and the leases it creates look like agent leases in the board list and `boardyard admin status`. All M1 agents share that one limit; `boardyard admin settings set leaseLimitPerToken` raises it.

**Rejected:** the owner (`kind: "owner"`), because the owner has no lease limit and its leases would read as the owner's holds and tickets in every view.

## The admin socket serves owner routes only

Status: decided

The admin socket serves the same app as the TCP port, with a resolver that always returns the owner principal with `owner` scope and no `agent` scope, so `boardyard admin` reaches exactly the owner operations of the registry (plan KTD13, plan KTD23) and the scope check runs on the socket like everywhere else. Agent routes need a token or a session from M2 on, and the socket is neither. The socket file is created under a narrowed umask and then set to mode `0600`; that, and only that, is its authentication. A server binds the socket before it opens the database, answering 503 until it is ready, and refuses to start while another server answers on it or binds it first, because a second lease engine on the same database would grant and expire leases behind the first one's back. Binding the socket is the claim on the data directory, so no separate lock file is needed. A socket file counts as stale only when connecting to it is refused, so another user's live socket (`EACCES`) is never deleted. Two servers starting within milliseconds over a stale socket file can still both run; M1 accepts that window.

**Rejected:** a lock file or SQLite's exclusive locking mode, because a lock file needs its own staleness rule (a container's process is always PID 1) and exclusive locking would also lock out the read-only inspection of the database. **Rejected:** a separate command protocol on the socket, because each owner operation would then exist twice, once as a route and once as a socket command. **Rejected:** giving the socket agent scope too, because `boardyard admin` would then lease boards as the owner without the owner's rules.

## WebSockets are served by ws through the Node adapter

Status: decided (#10)

`@hono/node-server` 2.x upgrades WebSockets itself (it replaces `@hono/node-ws`) once it is given a WebSocket server created with `noServer: true`, so `startServer` builds the HTTP server with `createAdaptorServer` and a `WebSocketServer` of the `ws` package. An upgrade then runs through the same app as any request: the principal seam, the scope check of `subscribeEvents` and the error handler apply, and the route calls `upgradeWebSocket`. `ws` has no install script and no required native code. Shutdown closes the subscribers first, because the HTTP server's `close` waits for upgraded sockets and `closeAllConnections` does not reach them.

**Rejected:** Node's own WebSocket, because Node has a client only. **Rejected:** a WebSocket server on a second port, because it would need its own authentication and scope checks outside the app.

## Serial ports use serialport's native bindings without its stream

Status: decided

`openSerialportTransport` opens ttys with `@serialport/bindings-cpp` 13, the native layer that the `serialport` package wraps in a Node stream. The logical port already does what the stream adds (ordering writes, delivering reads to listeners), and the bindings' promise API (`read`, `write`, `set`, `update`, `close`) maps one to one onto `SerialTransport`, with one copy per read and no stream buffering between the tty and the session log. The bindings ship prebuilt binaries for Linux on arm64 and x64 (glibc and musl) and for macOS, loaded by `node-gyp-build` at run time, so their install script, which only rebuilds when no binary fits, is denied in `allowBuilds` like esbuild's.

**Rejected:** the `serialport` package, because its stream, parsers and mock binding would be a second buffer and a second ordering layer on the path plan R32 measures, and it pulls in ten parser packages and a mock binding the server does not use.

## The session log clock continues across a restart from wall time

Status: decided

A session log's `us` counts microseconds since the start of the board's log in the lease, from the monotonic clock, which starts over with every server process. The first segment a restarted server writes starts at the later of the last recorded `us` and the previous segment's start plus the wall time since it started, so `us` never goes back and the gap in it is about as long as the server was down. Each process generates a run ID and stores it in `log_segment.boot_id`; a last segment with another run ID is what makes the writer start with a `restart` marker. The column keeps its name from plan U3, which meant a boot of the server.

**Rejected:** the kernel's boot ID (`/proc/sys/kernel/random/boot_id`), because a container restart keeps it while the process's monotonic clock starts over, so it cannot tell whether two segments' monotonic anchors are comparable. **Rejected:** starting `us` from 0 in every run, because readers order entries by it and a capture spanning a restart would go back in time.

## Session log lines are assembled per direction

Status: decided

Board output can span an agent write. The reader keeps one unfinished line per direction and encodes its starting position in the continuation cursor. A poll can return completed lines while the other direction waits for a newline. A 64 KiB line limit and a 1 MiB lookback bound the amount of earlier data the next poll must revisit.

## The disk floor is 256 MiB, checked every 10 s

Status: decided

The disk guard stops recording session logs below 256 MiB free on the data directory's file system and resumes at 320 MiB (the floor plus a 64 MiB margin), checking every 10 s. At the plan's peak rate, seven boards at 921600 baud, the logs grow by about 650 KiB/s, so 10 s between checks is under 7 MiB, far from the floor; 256 MiB keeps room for SQLite's WAL, the pre-migration backups and the container's own writes on a small SD card. The margin keeps recording from flapping on and off around the floor while retention (plan U30) frees space. Each stop and resume is a `gap` marker, so a reader sees the hole and how many bytes it lost.

**Rejected:** a floor in percent of the disk, because the space SQLite needs does not grow with the card's size. **Rejected:** checking on every write, because a `statfs` per chunk at the peak rate would cost more than the writes themselves.

## The serial throughput spike checks byte integrity and p99 event-loop delay

Status: decided (#47)

Both the short CI run and the five-minute U8 spike require byte-for-byte integrity on each port and p99 event-loop delay below 50 ms. They also report the longest interval and the count of samples above 50 ms out of all samples. A single stall on a shared host can affect even an idle process, so the short run sets no limit on a single pause. The writer's rate and the p99 delay depend on the host's load as well: the short run of `pnpm test` failed them now and then while other test files loaded the machine (#181), so it measures again, up to twice, when only they fail. A lost or changed byte is never retried. A regression that pushes the p99 over 50 ms only now and then can pass the short run this way; one that does so every time still fails all three tries, and the run with `BOARDYARD_SPIKE_SECONDS` set, on the Raspberry Pi, is the check of performance. A run with `BOARDYARD_SPIKE_SECONDS` set, which is how the Raspberry Pi checks of #47 ran the spike, also requires the longest interval to stay below 250 ms. On the Raspberry Pi 4 the five-minute spike peaked at 77.3 ms with the earlier in-process source, and at 96.7 ms and 81.0 ms in two runs on pseudo-terminals. Two physical ports at 921600 baud (a CH340 and an ESP32-C6's USB-Serial/JTAG) went at most 56.9 ms between reads, without losing a byte. Later, with the read wait of the next decision, seven physical ports at once for five minutes (three CH340s and a CH343 at 921600 baud, and three USB-Serial/JTAG ports of an ESP32-C3, -C6 and -S3 paced to 92160 B/s, about 670 KiB/s in all) went at most 26.9 ms between reads, with an event-loop delay of p99 11.0 ms and at most 28.6 ms, and lost or repeated no counter line ([#47, part 5](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7355350594)). 250 ms is about two and a half times the worst of these, and about 23 KB per port at 921600 baud with 8N1 framing, where 50 ms is 4608 bytes.

The ports are pseudo-terminals read through `openSerialportTransport`, which a writer process feeds in 32-byte writes paced at 921600 baud: one CH340 USB packet per write, so the reads are as small as on the hardware. One writer thread serves all seven ports with non-blocking writes, so the writer itself does not load the host with seven threads waking every 0.35 ms. When a reader falls behind, the writer keeps the bytes due instead of dropping them, so the spike cannot show how long a physical tty buffers input: 250 ms is a limit against regressions, not a measured guarantee that a physical port loses nothing. Physical ports were measured up to 56.9 ms with two of them and 26.9 ms with seven; how much a USB-UART bridge's driver holds while nobody reads was not measured.

**Rejected:** a synthetic transport inside the test process that delivers what is due every 5 ms, as the spike first did, because it bypasses the tty read loop and hands over about 460 bytes per call, which hid the cost of a CH340's 32-byte reads that the Raspberry Pi checks of #47 found. **Rejected:** the single-pause limit in the short run, because a stall of the shared CI host would fail it without a fault in the server. **Rejected:** leaving the short run out of `pnpm test`, as only the run with `BOARDYARD_SPIKE_SECONDS` set, because CI would then no longer check that no byte is lost. **Rejected:** retrying the whole test on any failure, because a retry could hide a byte lost now and then. **Rejected:** 100 ms, because the five-minute run on the Pi already reached 96.7 ms.

## The tty read loop waits 5 ms after each read that returned bytes

Status: decided (#47)

A USB-UART bridge hands the host one USB packet per read: 32 bytes on a CH340, about 2900 reads per second at 921600 baud, and about 100 bytes on an ESP32-C6's USB-Serial/JTAG. Each read is a poll, a read on the libuv thread pool and a callback on the main thread. On the Raspberry Pi 4 two physical ports at full rate (a CH340 and a USB-Serial/JTAG) took about 51% of a core on the main thread, so seven such ports would saturate it. After a read that returned bytes, `openSerialportTransport` waits `READ_COALESCE_MS` (5 ms), so the next read takes what arrived meanwhile, about 460 bytes at 921600 baud. The same two ports then took 11.5%, without a lost or repeated byte over 60 s; the seven-port spike on pseudo-terminals took 24% of a core instead of 132% (main thread and thread pool, 30 s runs). Seven physical ports with the wait (four UART bridges at 921600 baud, three USB-Serial/JTAG ports) ran for five minutes without a lost or repeated line; their CPU use was not measured. A byte from the board reaches the log and the subscribers about 5 ms later, more while the event loop is busy.

The session log stamps a chunk when it is read, so with the wait a chunk's timestamp is up to about 5 ms after its first byte arrived. A capture window (the flash and reset routes' `capture`) needs those timestamps for comparisons with a simulator, and its pattern switch of the baud rate reacts when the bytes are read, so a capture turns the wait off for its window (`LogicalPort.lowLatency`) and pays the full read cost only for its seconds. Outside a capture, timestamps are accurate to about `READ_COALESCE_MS`. Closing the port (lease end, or lending it to esptool) first reads what arrived during the wait, which would otherwise be dropped with the descriptor, such as a panic just before a flash. An RX purge through the tunnel still discards those bytes with the rest of the input: the client asked for them to go, and reading them first would deliver them to it just before the purge's answer.

**Rejected:** 10 ms, because it saved only a further 5% of a core (6.5%) for twice the added latency. **Rejected:** a shorter wait during captures (1 to 2 ms) instead of none, because it was not measured and a capture lasts seconds, so its read cost does not matter. **Rejected:** fewer, larger reads through termios `VMIN` and `VTIME`, because the bindings read a non-blocking descriptor they poll, where how those settings act differs between Linux and macOS, and it was not measured. **Rejected:** batching in the session log writer, because it saves record headers but not the reads, which are the cost.

## A baud change keeps the bindings' flush; the port skips a rate it already has and the transport reads first

Status: decided (#60)

`@serialport/bindings-cpp` changes a tty's rate with `tcflush(fd, TCIOFLUSH)` before `tcsetattr` (`setBaudRate` in `serialport_unix.cpp`), so every rate change discards what the kernel holds in both directions. pySerial's RFC2217 client sends SET-BAUDRATE again whenever its timeout changes, and esptool changes the timeout between the first answer of a SYNC and the next seven. With the 5 ms wait after each read ([the read loop decision](#the-tty-read-loop-waits-5-ms-after-each-read-that-returned-bytes)), those answers waited in the kernel and were flushed. On a Raspberry Pi 4, esptool through the tunnel got 3 or 4 of the 8 answers of every SYNC from an ESP32-C6 on USB-Serial/JTAG and never connected; the same tty opened directly got all 8.

`LogicalPort.setBaud` therefore accepts the rate the port already has without calling the transport or recording a marker, unless the transport refused that rate, which is then applied again. This replaces the assumption of #65 that the transport gets the rate on every call because an adapter may need it again after a reopen: a reopen opens the transport at the saved rate anyway. The marker rule of #65 (a `baud` marker only when the rate differs from the one the log last showed) stays. For a real change, `openSerialportTransport` reads what the kernel holds before it calls the bindings, with its read loop paused, so only bytes arriving between that read and the flush are lost. Unsent output is still discarded.

**Rejected:** setting the rate without the flush through a native helper, because it adds a native module to build and ship for every platform. **Rejected:** a `python3` process per rate change that calls `tcsetattr` on the inherited descriptor, as the directional purge does, because spawning `python3 -I -S` from Node takes about 40 ms on the Raspberry Pi 4, during which a board at 115200 baud sends some 460 bytes at the old rate, and a capture's pattern switch must change the rate when the pattern is read. **Rejected:** answering the repeated rate in the RFC2217 decoder only, because a capture or any other caller that sets the current rate would still flush the tty.

## A baud rate set while a driver holds the port is kept for the reopen, and a busy lease answers the rate as asked

Status: decided (#87)

pySerial opens an `rfc2217://` port at its default 9600 baud and only then takes the rate the tool asks for (esptool's 115200), and it raises `ValueError: remote rejected value for option 'baudrate'` when the answer to SET-BAUDRATE carries another rate than the one it asked for. On USB-Serial/JTAG the tunnel turns esptool's hard reset at the end of a run into an esptool run with the port lent (`yieldTo`), which holds the tty for a second or more after the client has gone. `LogicalPort.setBaud` dropped every rate while the port was lent, so the decoder answered the saved 115200 to the next client's 9600: from a Mac on another subnet than the Raspberry Pi 4, every second `esptool chip-id` on an ESP32-C3 failed within 0.6 s, the one that started before the previous run's reset had ended, and the failure skipped that run's own reset, so the next run found the port free again. esptool on the Pi itself did not show it, presumably because its next run took longer to start than the reset to end, nor did a UART bridge, where the tunnel resets on the open port.

`LogicalPort.setBaud` therefore saves a rate set while a driver operation holds the port, as it does while the device is gone: it records the `baud` marker at once and the reopen opens the transport at the rate. DTR, RTS, writes and purges keep their rules (plan KTD9). While the lease is `busy` or `power_cycling`, the RFC2217 decoder still drops the agent's rate, as it drops the agent's other control changes, and answers with the rate asked for, as SET-CONTROL already answers the value asked for. Before, a pySerial client that opened the tunnel during a flash through the API failed with the same `ValueError` ([the measurement](../features/tunnel-technical.md#tests)). The cost is that such a client believes in a rate the port does not have until it sets the rate again after the operation; esptool and pySerial do so with every timeout change, a serial monitor that set it once does not, and [the tunnel's user documentation](../features/tunnel-user.md) says to set it again.

**Rejected:** answering the rate asked for in the decoder whenever the port does not take it, while the port keeps its old rate, because a client that asked for 921600 during the reset would then talk to a port left at 115200 until it set the rate again. **Rejected:** refusing the next tunnel connection until the reset ends, because the next tool's open would then fail instead. **Rejected:** keeping the agent's rate while busy and applying it after the operation, because plan KTD9 drops the agent's control changes during an operation, and a capture's `bootBaud` and `appBaud` set the rate the board talks at after it. **Rejected:** answering with the port's rate while busy, because pySerial treats it as fatal, and the agent's tool would fail for asking while the server's own operation ran.

## A restart of systemd-timesyncd needs a restart of the container

Status: decided (#22)

Plan U21 expected the container to go on seeing the `synchronized` file after `systemctl restart systemd-timesyncd` on the host. It does not. systemd-timesyncd declares `/run/systemd/timesync` as its `RuntimeDirectory`, so systemd removes the directory when the service stops and creates a new one when it starts. The compose file bind-mounts the directory (plan KTD3), and a bind mount keeps the directory it was made on: in the M1 run of [the hardware checklist](../guides/hardware-checklist.md#11-restarting-systemd-timesyncd) the host's directory got a new inode while the container kept the old one, empty and with a link count of 0, until `docker compose restart`. The farm keeps the directory mount, the owner restarts the container after restarting systemd-timesyncd ([the install guide](../guides/install.md#the-compose-file)), and a server that waits for the file while the directory is gone says so (`timesyncRemovedMessage` in `leases/recovery.ts`). The check in the hardware checklist tests that behaviour instead of the plan's.

A restart of systemd-timesyncd is rare on a farm host (an upgrade of systemd, or the owner's own command), and it matters only to a server that has not seen the file since its start: one still waiting for the clock, or one that trusted the clock after the 15 minute wait and still looks for the file to arm restored deadlines again. A server that saw the file does not read it again.

**Rejected:** mounting all of `/run/systemd`, where the new directory would be visible, because it exposes systemd's sockets to a root container (plan KTD3). **Rejected:** mount propagation (`rslave`) on the directory mount, because propagation carries mounts, not a directory replaced by another. **Postponed:** a host drop-in with `RuntimeDirectoryPreserve=yes` for systemd-timesyncd, which would keep the directory across restarts, because it is a change to the host that the install does not otherwise need and has not been tried on the Pi.

## A backup import merges settings from the file and odometers by the higher count

Status: decided (#31)

Plan U31 says a later import "merges settings". An import into a running farm therefore writes the file's lease and log settings and each known board's settings over the farm's, because the owner chose the file to have those values, and leaves the account, the leases, the tickets and every existing token row alone. A board is matched by its fingerprint, not its ID, since the fingerprint is what identifies it (plan KTD4) and the ID only derives from it. Its odometer is merged counter by counter with the higher of the two counts: both farms count the same board's history from below (plan KTD24), so the higher count is the better lower bound, while overwriting would lose the wear one farm saw and adding would count twice the history both saw (an export taken earlier from the same farm). Test results keep the newest, and a slot's power result is taken only when it is newer than the farm's own. A board the farm has never seen is added `offline` with `needs_cleanup`, so it gets the cleanup of a new board before its first lease, and the board registry finds it by fingerprint when it is plugged in; the import emits `board.added` for it, as the registry does. A board known only by its slot is added only when the farm has that slot's hub, since elsewhere it would never be found. A known board's settings change through the same function as the owner's change on the board's page (plan U26), so the pool, the queue and `board.settings` follow, and two settings it would refuse wait instead of failing the whole import: the eFuse protection during an agent's lease or while the cleanup after one is due ([the decision](boards.md#efuse-protection-cannot-change-during-an-agents-lease)), and an LED pin the chip refuses. The preview says so in rows of their own, and a later import changes them.

The same rules serve a restore into an empty install, where the farm has nothing to merge with but may already have found the boards plugged in before the account was created. Simulated boards are left out of the file: their definition names an image in the server's `sim-images/` directory, which the backup does not carry, so the owner defines them again on the new farm.

**Rejected:** replacing the odometer with the file's, because an export older than the farm's own counts would lower them. **Rejected:** keeping the farm's board settings and importing only boards it lacks, because then an import could not restore settings changed by mistake. **Rejected:** keeping pending settings for boards the farm has not seen in a table of their own until they appear, because a board row with status `offline` is what the registry already reconciles, and the API and the UI (through `board.added`) then show the imported board at once. **Rejected:** writing a known board's `board_settings` row directly, because the import would then skip the pool, queue and event effects and the refusals that `PATCH /boards/:id/settings` has.

## Ttys are read in a thread of their own

Status: decided (#35)

The seven-board recording test of plan U35 (`test/perf/seven-boards.md`) ran on the farm's Raspberry Pi 4 with release 0.1.0: seven boards print a counter at 921600 baud and `test/perf/check-log-integrity.ts` checks their logs. With nobody reading logs, every log was whole. While a client read logs through the API (`GET /api/v1/leases/<id>/log`, 1 MiB per request, `format=lines` for 90 s of a 3.5-minute run), the ESP32-S3 on a CH343 (`cdc_acm`) lost 141,889 lines, 37 s of output, with blocks of a few hundred lines out of order, and the three ESP32 boards on a CH340 lost 20 to 24 lines each; the three boards on USB-Serial/JTAG lost none, because the chip waits while the host does not read. One such request held the main thread for about 270 ms (about 47 ms with `format=raw`), and `/healthz` answered in up to 108 ms meanwhile. The tty read loop ran on that thread: its reads finished on the thread pool, but the next one started only once the main thread ran the callback. The kernel holds about 4 KiB per tty before it throttles the device, 45 ms at 921600 baud, and a throttled USB-UART bridge drops what it cannot hold.

So the main thread no longer reads ttys. `openSerialportTransport` still opens, writes, purges and configures each port there, and one worker thread for every tty of the process (`src/serial/read-worker.ts`) reads them, with `readSync` on the descriptors the bindings opened with `O_NONBLOCK`: an empty tty answers `EAGAIN` at once, so the thread never waits on a tty. It keeps the wait of `READ_COALESCE_MS` after a read that returned bytes and reads an idle tty every 2 ms, every 10 ms once it has been quiet for 100 ms. The bytes reach the main thread as messages, which wait in memory while it is busy. With the same run and load, the CH343 board lost nothing, and the CH340 boards lost 11 to 15 lines each.

A chunk's timestamp is still taken when the main thread handles it, so while that thread is busy, timestamps lag by as much; the bytes are kept instead of lost. What the CH340 boards still lost is lost before the server: with the reader thread logging every tty, no tty went more than 31 ms unread, far from the kernel's 4 KiB. Those losses come with heavy traffic through Docker's bridge network, which the farm's reverse proxy sends every log read through: with the same reads straight to the server on the host network, as the reference compose file runs it, the CH340 boards lost 0 to 1 lines in 3.5 minutes ([the test's results](../../test/perf/seven-boards.md#results)). They are lost in the CH340 itself, while both of the two 32-byte reads its Linux driver (`ch341`) queues wait to be handed back; with the usb-serial drivers patched to queue 32 of them ([the decision](#ch340-boards-get-32-read-urbs-from-patched-usb-serial-drivers)), the CH340 boards lost nothing through the proxy either. Each read of an empty tty throws `EAGAIN` in Node, so the polling costs CPU while every board is quiet: in a test process on the Raspberry Pi 4 with seven quiet descriptors, reading each every 2 ms took 18% of one core; with no stack traces for those errors (`Error.stackTraceLimit = 0` while the thread reads; 14% with that alone) and a tty that has sent nothing for 100 ms read every 10 ms instead, 6.4%, against 2.3% for the same process with no descriptors. 10 ms of data at 921600 baud is about 920 bytes, far below the 4 KiB the kernel holds, and a tty whose coalescing is off (a capture, a tunnel client) is still read every 2 ms.

**Rejected:** cheaper log reads (streamed JSON, smaller pages) as the fix, because any stall of the main thread over about 45 ms (a SQLite query, a backup, a large JSON answer) would lose bytes again, and no such budget holds for everything the main thread does. **Rejected:** the bindings' own `read()` in the worker, because its poller registers on the main thread's event loop (`uv_default_loop()` in `poller.cpp` of `@serialport/bindings-cpp` 13). **Rejected:** a blocking read per tty on the thread pool, because each tty would hold one of the threads that session log writes and backups share, and a read blocked in the kernel cannot be ended at close. **Rejected:** a worker per tty, because the reads never wait, so one thread serves all of them.

## CH340 boards get 32 read urbs from patched usb-serial drivers

Status: decided (#35)

After the tty reader thread, the ESP32 boards on a CH340 still lost a few lines at 921600 baud while log reads passed through the farm's reverse proxy in a Docker bridge network: 11 to 15 lines each in 3.5 minutes of the seven-board test ([its results](../../test/perf/seven-boards.md#results)). Linux's `ch341` queues two reads of the endpoint's 32 bytes, about 0.7 ms at that rate, and on the Raspberry Pi 4 the softirq that hands finished USB transfers back waited up to 1.14 ms on CPU0 under that traffic. The bytes are lost in the chip, before any software of the farm sees them.

So the farm's host runs the usb-serial drivers with two patches (`docker/host/usbserial-read-urbs/read-urbs.patch`): the usb-serial core lets a driver ask for up to 32 read urbs per port (`num_read_urbs` of `struct usb_serial_driver`; 32 is the number of bits of the `unsigned long` that marks the free ones on a 32-bit system), and `ch341` asks for 32, 1 KiB queued, about 11 ms at 921600 baud, each read still the endpoint's size. That is the same 1 KiB that `cdc_acm` queues for the CH343, which lost nothing, in 16 reads of two packets. While Docker created and removed networks and containers in a loop, the Pi's two CH340 boards lost 398 and 392 lines in a run with the kernel's own drivers and none with the patches; on an x86 laptop, where the same load stalled the host's USB reads for up to about 7 ms, a CH340 lost 335 to 703 lines per three-minute run at 921600 and 1,500,000 baud with the kernel's own drivers and none in eight runs with the patches ([the results](../../test/perf/seven-boards.md#results)). The patches change `struct usb_serial_port`, so a DKMS package builds every usb-serial driver of the kernel's own version ([host setup](../guides/host-setup.md#ch340-boards-at-high-baud-rates)); the same patches went to the kernel's usb-serial maintainer on 2026-12-06, and a kernel that carries them will not need the package.

**Rejected:** 512-byte reads in `ch341` (`.bulk_in_size = 512`), although the CH340 boards lost nothing with them, because Linux reverted exactly that in 2021 ([commit df7b16d1c00e](https://github.com/torvalds/linux/commit/df7b16d1c00ecb3da3a30c999cdb39f273c99a2f)): the CH340 sends no zero-length packet after a transfer that is a multiple of 32 bytes, so a read longer than a packet can hold received bytes until more arrive. **Rejected:** hardware flow control (`crtscts`), which `ch341` supports since Linux commit 35478bc369a6, because on an ESP32 DevKit the CH340's RTS output, which would tell the board to pause, drives the chip's reset through the auto-reset circuit: on the LOLIN32 with CRTSCTS set the output stopped within a few bytes, and the board booted again only when the port was opened without it. **Rejected:** threaded interrupts (`threadirqs`), because they cut the losses to a third, not to zero, and need the kernel command line changed. **Rejected:** requiring the host network for every client of the server, because a reverse proxy in a bridge network is a common way to run a farm, and other heavy bridge traffic would lose bytes the same way. **Rejected:** 16 read urbs, the first version of the package, because on the x86 laptop they still lost 6 to 13 lines per run at 921600 baud and 237 to 279 at 1,500,000 while Docker created and removed networks. **Rejected:** a patched `ch341` alone, with its own read urbs, because it duplicates the core's read path, and the core's change is what the kernel would take.

## A tty that refuses the break ioctl gets its lines from a python3 helper

Status: decided (#171)

An ESP32 board with a CH9102 bridge (`1a86:55d4`, `cdc_acm`) was probed and flashed on the farm's Raspberry Pi 4, then went `error` / `no_heartbeat` after every idle flash, while its idle firmware sent a heartbeat every second to anyone who read the tty directly. The bindings' `set` (`SetBaton::Execute` in `serialport_unix.cpp` of `@serialport/bindings-cpp` 13.0.1) clears the break with `TIOCCBRK` before it calls `TIOCMSET`, and returns `Error: Operation not supported, cannot set` without setting the lines when the break fails. Linux 6.18's `cdc_acm` refuses a break with `EOPNOTSUPP` on a device whose descriptors do not offer one: the CH9102 reports `bmCapabilities` `2`, the CH343 `6`. So the idle console's `openLines` failed, every open of the console failed, and the healthcheck and cleanup never heard the board; a lease's port and the resets through the tunnel would have failed the same way.

Node has no `ioctl`, and the bindings offer no other way to `TIOCMSET`. So when `set` fails with `Operation not supported`, the transport starts one `python3 -I -S` process for that port, which shares the descriptor as fd 3 and sets the two lines with `TIOCMSET` alone for that change and every later one, until the port closes. This uses the same approach as the directional purge, a `python3` process on the inherited descriptor, which the image already has. The process stays up because a reset sequence needs its line changes milliseconds apart: through the tunnel, esptool's classic reset sets DTR and RTS in two separate changes, and with about 40 ms per change (spawning `python3` on the Pi, [the baud change decision](#a-baud-change-keeps-the-bindings-flush-the-port-skips-a-rate-it-already-has-and-the-transport-reads-first)) the moment when both lines are asserted, which releases EN with GPIO0 high on a DevKit's auto-reset circuit, would last long enough for the chip to boot its firmware instead of the ROM's download mode. On the Pi, the CH9102 board's first change took 283 ms and each later one 2 to 4 ms, and both of `resetLines`' sequences reset it as they should. Every other tty keeps the bindings' `set`, and no process.

**Rejected:** patching the bindings' C++ (with `pnpm patch`) so that `set` goes on after a failed break, because the patched addon would have to be built from source for every platform, while the image installs the bindings' prebuilt binaries for both architectures on the build machine without emulation ([the decision](tooling.md#the-arm64-image-is-built-on-the-x64-runner-under-qemu-with-node_modules-installed-natively)), and every development machine would need a C++ toolchain. **Rejected:** a native module or an FFI package of our own for `ioctl`, for the reason the baud change decision gives: a native module to build and ship for every platform. **Rejected:** a `python3` process per change, because of the 40 ms above. **Rejected:** ignoring the failure and leaving the lines as the open left them, because both asserted lets a DevKit run, but the resets through the tunnel and the API would never reach the board. **Rejected:** waiting for a fix in the bindings, which have had no release since December 2024. Two pull requests there make `set` go on after a refused break: [serialport/bindings-cpp#229](https://github.com/serialport/bindings-cpp/pull/229), which ignores `EOPNOTSUPP` from the break ioctl, and [#235](https://github.com/serialport/bindings-cpp/pull/235), which also falls back to `TIOCMBIS` and `TIOCMBIC`; neither had a review by 2026-12-20. Once a release with prebuilt binaries carries such a fix, raise the bindings to it and remove `src/serial/line-helper.ts` with its fallback in the transport.
