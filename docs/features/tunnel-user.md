# Serial tunnel

Connect a WebSocket client to the serial port of a board you lease. Boardyard records serial traffic throughout the lease, including while you disconnect.

## Open a tunnel

Upgrade `GET /api/v1/leases/:id/tunnel` as the principal that obtained the lease. In M1 open mode this is the development principal. For a lease with multiple boards, append `?board=<board-id>`. Each board accepts one connected client. Send the RFC2217 byte stream in binary WebSocket messages. Use 8N1 with flow control disabled. A successful purge reply means the requested buffers have been cleared. While the board is being reset, flashed or power cycled, a purge is acknowledged without flushing the board's serial port: a transmit purge still discards data you queued earlier, and the board's output keeps reaching you. Right after a reset starts, a few bytes the board sent before your receive purge can still arrive after its reply. esptool's default reset (`--before default-reset`) gets the purges it sends after the reset sequence acknowledged, so esptool can connect without `--before no-reset`. On an ESP32 DevKit with a CH340 on a Raspberry Pi 4, esptool with its default reset connected in about 8 s, and with `POST /api/v1/leases/:id/reset` `{"mode":"bootloader"}` and `--before no-reset` in about 7 s. Closing the connection after an acknowledged reset lets the board finish resetting under its lease. USB CDC firmware receives baud and line changes directly.

Reconnect to the same URL after a network interruption. The board retains its last baud rate and line settings. A resumed stream can continue sending data immediately and complete a reset pulse started before the connection dropped.

## When the tunnel closes

If the client sends data faster than the serial port can write it and fills the 1 MiB write queue, the socket closes with code 1013.

When the lease ends, a JSON text message of type `lease.ended` carries the lease ID and `end.reason`, then the socket closes. On a refused upgrade, inspect `X-Boardyard-Error`. For example, `tunnel_in_use` means the board already has a connected client. An ended lease returns `lease_ended` and the `X-Boardyard-Reason` header.

## See also

[Leases, tickets and the queue](leases-user.md) · [Session logs](serial-logs-user.md)

## Simulated boards

The lease tunnel also serves the virtual UART of a simulated board. See [simulated boards](sim-boards-user.md).
