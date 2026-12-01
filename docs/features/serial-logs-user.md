# Serial session logs

Each board in a lease records from its serial interface at 115200 baud by default, even when no tunnel is connected. The server reads a busy serial port in batches about 5 ms apart, so bytes reach the log and the tunnel about 5 ms after the board sent them, and a timestamp in the log can be that much late; during the capture window of a flash or reset, bytes are read and timestamped as they arrive. The lease item’s `logCursor` identifies the current end of that board’s recording. A restart during the lease starts a new segment with a restart marker. Releasing the lease closes its recording. Read it while the lease lasts with `GET /api/v1/leases/<id>/log` ([the API](api-user.md#flash-reset-and-the-serial-log)), as lines with timestamps and markers or as raw bytes, from the start, after a cursor, or from a time.

The server stores segment files in `logs/<lease>/<board>/` under its data directory. It pauses recording below 256 MiB of free space and resumes at 320 MiB. Gap markers identify the interruption and the number of bytes dropped during the pause.

If the server cannot start the log when it grants or restores a lease, it retries after one second or when the interface appears. Recording starts on the same lease once the log and port are ready.

If the server cannot add the next log segment to the index, live subscribers still receive the board’s bytes. When the index becomes writable again, a gap marker reports the number of encoded bytes lost, including record headers. Recording continues on the same port.

When firmware replaces its native USB console with a CDC port in the same slot, recording resumes on the replacement identified by the board registry, even if its tty and USB interface number both change.

Session logs are kept for 30 days after the lease ends, up to 2 GB (2,000,000,000 bytes) across all sessions by default. When either limit is exceeded or free space falls below 320 MiB, the server removes whole ended sessions, oldest end time first. Active sessions count toward the size limit and keep their logs. If ended sessions cannot free enough space, recording pauses until space recovers. Owners can inspect usage and change limits at `/api/v1/settings/logs`.

A simulated UART records a `reset` marker with detail `run` or `bootloader` when the tunnel modem lines trigger a reset.

A flash or reset through the API records a `reset` marker with detail `run` or `bootloader` just before it resets the board, and keeps recording through the reset, so the log holds the ROM's first line. The `logCursor` it answers points just before that marker. A capture is a window of this same log, from that cursor for the requested seconds; a baud switch during it shows as a `baud` marker, and the port stays at the last rate. A `baud` marker is recorded only when the rate changes: a client that sets the rate the port already has, as esptool does on each connect attempt, records none.
