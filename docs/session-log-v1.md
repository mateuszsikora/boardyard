# Session log segments and cursors, v1

The file format of a board's serial session log (plan KTD7, plan R14), and the log cursor that points into it. The server writes it with `SessionLogWriter` in `packages/server/src/serial/log-writer.ts` and reads it with `readLog` in `packages/server/src/serial/log-reader.ts`; the encoding is `packages/server/src/serial/log-format.ts`. How the writer and the reader use it is in [the serial logs technical document](features/serial-logs-technical.md).

## Files

A board's log in a lease is a sequence of segment files in `<data directory>/logs/<lease ID>/<board ID>/`, named by their number with six digits: `000001.log`, `000002.log`, and so on. Numbers start at 1 and have no gaps. Every file is listed in the `log_segment` table ([the server technical document](features/server-technical.md#operations-and-logs)), which is how a reader finds them; a file that is not listed is not part of the log.

A segment is a 32-byte header followed by records, back to back, with no padding and no trailer. New records are assigned to the last segment. Earlier segments may still be flushing to disk during rotation; the writer starts the next one when a record would take the current one past 16 MiB (`SEGMENT_BYTES`), so a record is never split across segments. A record larger than that fills a segment of its own. The last record of the last segment can be cut short when the server stopped while writing it; a reader ignores a record whose payload is not all there.

All integers are unsigned and little-endian. 64-bit fields hold values up to 2^53 - 1.

## Segment header

| Offset | Size | Field | Value |
|---|---|---|---|
| 0 | 4 | magic | `BYLG` (`42 59 4c 47`) |
| 4 | 1 | version | `1` |
| 5 | 3 | reserved | `0` |
| 8 | 4 | seq | The segment's number, as in its file name. |
| 12 | 4 | reserved | `0` |
| 16 | 8 | started at | Wall time of the segment's start, UTC milliseconds since the Unix epoch. |
| 24 | 8 | start µs | The log's timestamp at the segment's start (below). |

A reader refuses a file whose magic or version differs. For a finished segment, the index records the confirmed byte count. Readers stop at that boundary even if an I/O error left a partial batch on disk.

## Timestamps

Every record carries `us`: microseconds since the start of this board's session log in the lease, from the server's monotonic clock, so it never goes back and does not jump when NTP sets the clock. Records in a log are in order of `us`; several records can share one value. When the server restarts during a lease, the first segment it writes starts at the later of the last record's `us` and the previous segment's `start µs` plus the wall time elapsed since that segment started, so `us` keeps growing across the restart.

The wall time of a record is `started at + (us - start µs) / 1000` of its segment.

## Record

| Offset | Size | Field | Value |
|---|---|---|---|
| 0 | 1 | type | `1` rx: bytes from the board. `2` tx: bytes toward the board. `3` marker. |
| 1 | 1 | kind | `0` for `rx` and `tx`; the marker kind for a marker. |
| 2 | 2 | reserved | `0` |
| 4 | 4 | length | Bytes of payload. |
| 8 | 8 | us | The timestamp. |
| 16 | length | payload | The bytes, for `rx` and `tx`; the marker's detail as UTF-8 for a marker, empty when it has none. |

Data records hold the bytes exactly as they crossed the port, without interpretation; how they were split into records carries no meaning.

Marker kinds, with what the server writes as their detail:

| Kind | Name | Written when | Detail |
|---|---|---|---|
| `1` | `gap` | Recording stops because free disk space is below the floor, and when it resumes. A failed index insert during rotation also creates a gap when recording resumes. | `free disk space below the floor: <n> MiB free, floor <n> MiB; recording stopped`; `free disk space is back: <n> MiB free; recording resumed; <n> bytes were not recorded`; `segment index unavailable; <n> encoded bytes were lost` |
| `2` | `reset` | A driver operation that resets the board ends. | Given by the operation, e.g. `normal`. |
| `3` | `baud` | The port's baud rate changes. | The new rate in decimal, e.g. `921600`. |
| `4` | `interface_changed` | The board's serial interface goes away, and when it comes back. | `<tty> disconnected`; `<tty> (<interface type>)`, e.g. `/dev/ttyACM1 (usb-serial-jtag)` |
| `5` | `restart` | First record of the first segment a restarted server writes. | `server restarted; what the board sent while it was down was not recorded` |

A reader skips a record whose type, or whose marker kind, it does not know, using `length`. A record with type `0`, non-zero reserved bytes, or a data record with a non-zero kind is not a record: a reader that meets one stops, because it is not at a record boundary.

## Cursors

A cursor is an opaque string for clients (`LogCursorSchema`: `c_` followed by up to 126 characters from `A-Za-z0-9_-`). The base position takes three forms:

| Cursor | Position |
|---|---|
| `c_0` | The start of the log, whatever segments exist. |
| `c_<seq>_<offset>` | The record at byte `offset` of segment `seq`, or the segment's end when `offset` is its size. |
| `c_<seq>_<offset>_<skip>` | Byte `skip` of the payload of that record: a read stopped inside it. |

For a live or paged `lines` read, a base position may carry `-r<seq>_<offset>[_<skip>]` and `-t<seq>_<offset>[_<skip>]`, in that order. Each suffix points back to the first byte of an unfinished RX or TX line. The next lines read reconstructs only that direction before the base position.

Numbers are decimal without leading zeros; `skip` is never `0`. A read from a cursor returns what comes at and after its position; the cursor of a segment's end continues in the next segment. A cursor whose segment is not in the index, whose offset is past the end of its segment, or whose offset is detected inside a record has expired (`cursor_expired`).

The reader checks the record header at the supplied offset. Bytes inside a payload can resemble a valid or incomplete record header, so this check cannot detect every fabricated offset.

If a segment write fails, its index row stores the confirmed size, the number of encoded bytes lost and the timestamp of the gap. The reader presents the gap at offset `max(32, size_bytes + lost_bytes)`. A previously issued cursor in the lost tail resumes at the gap. The following logical offset continues after the marker, including when rotation already queued the next segment.
