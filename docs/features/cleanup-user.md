# Cleanup and board health

After every lease the farm wipes the board and puts its idle firmware back before anyone else gets it, so the next agent starts from a known board. While that runs the board is `cleaning`. The idle firmware's heartbeat is also how the farm checks free boards, reports flash wear, and makes a board blink so you can find it. This document is for the owner; agents see a board go `cleaning` and come back `free`, and read which cleanup a board gets in its `cleanup` field (`full` or `reset`, null for a generic-serial board) in `by boards --json`, `list_boards` and the board of a lease, so an agent knows whether the next user gets its firmware and flash. `by boards` notes `keeps firmware` on a board set to reset only.

## What happens after a lease

For an ESP board, in order:

1. The farm reads the board's identity (its MAC). A different board in the slot is treated as a new board: the old one goes `offline`, the new one is probed and added.
2. It compares the eFuses with the copy taken when the board was first seen. A difference makes the board `tainted`.
3. It erases the flash the agent used: the bootloader, the partition table and every partition in it (apps, NVS, Wi-Fi data, filesystems), plus anything the server flashed for the agent. The rest of the flash is left alone. The whole flash is erased instead when the agent flashed through the tunnel with esptool, or when the partition table at `0x8000` is missing or broken.
4. It flashes the idle firmware for the chip.
5. It waits up to 15 s for the idle firmware's heartbeat.

Then the board is `free` again and goes to the oldest waiting ticket it matches. On a Raspberry Pi 4 this took about 20 s for an esp32 behind a USB-UART bridge and under 10 s for an esp32c3 or esp32c6 on its native USB, all with 4 MB of flash; a cleanup that erases the whole flash, after an agent flashed through the tunnel, took about 25 s on the esp32 and 7 s on the native-USB boards. A board whose cleanup setting is "reset only" gets steps 1, 2 and a reset instead, and keeps the agent's firmware. A generic-serial board needs nothing: it comes back `unidentified`.

A cleanup the server's restart cut short starts again from step 1 once the server is back, and the board stays `cleaning` until then. A board the server recognises only by probing it (a DevKit on a CH340 bridge, whose USB has no serial number) is probed first, so its cleanup waits a few seconds longer; it goes `offline` when it is not plugged in, when another board is in its slot, or when that probe fails (the chip does not answer, at the latest after 30 s): the slot then shows a new `unidentified` generic-serial board. Unplug the board and plug it back in: it is probed again and its cleanup runs, and the generic-serial board stays in the list as `offline`.

The idle images are read from `BOARDYARD_IDLE_FIRMWARE_DIR` ([the server user document](server-user.md#configuration)).

## When a board leaves the pool

| Status | Why | What to do |
|---|---|---|
| `tainted` | Its eFuses changed during the lease (`status_detail` lists them, e.g. `efuse_changed: BLOCK_KEY0, WR_DIS`). | Check the board. If it is fine to use as it is now, run `boardyard admin board rebaseline <board id>`. |
| `unreachable` | It does not enter download mode. | On a board with a UART bridge (`recoverable`): esptool resets it into download mode by itself, so release EN and GPIO0 (a button held down, or a circuit holding them), then `boardyard admin board retry <board id>`; only a board without an auto-reset circuit needs BOOT held while it resets. On a board with native USB only: hold BOOT and press reset on it, then `boardyard admin board retry <board id>`. The notification's message says which. |
| `error`, detail `no_heartbeat` | The idle firmware sent no heartbeat within 15 s. | `boardyard admin board retry <board id>`. |
| `error`, detail `flash_worn` | The deep flash test read back different data: the flash looks worn out. | Replace the board. |
| `error`, detail `idle_firmware_missing` | No idle image for the chip. | Build the images (`firmware/idle/build.sh`) or set `BOARDYARD_IDLE_FIRMWARE_DIR`, then retry. |
| `error`, other details | A step failed or timed out, e.g. `cleanup_erase`; the server log says why. | `boardyard admin board retry <board id>`. |

Each of these is stored as a notification. An agent asking for such a board by ID gets `no_matching_board`.

## Free boards are checked

Every minute the farm listens to each free board running the idle firmware, without resetting it (a board whose UART bridge holds the chip in reset while RTS is asserted restarts once each time, see [boards](boards-user.md#boards)). A board that blinks after `identify` is not listened to until the blink ends. While the owner watches a free board in the web UI's serial preview, the farm listens to the heartbeat in what the preview reads instead of opening the port a second time; a probe, identify, a cleanup or a lease takes the port from the preview, which goes on afterwards. A board that stays silent for 15 s gets one more idle flash (it shows `cleaning` meanwhile); if it is still silent it becomes `error` with detail `no_heartbeat`. A board you just plugged in, which has never run the idle firmware, gets it this way within a minute or two of becoming `free`. A free board that does not run the idle firmware (its cleanup is "reset only") is probed every 10 minutes instead, which resets it; a failed probe gets a reset and a second probe, then `error` with detail `healthcheck_failed`. Simulated and generic-serial boards are not checked.

## Flash health

`GET /api/v1/boards/<board id>` shows the board's `health`: the farm's wear estimate (a lower bound: writes made through the tunnel or by the agent's firmware are not counted), the last esptool verify, the last idle self-test (with PSRAM, which also adds the tag `psram`), the last deep test, and the odometer (leases, leased time, flash writes, cleanups, resets, failures by kind). A board keeps its odometer when you move it to another slot, unless the farm identifies it only by its slot (a USB serial adapter without a serial number).

- A failed esptool verify is retried once; two in a row run the deep test.
- A failed self-test runs the deep test at most once a week after a deep test that passed; after one that failed, every failed self-test runs it again. If the deep test passes, a warning names the self-test sector and the board stays in the pool.
- A failed deep test makes the board `error` with detail `flash_worn`.
- When the wear estimate passes 80% of 100,000 erase cycles you get one warning; the board stays in the pool.

## Owner commands

Through the running server ([the admin CLI user document](admin-cli-user.md)):

| Command | What it does |
|---|---|
| `boardyard admin board retry <board id>` | Probes the board again and runs a full cleanup. For `error` and `unreachable`. |
| `boardyard admin board rebaseline <board id>` | Takes the eFuses as they are now as the board's copy, then cleans it. The only way out of `tainted`. |
| `boardyard admin board clean <board id> [--mode full\|reset\|idle]` | A cleanup by hand: `full` (all steps), `reset` (identity, eFuses, reset), `idle` (idle firmware and heartbeat only). Without `--mode`, the board's cleanup setting. |
| `boardyard admin board flash-test <board id>` | The deep flash test, then the idle firmware again. Waits for the result. It wears the flash, so run it only when you suspect the board. ESP boards only. |
| `boardyard admin board disable <board id>` | Excludes the board from the pool. |
| `boardyard admin board enable <board id>` | Returns it to the pool. |
| `boardyard admin board identify <board id> [--off] [--seconds N]` | Makes a free board blink its LED for N seconds (1 to 600, 60 by default), or stops it. |

`retry`, `rebaseline` and `clean` answer at once with the board `cleaning`; `GET /api/v1/boards/<board id>` shows the result when the cleanup ends. If you unplug the board before it ends, the cleanup you asked for (a `rebaseline` included) runs again when you plug it back in. They are refused for a board that is leased, being cleaned or probed, or not plugged in, for example `Board c6-a1b2c3 is leased: it is busy. (board_unavailable)`.

## Finding a board

`identify` blinks the LED of a free board that runs the idle firmware; the LED comes from the board's LED setting (`auto` by default: the usual DevKit LED of the chip). Not every board has its LED where `auto` looks: a LOLIN32 (esp32) has it on GPIO22, so `auto` (GPIO2) blinks nothing on it, and it needs the LED setting `gpio:22`, which no route or admin command sets yet. On an esp32c3 board with a plain blue LED on GPIO8 and on an esp32c6 DevKit with its WS2812 on GPIO8, `auto` blinks the LED. An esp32s3 clone sold as "ESP32-S3 N16R8" blinked nothing with `auto` and has its plain LED on GPIO34 (`gpio:34`). A board that is leased, runs no idle firmware or has the setting `none` cannot blink, and the answer tells you where it is instead:

```
boardyard admin: Board c6-a1b2c3 cannot blink: it is leased, and only a free board blinks. (board_unavailable)
hint: It is in slot 1-2.1:3 (hub 1-2.1, port 3); unplug the board you suspect there and check that this board goes offline.
```

## See also

- [The cleanup technical document](cleanup-technical.md)
- [The admin CLI user document](admin-cli-user.md)
- [The boards user document](boards-user.md)
