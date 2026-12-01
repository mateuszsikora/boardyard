# Serial ports and session logs: technical

How the server talks to a board's serial interface and records what crosses it (plan U8, plan R12, plan R14, plan R32, plan KTD7, plan KTD9, plan KTD16): the transport seam, the logical port that owns a board's transport, the session log writer and reader, and the disk guard. The file format and the cursor are specified in [the session log specification](../session-log-v1.md).

`LeaseRecordings` starts a guarded session log for each board at lease grant or restoration. It opens the preferred present interface as soon as the writer is ready. Board registry notifications attach returning interfaces. Lease end detaches recording and queues port close and log flush before the next lease opens the same board. The server waits for these operations on shutdown. Lease ports persist accepted baud and DTR/RTS changes in the matching lease item and restore the logical state on reopen. Only UART and USB CDC receive physical DTR/RTS updates. The HTTP log read route belongs to plan U13.

## Data flow

| Module | What it holds |
|---|---|
| `src/serial/lease-recordings.ts` | Lease and device listeners, guarded writers, persisted serial settings and per-board port ownership. |
| `src/serial/transport.ts` | The seam: `SerialTransport` (`path`, `write`, `setBaud`, `setLines`, `close`), `TransportOpener`, `TransportOpenOptions`, `TransportHandlers` and `LineState`. |
| `src/serial/serialport-transport.ts` | `openSerialportTransport`, the transport of real ttys, and `READ_BUFFER_BYTES`. |
| `src/serial/fake-transport.ts` | `FakeTransports`, the transports of tests, and `FakeTransportCall`. |
| `src/serial/logical-port.ts` | `LogicalPort`, `PortDevice`, `PortRecorder`, `PortState`, `LogicalPortOptions`, `Yielded` and `DEFAULT_BAUD`. |
| `src/serial/log-format.ts` | The encoding of [the specification](../session-log-v1.md): `encodeSegmentHeader`, `decodeSegmentHeader`, `encodeData`, `encodeMarker`, `decodeRecords`, `encodeCursor`, `decodeCursor`, `comparePositions`, `LOG_START`, `LogFormatError`, and the constants of the layout. |
| `src/serial/segment-index.ts` | `SegmentIndex` with `SqliteSegmentIndex` (the `log_segment` table) and `MemorySegmentIndex`, and the `Segment` type. |
| `src/serial/log-writer.ts` | `openSessionLog`, `SessionLogWriter`, `logDirectory`, `segmentFileName`, `SEGMENT_BYTES`, `FLUSH_INTERVAL_MS`, `FLUSH_BYTES`, `RESTART_DETAIL`. |
| `src/serial/log-reader.ts` | `readLog`, `logCursorExpired`, `DEFAULT_READ_LIMIT`, `MAX_LINE_BYTES`. |
| `src/serial/disk-guard.ts` | `DiskGuard`, `freeBytesOf`, `Guarded`, `DISK_FLOOR_BYTES`, `DISK_RESUME_MARGIN_BYTES`, `DISK_CHECK_INTERVAL_MS`. |

### Transports

A `TransportOpener` takes `{ path, baud }` and two handlers, `data(chunk)` for bytes from the board and `closed(error)`, called once when the transport ends: with `null` after `close()`, with an error when the device went away. The logical port never opens a tty itself; it is given an opener, so real ttys, the esp32sim transport of plan U36 and the fakes of tests are interchangeable (plan KTD16).

`openSerialportTransport` opens the tty with `@serialport/bindings-cpp` (`autoDetect().open`), the native layer of `serialport`, without its stream wrapper ([the decision](../decisions/server.md#serial-ports-use-serialports-native-bindings-without-its-stream)): `baudRate` from the options, 8N1, no flow control, the default exclusive lock, and `hupcl: false`, so closing the port leaves DTR and RTS as they are and never resets a board (plan KTD9). A read loop asks for up to `READ_BUFFER_BYTES` (64 KiB) at a time and hands a copy of each read to `data`. When `close()` was called, the read that fails is the end; any other read error closes the port and is reported to `closed` as a lost device. `setLines` passes both DTR and RTS on every call, because the bindings fill a missing one with a default. Nothing else changes the lines: opening does not set them.

### Logical port

`LogicalPort.open({ boardId, open, baud?, logger? }, device)` creates the port of one board interface and opens its transport at `baud` (`DEFAULT_BAUD`, 115200, by default). `device` is a `PortDevice` (`tty`, `usbPath`, `interfaceNumber`, `interfaceType`); a `SerialDevice` of the device source is one. The port follows the interface by USB path and interface number, not by tty, because a native-USB board re-enumerates under another `ttyACM` number after a reset.

`state` is one of:

| State | Meaning |
|---|---|
| `open` | The transport is open. |
| `gone` | The device went away or could not be opened; the port waits for `deviceAdded`. |
| `yielded` | A driver operation holds the port (`yieldTo`). |
| `closed` | `close()` ran. |

- **Fan-out and recording.** Each chunk from the board goes to the recorder (`record(recorder)`, a `SessionLogWriter`) as `rx`, then to every subscriber (`subscribe(listener)`, which returns the function that unsubscribes). A subscriber that throws is logged at `error` as `serial <board>: a subscriber failed:` and the others still get the chunk. Recording does not depend on subscribers, so a lease records with no tunnel attached.
- **Writes.** `write(data)` records the bytes as `tx` and queues them to the transport, in order with control changes. It returns false, and the bytes are dropped rather than buffered (plan Key Decision on dropping writes), while the port is not `open`. `settled()` resolves when everything queued so far was handed to the transport. A TX record timestamps bytes accepted into the write queue, before transport confirmation. A failed write or control change is logged at `warn` as `serial <board>: <what> failed: <message>`.
- **Baud and lines.** `setBaud(baud)` saves the requested rate. On an open port its marker follows the successful rate change in the TX queue. If the device disappears before that change, reopening at the saved rate records the marker; `setLines({ dtr, rts })` takes a snapshot of both logical lines. UART and USB CDC receive the pair. USB-Serial/JTAG receives no raw DTR/RTS updates, including after a restart or interface change. While the device is `gone` both are kept until it returns, when the current interface determines which physical settings to apply; while `yielded` or `closed` they are dropped and return false (plan KTD9). The lines are applied on a reopen only when something set them before, so opening and reopening a port changes neither line on its own.
- **Re-enumeration.** When the transport reports a lost device, or `deviceRemoved(device)` names this port's interface, the port records `interface_changed` with `<tty> disconnected`, closes the transport if it is still open, and becomes `gone`; a removal it already noticed records nothing more. `deviceAdded(device)` with the same USB path and interface number, while the port is `gone`, takes the device under its tty, records `interface_changed` with `<tty> (<interface type>)`, and reopens at the kept baud with the kept lines; the registry can also pass `deviceAdded(device, previous)` when it identifies a replacement during re-enumeration. The replacement may use a different interface number on the same USB path if `previous` matches the interface the port was recording. A device that cannot be opened is logged at `warn` as `serial <board>: cannot open <tty>: <message>`, with an `interface_changed` marker describing the failure, and the port stays `gone` until the device is added again; nothing retries on a timer. TODO(plan U13): exercise transient busy errors after flash/reset and set a bounded reopen retry policy for those operations.
- **Driver operations.** `yieldTo(run, marker?)` lends the port to a driver operation, which opens the tty itself (esptool): it waits for queued writes, closes the transport, calls `run(tty)`, and reopens unless the device left during the operation and has not returned. A device that re-enumerated during the operation is reopened under its new tty. While it runs, writes and control changes are dropped. When `run` succeeds, the port takes the log cursor and then records `marker` (for example `{ kind: "reset", detail: "normal" }`); `yieldTo` resolves to `{ value, cursor }`, so a read from `cursor` starts with the marker and then exactly what the board sent after the operation. A second `yieldTo` while one runs throws `the port of <board> is held by another operation`; one after `close` throws `the port of <board> is closed`.
  A failed operation appends `failed: <error>` to its marker detail before rethrowing.
- **Close.** `close()` waits for queued writes, closes the transport, drops subscribers and the recorder. It does not close the session log, which belongs to the caller.

### Writing a session log

`openSessionLog({ dataDir, index, leaseId, boardId, clock, runId, segmentBytes?, flushIntervalMs?, onError? })` creates `<dataDir>/logs/<lease>/<board>/` and returns a `SessionLogWriter` that writes the next segment after those already in `index`. `runId` identifies the server run; the server generates one UUID at startup. When a previous segment exists:

1. Its last record's timestamp is read from its file (records after a damaged one do not count).
2. Every segment with a null `ended_at` is recovered from its own file, including earlier segments still awaiting finalization during rotation. Its index row records the end time and the byte offset after the last complete record.
3. The new segment's start µs is the later of that timestamp and the previous segment's start µs plus the wall time elapsed since it started, so the log's clock keeps going across a restart ([the decision](../decisions/server.md#the-session-log-clock-continues-across-a-restart-from-wall-time)).
4. When that segment was written by another `runId`, the first record of the new segment is a `restart` marker with `RESTART_DETAIL` (plan R7).

The writer's clock is `now()`: the segment's start µs plus the monotonic time since the writer was created, in whole microseconds, never below the last value it gave. `write(dir, data)` encodes a record with `now()`, `mark(kind, detail?)` a marker. Records wait in memory and are written by one chain of `FileHandle.write` calls on the libuv thread pool, never synchronously on the event loop: after `flushIntervalMs` (`FLUSH_INTERVAL_MS`, 100 ms) on `clock`, at once when more than `FLUSH_BYTES` (256 KiB) wait, and by `flush()`, which resolves when everything recorded before it is in the files. A failed write is reported to `onError`, and the records it carried are lost.

A segment is started with its index row (`SegmentIndex.add`, synchronous, so a reader finds it at once), its header as its first bytes, and its file opened for appending. When a record would take the current segment past `segmentBytes` (`SEGMENT_BYTES`, 16 MiB) and the segment holds at least one record, the writer starts the next segment at the current µs and wall time; the previous one is closed after its last write and finished in the index (`ended_at`, and `size_bytes` from the last confirmed batch boundary). `cursor()` is the end of the log, counting records that still wait in memory: `c_<seq>_<size>` of the current segment. `close()` writes what is left, closes the file and finishes the last segment; after it, `write` and `mark` do nothing.

`pause(detail)` records a `gap` marker with `detail` and then drops data, counting it in `droppedBytes`; markers are still written, since they explain the gap. `resume(detail)` records a second `gap` marker, `<detail>; <n> bytes were not recorded`, and records data again. `paused` tells whether data is dropped. The disk guard is what calls both.

### Reading a session log

`readLog({ dataDir, index, leaseId, boardId, format, since?, limit?, ended? })` answers a `LogRead` of `@boardyard/shared` ([the API technical document](api-technical.md#log-reads-and-cursors)). It reads the files directly, so `LeaseRecordings.read` flushes the active writer first. This also makes an immediately preceding writer cursor readable when it points past the last batch on disk.

- **Where it starts.** Without `since`, at the start of the log. A cursor (it starts with `c_`, `parseSince`) is decoded with `decodeCursor`; `c_0` is the start. A cursor that does not decode, names a segment not in the index, has an offset below the header or past its segment's end, points past the header of a segment whose file is gone, or whose offset does not start a record (a header with a zero type or non-zero reserved bytes) is `cursor_expired` with the message `Log cursor <since> is not in this board's log: its segment was deleted, or it is not from this server.` and `details.since` (`logCursorExpired`). An offset inside a record that happens to look like a valid header is not detected. A time starts at the first record whose wall time is at or after it, skipping earlier segments only when the next monotonic anchor in the same run proves they end before the requested time; a time before the log reads from its start, one after it reads nothing and answers the log's end as the cursor.
- **Reading files.** Each segment file is read from the start position in chunks of 1 MiB (a larger record is read whole), records decoded with `decodeRecords`, and the next segment follows. A segment whose file does not exist yet reads as empty; a record not yet all written ends the read.
- **`raw`.** The payloads of `rx` records only, concatenated and base64-encoded, at most `limit` bytes (`DEFAULT_READ_LIMIT`, 1048576, without one). When the limit falls inside a record, the cursor carries the bytes already returned (`c_<seq>_<offset>_<skip>`). `truncated` is true when `rx` bytes were left unread.
- **`lines`.** Each direction assembles its own UTF-8 lines across records and segment boundaries. A newline completes that direction. A marker or the end of a finished log completes both. Each entry uses the timestamp of its first byte. Within a page, entries appear in first-byte order. A line completed on a later page can have an earlier timestamp. The reader cuts long lines at 64 KiB and releases a pending fragment if its start is more than 1 MiB of log behind the page boundary. The byte limit includes line endings. Reads can stop inside a record. A line longer than the page budget is returned in fragments that each fit one page. Each fragment is decoded separately, so a byte limit inside a multibyte UTF-8 character can produce replacement characters.
- **The cursor.** The scan position includes the start of each pending line, so polling can deliver complete lines in either direction without repeating earlier entries. A raw read resumes at the pending RX fragment, if present.

### Disk guard

`new DiskGuard({ path, clock, floorBytes?, resumeMarginBytes?, intervalMs?, freeBytes?, onChecked?, logger? })` watches the file system of `path` (the data directory). `start()` checks at once and then every `intervalMs` (`DISK_CHECK_INTERVAL_MS`, 10 s) on `clock` until `stop()`; `check()` measures once. Free space is `bavail × bsize` of `statfs` (`freeBytesOf`), the space an unprivileged process may use. After each successful measurement and any pause or resume, the guard calls `onChecked(underPressure)`. The argument is true when free space is below `floorBytes + resumeMarginBytes` and false at or above that threshold.

Below `floorBytes` (`DISK_FLOOR_BYTES`, 256 MiB) the guard becomes `low`, logs `disk guard: <n> MiB free on <path>; session logs stop recording` at `warn`, and calls `pause` on every guarded log with `free disk space below the floor: <n> MiB free, floor <n> MiB; recording stopped`. It resumes them once free space is at least the floor plus `resumeMarginBytes` (`DISK_RESUME_MARGIN_BYTES`, 64 MiB), so recording does not flap around the floor, logging `disk guard: <n> MiB free on <path>; session logs record again` at `info` and calling `resume` with `free disk space is back: <n> MiB free; recording resumed`. `add(log)` guards a log until the function it returns is called, and pauses it at once while the guard is `low`. Stopping and restarting the guard discards any measurement from its previous polling loop. A measurement that fails is logged at `error` as `disk guard: cannot read free space of <path>:` and changes nothing. `freeBytes` is the last measurement, or null before the first. The floors and the interval are reasoned in [the decision](../decisions/server.md#the-disk-floor-is-256-mib-checked-every-10-s).

### Retention

The first successful disk check starts a sweep, followed by a sweep once a minute. If the index contains only active sessions, the sweep skips filesystem measurements. Otherwise it totals indexed segment sizes, including open segments. Below 320 MiB of free space each 10-second disk check can trigger a sweep. Only one sweep runs at a time. Ended leases are visited in end-time order. Each removal deletes the lease log directory followed by its segment rows. If a sweep is interrupted after deleting files, the next sweep clears the missing files’ index rows for ended sessions. Lease history stays in SQLite. Boards with pending recording work are skipped until a later sweep. During disk pressure the sweep measures available space before each removal and stops reclaiming for pressure once the 320 MiB resume threshold is reached.

## Schema

The segment files and the cursor are specified in [the session log specification](../session-log-v1.md). The index is the `log_segment` table ([the server technical document](server-technical.md#operations-and-logs)), written through `SqliteSegmentIndex`:

| `Segment` field | Column |
|---|---|
| `seq` | `seq` |
| `path` | `path`, relative to the data directory: `logs/<lease>/<board>/<seq, six digits>.log` |
| `runId` | `boot_id` |
| `startedAt` | `started_at` |
| `startUs` | `started_mono_us` |
| `endedAt` | `ended_at` |
| `sizeBytes` | `size_bytes` |
| `loss` | `lost_bytes` and `gap_us` for a failed batch |

`log_segment.lease_id` refers to `lease`, so the lease row must exist before its log is opened, and its segments' rows go with it.

## Configuration

Nothing is configured from the environment. The constants above are the defaults of the options; tests pass smaller segments and their own clock and free-space function.

The SQLite `setting` keys `logs.maxAgeDays` and `logs.maxBytes` default to 30 days and 2,000,000,000 bytes. A missing value or a value other than a positive safe integer falls back to its default. The regular sweep interval is 60 seconds.

## Failure modes

| Condition | What happens |
|---|---|
| The tty cannot be opened | `serial <board>: cannot open <tty>: <message>` at `warn`; the port is `gone` until the device is added again. |
| The device goes away | The transport ends; `serial <board>: <tty> lost: <message>` at `warn`, an `interface_changed` marker, the port is `gone`. |
| A write or control change fails | `serial <board>: <what> failed: <message>` at `warn`; the port's state does not change. |
| A subscriber throws | `serial <board>: a subscriber failed:` at `error`; the other subscribers and the log still get the bytes. |
| `yieldTo` while another runs, or after `close` | Throws `the port of <board> is held by another operation`, or `the port of <board> is closed`. |
| Recording initialization fails, e.g. the first segment insert raises `SQLITE_BUSY` | The per-board queue logs `serial recording for <board>:`. While the lease is active, the server retries after 1 second on the monotonic clock. An interface arrival can trigger an earlier attempt. Lease end and server shutdown cancel the pending retry. |
| Adding the next segment to the index fails | The writer reports the error through `onError` and counts the discarded record, including its header. The next append or flush retries the insert. Once it succeeds, a `gap` marker reports the accumulated encoded byte count before later data. A final flush can record this marker even when no more bytes arrive. |
| The recorder throws while handling RX | The port logs `serial <board>: recording received bytes failed:` and delivers the chunk to its subscribers. |
| Finalizing a closed segment in SQLite fails | The writer reports the error through `onError` and the failed `flush()`. The next flush retries the index update before draining queued segments. The closed file is never rewritten. Lease end retries a failed final flush once. |
| A segment write fails (disk full, I/O error) | `onError` gets the error; the failed segment is closed and the writer attempts to truncate any incomplete batch. The index records the confirmed boundary even if truncation fails. Readers stop there. The failed segment carries an indexed gap with the timestamp and lost encoded byte count, including record headers. The reader emits it before any later segment, including one already queued for writing. |
| Invalid lease directory selected for removal | Logs `log retention: invalid lease directory "<id>" in segment index` once per invalid lease ID per server run, skips the directory and continues with later sessions. |
| A sweep fails on a filesystem or database operation | Logs `log retention:` with the error. The next scheduled sweep retries. |
| Free space below the floor | Recording stops with a `gap` marker; see [Disk guard](#disk-guard). |
| A cursor this log does not have | `cursor_expired` (`410`): `Log cursor <since> is not in this board's log: its segment was deleted, or it is not from this server.` |
| A segment file that is not version 1 | `decodeSegmentHeader` throws `not a session log segment` or `unsupported session log version <n>`; the reader also checks the segment sequence against the index. |

## Tests

| Test file | What it covers |
|---|---|
| `packages/server/test/serial/log-format.test.ts` | Segment header and records byte for byte against fixed hex; the five marker codes; decoding with offsets; a record not all written; unknown types and marker kinds skipped; a position that is not a record boundary; the three cursor forms, their decoding, malformed cursors, and their order. |
| `packages/server/test/serial/lease-recordings.test.ts` | An HTTP lease records across restart and USB re-enumeration. A failed first index insert recovers on the timer or on interface arrival, and release cancels a pending retry. |
| `packages/server/test/serial/log-reader.test.ts` | Through `openSessionLog` and `readLog` on a `FakeClock`: µs timestamps and wall times in order, a line timed by its first byte; timestamps that never go back; reads after a cursor; continuing from a read's cursor without losing or repeating; a line without its ending held back while live and returned once ended; interleaved lines across reads and lines ended by markers; lines cut at `MAX_LINE_BYTES`; invalid UTF-8 and a character split across writes; segment rotation by size with a line split across two segments read as one, files matching the index; `limit` in `raw` (inside a record) and `lines`, paging to the end; reads from a time; the empty log; `cursor_expired` for a deleted segment, a position that is not a record, a cursor past the end, a malformed one, and a deleted file; a restart marker at the start of the new run's segment with the clock continued and the unclosed segment finished; the segment header against the index; the flush interval. `DiskGuard`: a gap marker below the floor, data dropped, no resume inside the margin, a second marker with the dropped byte count; a log added while low paused at once; a failed measurement changing nothing; `statfs` of a real directory. `SqliteSegmentIndex` against a migrated database. |
| `packages/server/test/serial/logical-port.test.ts` | With the production transport and a stub native binding, an index insert failure during rotation leaves RX delivery running and the recovered recording shows the gap. Against `FakeTransports`: opening at 115200; fan-out to subscribers and the log; recording with a throwing subscriber; ordered writes recorded as `tx`; baud and lines applied, with the marker; re-enumeration under a new tty with interface markers, the kept baud and lines re-applied, a device on another USB path ignored, no byte duplicated; a removal before the transport noticed; no DTR or RTS change on open and reopen when nothing set them; a device that cannot be opened; `yieldTo` with writes and control changes dropped, the marker, and a cursor from which `raw` returns exactly the bytes after the operation; queued writes before the handover; re-enumeration during an operation; a device that left during one; a failed operation; a second operation refused; everything after `close`. |
| `packages/server/test/serial/retention.test.ts` | Age and size limits, active and closing sessions, invalid directories, early disk pressure, interrupted deletion, periodic sweeps, and the owner API at `/api/v1/settings/logs`. GET includes open segments and returns 403 to an agent. PATCH preserves omitted limits, accepts an empty update and returns 400 for `maxBytes: 0`. |
| `packages/server/test/serial/throughput.test.ts` | The performance spike of plan U8: seven synthetic transports, each delivering 92160 bytes/s (921600 baud, 8N1) every 5 ms, through `LogicalPort` with a subscriber and `SessionLogWriter` on the real clock and a temporary directory, must record every byte in order (checked against the files) and keep the 99th percentile of the event-loop delay (elapsed time between 10 ms timer callbacks) under 50 ms. Both runs report maximum delay and the count of intervals above 50 ms out of all samples ([the decision](../decisions/server.md#the-serial-throughput-spike-checks-byte-integrity-and-p99-event-loop-delay)). It runs 3 s in `pnpm test`; `BOARDYARD_SPIKE_SECONDS=300` runs the plan's 5 minutes. On 2026-11-30 on an Apple Silicon Mac the 5-minute run recorded all 630 KiB/s without a lost or changed byte, with a p99 of 15.9 ms and a maximum of 145.0 ms; an idle Node process measured beside it reached 79 ms at the same moments. A second five-minute run also preserved every byte, with p99 11.6 ms and maximum 87.4 ms. Both runs exceeded the original single-sample threshold. The target Pi measurement is tracked in [the hardware checklist](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7281771462). |

Not covered: `openSerialportTransport` with a physical tty (the plan's hardware checklist covers a board printing for 10 minutes); the esp32sim transport, which does not exist yet; a physical disk filling during a write (tests inject short writes and a failed write after partial progress); and the spike on a Raspberry Pi 4, which the hardware checklist of plan U21 runs.

## See also

- [The session log specification](../session-log-v1.md)
- [The API technical document](api-technical.md#log-reads-and-cursors): `LogRead`, `LogQuerySchema` and the cursor schema.
- [The boards technical document](boards-technical.md): the device events a logical port follows.
- [The server technical document](server-technical.md#operations-and-logs): the `log_segment` table.

`LeaseRecordings.readyPort(leaseId, boardId)` waits for queued attachment work before resolving the port used by the tunnel. `LogicalPort.setLines(lines, false)` remembers the requested lines without sending that edge to the transport, so the ESP reset detector can hand a recognized pulse to the driver.

Each logical port limits outstanding writes to 1 MiB and its serial operation queue to 4096 entries, including the operation in progress. Writes reach the transport in chunks of at most 4096 bytes. Transmit purge cancels pending chunks and the unsent remainder of the current write before flushing the tty. The POSIX transport submits nonblocking writes and checks for cancellation between attempts. Later writes run after the flush. The TX log and the tunnel flash observer see chunks as they are dispatched. Receive purges run in a separate queue so they can complete while the tty is backpressured. The port waits for both queues before handing over the tty. For a directional purge on a real tty, the server runs `python3 -I -S` with the open descriptor inherited as fd 3 and calls `termios.tcflush` with `TCIFLUSH` or `TCOFLUSH`. The both-directions purge uses the serialport binding's `flush()`.

The blocked-write regression in `packages/server/test/serial/pty-purge.test.ts` holds a POSIX pseudoterminal master open without reading and checks both RFC2217 purge replies while the master remains stalled.

A simulated UART records a `reset` marker with detail `run` or `bootloader` when the tunnel modem lines trigger a reset.
