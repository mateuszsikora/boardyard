# Serial tunnel

Connect a WebSocket client to the serial port of a board you lease. Boardyard records serial traffic throughout the lease, including while you disconnect.

## Open a tunnel

On your own machine, `by attach` or `by exec` opens the tunnel for you and gives your tools a local `rfc2217://localhost:<port>` ([the CLI](cli-user.md#the-boards-serial-port-on-your-machine)). To open it yourself, upgrade `GET /api/v1/leases/:id/tunnel` with the token that obtained the lease (`Authorization: Bearer <token>`). The tunnel closes with code `4401` when that token expires (or, from plan U23, is revoked) ([authentication](auth-user.md#agent-tokens)). For a lease with multiple boards, append `?board=<board-id>`. Each board accepts one connected client. Send the RFC2217 byte stream in binary WebSocket messages. Use 8N1 with flow control disabled. A successful purge reply means the requested buffers have been cleared. While the board is being reset, flashed or power cycled, a purge is acknowledged without flushing the board's serial port: a transmit purge still discards data you queued earlier, and the board's output keeps reaching you. While a flash, a reset or a power cycle that you started through the API or `by` runs, a baud rate you set is acknowledged as you asked but not applied, so that your tool does not fail: set it again afterwards. esptool and pySerial send it again with every timeout change, but a serial monitor that set it once keeps reading at the old rate. Right after a reset starts, a few bytes the board sent before your receive purge can still arrive after its reply. esptool's default reset (`--before default-reset`) gets the purges it sends after the reset sequence acknowledged, so esptool can connect without `--before no-reset`. On a USB-UART bridge the server resets the board with the reset and boot lines while the port stays open, so the ROM's banner (`rst:… boot:… waiting for download`) reaches you and data you send during the reset waits until it ends; on USB-Serial/JTAG the server resets the board with esptool, which takes a second or more, and data you send meanwhile is dropped, while a baud rate you set meanwhile is kept. That reset goes on after esptool has disconnected, so the next esptool run may connect while it lasts; it gets the rate it asks for and connects once the reset has ended.

Open the port without `?ign_set_control` (`esptool --port rfc2217://127.0.0.1:<port>`): the server answers every control request, and with that option pySerial waits a fixed 100 ms after each one, which esptool's commands pay twice. On an ESP32 DevKit with a CH340 on a Raspberry Pi 4, esptool with its default reset connected in about 5.5 s (`chip-id` finished in about 11 s), and with `POST /api/v1/leases/:id/reset` `{"mode":"bootloader"}` and `--before no-reset` in about 5.5 s; with `?ign_set_control` it connected in about 8 s (`chip-id` in about 16 s). Nearly all of that time is pySerial's waits around each command, about 0.2 s per command without the option; a freshly reset ESP32 also ignores its first SYNC or two, each of which costs esptool about half a second over the tunnel. Closing the connection after an acknowledged reset lets the board finish resetting under its lease. USB CDC firmware receives baud and line changes directly.

pySerial asserts DTR and RTS when it opens a port, and the server applies them to a UART bridge as a local port would. Most ESP DevKits ignore both lines asserted, but a board whose bridge holds the chip in reset while RTS is asserted (an ESP32-S3 clone sold as "ESP32-S3 N16R8 rev 1.1", with a CH340) stays in reset until you release them: open it with both released, `pyserial-miniterm --dtr 0 --rts 0 rfc2217://localhost:<port> 115200`, or in Python set `dtr` and `rts` to `False` on `serial.serial_for_url(url, do_not_open=True)` before `open()`. esptool drives the lines itself and needs nothing.

Reconnect to the same URL after a network interruption. The board retains its last baud rate and line settings. A resumed stream can continue sending data immediately and complete a reset pulse started before the connection dropped.

## When the tunnel closes

If the client sends data faster than the serial port can write it and fills the 1 MiB write queue, the socket closes with code 1013. If a reset the server recognised in your DTR/RTS changes fails, the socket closes with code 1011 and reason `Board reset failed.`.

When the lease ends, a JSON text message of type `lease.ended` carries the lease ID and `end.reason`, then the socket closes. On a refused upgrade, inspect `X-Boardyard-Error`. For example, `tunnel_in_use` means the board already has a connected client. An ended lease returns `lease_ended` and the `X-Boardyard-Reason` header.

## See also

[Leases, tickets and the queue](leases-user.md) · [Session logs](serial-logs-user.md)

## Simulated boards

The lease tunnel also serves the virtual UART of a simulated board. See [simulated boards](sim-boards-user.md).
