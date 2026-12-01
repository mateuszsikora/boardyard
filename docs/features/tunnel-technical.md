# RFC2217 tunnel internals

## Data flow

`registerTunnel` in `packages/server/src/tunnel/ws-tunnel.ts` checks the caller through `LeaseEngine.useLease`, resolves the lease item and subscribes to its recording port. Binary messages pass through the incremental `Rfc2217` decoder. Data writes reach the port and its log. The return path doubles each literal Telnet IAC. A socket with more than 1 MiB buffered closes with code 1013. Exceeding the logical port’s write or operation budget also closes the socket with code 1013 and reason `The serial write queue is full.`. The client receives `board.interface_changed`, `lease.power` and `lease.power_restored` for its board as JSON text messages.

`FlashObserver` follows the lease item’s logical port across socket reconnects and examines unescaped agent data at dispatch. It counts unescaped SLIP bytes through the closing delimiter, checks request direction and little-endian length, and recognizes FLASH_BEGIN and FLASH_DEFL_BEGIN with 16 or 20 payload bytes, ERASE_FLASH with zero, and ERASE_REGION with eight. A match sets the item's sticky `tunnel_flashed` flag. The standalone RFC2217 decoder has no cleanup or database side effects.

## Session state and controls

The decoder persists completed local and remote option negotiations in `lease_item.telnet_state.options`. A resumed socket starts silently. The logical port persists baud, DTR and RTS and restores them on reopen. The RFC2217 transport supports 8N1. SET-CONTROL reports no flow control in either direction and BREAK off. Modem status is zero. PURGE acknowledges the requested directions after the port flush completes and returns zero if it fails or names another direction. While the lease is `busy` or `power_cycling` (`acceptsTunnelInput` is false), PURGE calls the logical port's `purge(direction, false)`, which cancels queued writes for a transmit purge and leaves the tty alone, so an operation's log and capture keep every byte; while a driver reset holds the port, the logical port's purge succeeds without a tty (see [Serial port internals](serial-logs-technical.md)). pySerial treats any other answer as fatal (`remote rejected value for option 'purge'`), and esptool sends its `flush_input` and `flushOutput` purges right after the reset sequence that `EspResetDetector` turns into a driver reset.

On ESP UART and USB-Serial/JTAG, `EspResetDetector` holds the RTS-asserted, DTR-released state. Releasing RTS with DTR asserted requests bootloader entry, and releasing it with DTR clear requests a normal reset. The logical port retains its line controller across reconnects, including an armed RTS pulse, a pending UART hold timer and an in-progress reset. Releasing RTS on a resumed connection completes the same sequence. Its abort signal belongs to the lease recording and fires on release or shutdown. Both lines asserted during a pyserial open leave the chip running. A sustained UART level reaches the pins after one second. USB-Serial/JTAG receives only the driver's reset sequence. USB CDC bypasses sequence detection.

## Tests

`packages/server/test/tunnel/` covers split Telnet and SLIP frames, reset detection, esptool's open, ClassicReset and post-reset purges driven through `lineControl` and a logical port whose fake driver reset holds the tty, purges that leave the tty alone while the lease is busy, a real WebSocket handshake and fake serial transport, SQLite state, session logs, ownership, contention, reconnect and lease end. The native-USB hardware check uses a leased ESP32-C3 or C6 on a Raspberry Pi and esptool on the client. On an ESP32 with a CH340 on the Raspberry Pi, `esptool write-flash` with its default reset through the tunnel connected in 4 of 4 runs, after about 8 s; its first two reset sequences each became a driver reset.

## See also

[Tunnel usage](tunnel-user.md) · [Serial port internals](serial-logs-technical.md)

## Simulated boards

For a simulated UART, the tunnel passes DTR and RTS to the transport. Its DevKit detector translates each reset pulse into strap and reset messages on the recording connection. See [simulated boards](sim-boards-technical.md).
