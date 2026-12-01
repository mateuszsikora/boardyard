# Serial session logs

Each board in a lease records from its serial interface at 115200 baud by default, even when no tunnel is connected. The lease item’s `logCursor` identifies the current end of that board’s recording. A restart during the lease starts a new segment with a restart marker. Releasing the lease closes its recording. The HTTP route for reading the log is scheduled for U13.

The server stores segment files in `logs/<lease>/<board>/` under its data directory. It pauses recording below 256 MiB of free space and resumes at 320 MiB. Gap markers identify the interruption and the number of bytes dropped during the pause.

If the server cannot start the log when it grants or restores a lease, it retries after one second or when the interface appears. Recording starts on the same lease once the log and port are ready.

If the server cannot add the next log segment to the index, live subscribers still receive the board’s bytes. When the index becomes writable again, a gap marker reports the number of encoded bytes lost, including record headers. Recording continues on the same port.

When firmware replaces its native USB console with a CDC port in the same slot, recording resumes on the replacement identified by the board registry, even if its tty and USB interface number both change.

Session logs are kept for 30 days after the lease ends, up to 2 GB (2,000,000,000 bytes) across all sessions by default. When either limit is exceeded or free space falls below 320 MiB, the server removes whole ended sessions, oldest end time first. Active sessions count toward the size limit and keep their logs. If ended sessions cannot free enough space, recording pauses until space recovers. Owners can inspect usage and change limits at `/api/v1/settings/logs`.

A simulated UART records a `reset` marker with detail `run` or `bootloader` when the tunnel modem lines trigger a reset.
