# Cleanup and idle firmware: technical

How the idle firmware in `firmware/idle/` works, how it is built and tested, and how the server uses it: the post-lease cleanup pipeline, the healthcheck of free boards, flash health and the odometer, identify, and the owner's board actions (plan U14, plan U15, plan R8, plan R15, plan R34, plan R35, plan KTD20, plan KTD24). The firmware is what cleanup flashes onto an ESP board before the board returns to the pool, and its heartbeat is how cleanup and the healthcheck of free boards know the board is alive. The wire format between the two is specified in [the heartbeat specification](../idle-heartbeat-v1.md); what the owner sees is in [the cleanup user document](cleanup-user.md).

## Data flow

| Path | What it holds |
|---|---|
| `firmware/idle/main/main.c` | The whole firmware: self-test, output, command readers, identify, heartbeat. |
| `firmware/idle/CMakeLists.txt`, `firmware/idle/main/CMakeLists.txt` | The ESP-IDF project `boardyard-idle` (`PROJECT_VER` `1`), built with `MINIMAL_BUILD`, so only the components `main` requires are compiled. |
| `firmware/idle/partitions.csv` | The partition table, below. |
| `firmware/idle/sdkconfig.defaults`, `firmware/idle/sdkconfig.defaults.<chip>` | The build settings for every chip and per chip, below. |
| `firmware/idle/build.sh` | Builds the images in the pinned ESP-IDF container and runs the QEMU smoke test. |
| `packages/server/test/cleanup/partition-table.test.ts` | `parsePartitionTable` on the idle table with and without its MD5 entry, and its refusals (erased, broken magic, wrong MD5, unknown flash size, short read, a partition past the flash, in the table's sector, overlapping or empty); `erasePlan` partial (with a server write outside the partitions, rounded to sectors) and full; sector rounding, merging, and `addEraseCycles` splitting and joining segments. |
| `packages/server/test/cleanup/pipeline.test.ts` | `CleanupPipeline` on the lease engine, the fake driver's flash model, consoles that answer like the idle firmware and in-memory images (`test/cleanup/helpers.ts`): the happy path in order (`probe`, `readEfuse`, `readFlash`, `eraseRegion`, `flash`, heartbeat) freeing the board and granting the waiting ticket; a 16 MB flash with a table covering 4 MB erased exactly, its NVS and filesystem gone and the tail kept; a server-side flash outside the partitions erased; a corrupt or missing table falling back to `erase-flash`; a tunnel flash (SYNC and FLASH_BEGIN through `FlashObserver`, as after a 1200 baud touch with `--before no-reset`) giving `erase-flash` and a server flash the partial erase; `chip-id` only keeping the partial erase; one verify failure retried; a failed self-test with a passing deep test leaving a warning, and no second deep test within the week; two verify failures and a failed deep test giving `flash_worn` with its notifications; one wear warning at 80%; the odometer after a lease with a server flash; a changed eFuse dump giving `tainted` (AE6) and never granted; a replaced board; a simulated board's `sim-mac` matched by the probe's `mac`; reset-only mode diffing eFuses; no heartbeat in 15 s; `unreachable`, with the native-USB message and, on a `recoverable` board, the UART bridge's; the `psram` tag; a restart's cleanup using the last lease's flags; the owner actions retry, rebaseline, enable, disable, clean and flash-test; a board back from `flash_worn` tested again despite the weekly window; nothing recorded for a cleanup a shutdown cut short; a cleanup the engine starts after `CleanupPipeline.stop()` (the engine still running) ending `aborted` without `begin`, a driver call or a log line, the board left `cleaning` with `needs_cleanup`; a write ending inside a sector counted as the whole sector; `rebaseline` kept for the cleanup after an unplug, and a second request meanwhile refused as not present; flash-test refused for a generic-serial board; and `disable` on a board without a settings row. |
| `packages/server/test/cleanup/healthcheck.test.ts` | A free board listened to without a driver call; a silent board re-flashed once and back, or `error` / `no_heartbeat`; probes every 10 min and `healthcheck_failed` after a reset; a check aborted by a lease; `checkKind`; identify with seconds and the LED setting, `--off`, a blinking board's heartbeat check skipped until the blink ends (the seconds asked for, or 60), `--off` or a cleanup, and not remembered for a board leased as identify returns, a leased board refused with its slot, `led=none`, no idle firmware, an `ERR` answer and a silent board; `waitForHeartbeat` opening the port again; one user of a port at a time: an owner request stopping a heartbeat check and starting only once the port is closed, a lease stopping identify (with `identify off` sent) and a probe check (without a reset of the leased board), and an identify that waited for the port refusing a board sent to cleanup meanwhile. |
| `packages/server/test/cleanup/admin.test.ts` | `boardyard admin board` over the admin socket of a running server with the fake driver and a tty that answers like the idle firmware: identify `--seconds 30` and `--off`, identify refused on a leased board, option errors, retry on an `error` board running probing and cleanup, disable, enable, clean and flash-test, and a cleanup a restart left waiting for the first device scan instead of failing. |
| `packages/server/test/cleanup/restart.test.ts` | A cleanup a restart left, through `startServer` with `FakeClock`: a CH340 board whose probe waits in the queue behind another device's waits past `CLEANUP_PRESENCE_WAIT_MS` and is then cleaned without a failed step, and `close()` ends while the cleanup waits for the probe, the wait in `begin` ending once the registry has stopped and the cleanup then leaving the board `cleaning` with `needs_cleanup` while the engine still runs (`boards.settled()` held), with the next start cleaning it to `free`; a cleanup whose reset a shutdown aborted while the engine still runs (the device source's stop held) ends `aborted`, logs no failure and leaves the board `cleaning` with `needs_cleanup`, and the next start cleans it to `free`. |
| `packages/server/test/cleanup/idle-console.test.ts` | `waitForHeartbeat` with a command on `FakeClock`: sent again when a heartbeat comes `COMMAND_ANSWER_MS` or more after it without an answer (a restart on open), and not for a heartbeat sooner than that, nor after an `OK` that came before the write of the command had settled. |
| `packages/server/test/cleanup/open-lines.test.ts` | Through `startServer` with the fake driver and a CH340 tty that, like the ESP32-S3 clone of #86, prints the idle heartbeat only after RTS is released (every open asserts both lines): the healthcheck of the free board hears it with no flash and both lines released, and a lease that set no lines records it. |
| `packages/server/test/cleanup/reenumeration.test.ts` | A cleanup in `reset` mode through `startServer` on a `usb-cdc` board (`303a:0009`) whose port leaves the bus at the end of every driver call and comes back 50 ms later as the other of `ttyACM0` and `ttyACM4`, behind a device source that reports each change 100 ms late, or at once on `scan()`, like the Linux one: it ends `free`, with the fingerprint step on `/dev/ttyACM0`, the eFuse step on `/dev/ttyACM4` and the reset on `/dev/ttyACM0`, no warning and no `board removed`; the port the last reset took away comes back after the cleanup ended as `/dev/ttyACM4`, through the board's window, without a probe (#88). |
| `packages/server/test/cleanup/odometer.test.ts` | The odometer kept by a MAC board moved to another slot, and a new one for a slot-bound board. |
| `firmware/idle/test/qemu_smoke.py` | The QEMU smoke test ([Tests](#tests)). |
| `packages/server/src/cleanup/idle-heartbeat.ts` | `parseIdleHeartbeat`, `IdleHeartbeat` and `IDLE_HEARTBEAT_MARKER`. |

### Startup

`app_main` runs, in order:

1. `run_self_test`. `next_boot_count` opens NVS (`nvs_flash_init`, erasing and reinitialising NVS when it reports no free pages or a new version), reads the counter `boots` in namespace `boardyard`, adds one and writes it back. A missing counter starts at `esp_random()`, so a board whose NVS was erased (every flash of the idle image erases it, see [Schema](#schema)) still spreads the test over all sectors instead of always testing sector 0. The tested sector is the counter modulo the number of erase sectors of the `selftest` partition (16). `test_flash_sector` erases that sector, checks that it reads back as `0xFF`, writes a 4096-byte xorshift32 pattern seeded by the counter (`esp_partition_write_raw`), reads it back and compares. Any failed step, or a missing partition, gives `flash=fail`. PSRAM is what the ESP-IDF PSRAM driver initialised before `app_main` (`esp_psram_is_initialized`, `esp_psram_get_size`), after its own memory test (`CONFIG_SPIRAM_MEMTEST`).
2. `install_drivers`: the UART driver on UART0 (receive buffer 256 bytes, transmit 1024) keeping the console's pins and 115200 baud, and on chips with USB-Serial/JTAG the USB-Serial/JTAG driver (transmit buffer 1024). Then `uart_vfs_dev_use_driver` and `usb_serial_jtag_vfs_use_driver` move stdout, and so ESP-IDF's log output, onto the drivers, so the console and the firmware never write the same hardware FIFO from two places.
3. The log level drops to warning for every tag, and to none for `rmt`: driver logs at info level (GPIO configuration) would split heartbeat lines, and the blink handles RMT failures itself.
4. Three tasks start: `blink` (priority 5), `cmd-uart0` and, when the USB-Serial/JTAG driver is installed, `cmd-usj` (priority 6).
5. `app_main` becomes the heartbeat loop: every 1000 ms (`vTaskDelayUntil`) it formats the heartbeat and writes it to both ports.

### Output and console

The console is UART0 (`CONFIG_ESP_CONSOLE_UART_DEFAULT`, 115200 baud) with USB-Serial/JTAG as its secondary output (`CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG`, on esp32s3, esp32c3 and esp32c6), so boot logs and panic output reach a board that only has native USB. In ESP-IDF v5.5.6 the secondary console is output only (the Kconfig help of the choice `ESP_CONSOLE_SECONDARY`: "If you want to output in blocking mode with REPL or input through this secondary port, please change the primary config to this port"), so the firmware reads commands through the two drivers itself. `CONFIG_USJ_ENABLE_USB_SERIAL_JTAG` stays on; the firmware never changes the USB-Serial/JTAG configuration.

`write_line` writes each line with its `\r\n` in one driver call (at most `LINE_OUT_MAX`, 192 bytes), under `s_output_lock`, so heartbeats and answers never interleave. On UART0, `uart_write_bytes` holds the driver's transmit lock for the whole call, and the VFS writes a log line from another task one character at a time, so a log line can land before or after a heartbeat but never inside it; text before the marker is then ignored by readers. A write to USB-Serial/JTAG waits at most 20 ms (`USJ_WRITE_TIMEOUT_MS`), and the driver takes a line whole or not at all: with no host reading the port its buffer fills, and lines that do not fit are dropped whole instead of delaying the heartbeat on UART0. A host that opens the port later can therefore first read up to about 1 KB of older lines.

### Commands

Each `command_task` reads its port (`uart_read_bytes` with a 20 ms timeout on UART0, `usb_serial_jtag_read_bytes` blocking on USB-Serial/JTAG), turns tabs into spaces, keeps printable ASCII, and hands each completed line to `handle_command`, which answers on the same port. The commands and their answers are in [the specification](../idle-heartbeat-v1.md#commands).

### Identify

`s_identify` holds the blink state under its own mutex: whether a blink is active, its deadline on `esp_timer`, and one `led_driver_t` per driven pin with the pin's configuration saved by `gpio_get_io_config` before the firmware touched it.

- `identify on` resolves the LED setting (`parse_led`, `auto_led`), checks every pin (`check_pin`: a valid output GPIO, not reserved by ESP-IDF for flash or PSRAM (`s_reserved_at_boot`, the pins `esp_gpio_is_reserved` reports at the start of `app_main`, reserved by `esp_mspi_pin_reserve` and the PSRAM driver; taken once because the RMT driver reserves the pin it drives, so a live check would refuse a second `identify on` on a pin that is blinking), not `U0TXD_GPIO_NUM` or `U0RXD_GPIO_NUM`, not `USB_INT_PHY0_DM_GPIO_NUM` or `USB_INT_PHY0_DP_GPIO_NUM`), stops a blink already running, and opens the pins in the command task, so a driver error is the command's answer. The deadline is now plus the seconds asked for (default `IDENTIFY_DEFAULT_SECONDS`, 60; at most `IDENTIFY_MAX_SECONDS`, 600).
- `blink_task` wakes every `BLINK_HALF_PERIOD_MS` (100 ms). Past the deadline it stops the blink; otherwise it flips lit and dark and shows the new state on every pin.
- The heartbeat's `identify` is `on` while a blink is active and before its deadline (`identify_is_on`), so it reads `off` from the first heartbeat after the deadline even if `blink_task` has not run yet.
- Plain LEDs (`gpio:<n>`, `auto` on esp32) are driven with `gpio_config` and `gpio_set_level`. WS2812 pins (`ws2812:<n>`, `auto` on esp32s3) and the GPIO8 mode of `auto` on esp32c3 and esp32c6 use one RMT transmit channel each, at 10 MHz with a copy encoder. A frame is 26 RMT symbols: 300 µs low, 24 bits GRB (0: 0.3 µs high, 0.9 µs low; 1: 0.9 µs high, 0.3 µs low), 300 µs low, so the WS2812B latch time (over 280 µs) is met both before and after the data. The end-of-transmission level is low, except for the dark frame of the GPIO8 mode, which ends high so that an active-low plain LED on the same pin is off. Lit is each channel at `WS2812_BRIGHTNESS` (0x40), so white.
- Transmissions are queued with `queue_nonblocking`: when a frame does not finish, the next one is dropped instead of blocking the task that holds the lock, which would also stop commands and the heartbeat.
- Stopping sends a dark frame (ending high in the GPIO8 mode), deletes the RMT channel and encoder, and gives the pin back with `pin_restore`: `gpio_reset_pin` (GPIO function, input and output off, pull-up on), then the pull-up, pull-down and input enable as saved.

### Server

| Path | What it holds |
|---|---|
| `packages/server/src/cleanup/idle-heartbeat.ts` | `parseIdleHeartbeat`: one line of serial output into an `IdleHeartbeat` or `null`, following the reader rules of [the specification](../idle-heartbeat-v1.md#heartbeat). |
| `packages/server/src/cleanup/idle-console.ts` | `waitForHeartbeat`: opens a board's console without a reset sequence, optionally sends one command, and resolves with the first heartbeat that matches, or `null` at the timeout. A heartbeat that comes `COMMAND_ANSWER_MS` (250 ms) or more after the command while the firmware has not answered it (`OK` or `ERR`) means the command was lost, and it sends the command again: on a board whose UART holds EN low while RTS is asserted, opening the port restarts the chip, and the first command reaches the ROM. A heartbeat sooner than that may have left the board before the command arrived, so it sends nothing. |
| `packages/server/src/cleanup/idle-firmware.ts` | `idleImagesIn(dir)`: the merged images `boardyard-idle-<chip>.bin`, read once per chip. |
| `packages/server/src/cleanup/partition-table.ts` | `parsePartitionTable` and `erasePlan`: the partial erase or a full `erase-flash`. |
| `packages/server/src/cleanup/flash-ranges.ts` | Sector rounding, merging, and the erase counters per flash segment (`addEraseCycles`). |
| `packages/server/src/cleanup/flash-health.ts` | Every write to `board_health` (flash health and the odometer) and the `board.flash_health` events; `countLeases`, `recordServerFlash`. |
| `packages/server/src/cleanup/pipeline.ts` | `CleanupPipeline`, the lease engine's cleanup handler, and `request`, which runs a cleanup on the owner's request. |
| `packages/server/src/cleanup/healthcheck.ts` | `FreeBoardHealthcheck`: heartbeat or probe checks of free boards, and the lock on each board's console. |
| `packages/server/src/cleanup/board-actions.ts` | `BoardActions`: retry, rebaseline, enable, disable, clean, flash-test and identify, behind the owner routes. |

`startServer` builds the pipeline, registers it with `engine.setCleanupHandler` before `engine.start()` (so a cleanup left by a restart runs through it), registers `countLeases`, and starts the healthcheck after the first device scan ([the server technical document](server-technical.md#startup-and-shutdown)). It reaches boards through `CleanupBoards`: a USB board through `BoardRegistry.operate` and a console opened on `BoardRegistry.preferredInterface(boardId).tty` at 115200 baud (`IDLE_BAUD`), on which it then sets the board driver's `openLines` for that interface (both lines released on an ESP board's UART bridge, so a board that is held in reset while RTS is asserted runs; [the boards technical document](boards-technical.md#the-esp-driver)), closing the port and failing the open when that fails; a simulated board through `LeasedSimBoards.driverPort` (the esp driver over the RFC2217 loopback, each driver step with `simDeadlineMs` of its timeout: four times as long; the heartbeat keeps its 15 s, [the simulated boards technical document](sim-boards-technical.md)) and a console opened with `LeasedSimBoards.open`. `begin(boardId)` waits for `LeaseRecordings.released(boardId)` (the lease's recording has closed the port), then for `FreeBoardHealthcheck.release(boardId)` (a heartbeat or probe check, or an identify, holding the port of a board the owner asked to clean, is stopped and its port closed), and, for a board with no interface present yet (a cleanup a restart left starts before the first device scan), for its interface, polling every 250 ms for up to 30 s (`CLEANUP_PRESENCE_WAIT_MS`), and past that for as long as `BoardRegistry.awaitsProbe(boardId)` holds (a probe in the queue may still link the board: a CH340 without a USB serial number is linked by the MAC its probe reads), while the board is still `cleaning` (`reconcile` makes an absent board `offline`, and a probe that finds another board makes its `cleaning` candidate `offline`, which voids the cleanup) and the registry has not stopped (`BoardRegistry.isStopped()`: a shutdown stops the pipeline, then the registry, and a cleanup whose `begin` returns after `CleanupPipeline.stop()` runs no step); then it holds `BoardRegistry.busy(boardId)` so a re-enumeration between steps waits 10 s instead of making the board `offline`, and a step that starts while the board's port is away waits in `BoardRegistry.operate` for it to come back and runs on its new tty ([the boards technical document](boards-technical.md#driver-operations)); for a simulated board it starts the simulator (`LeasedSimBoards.ensure`) and releases it after the last step. `replaced(boardId)` calls `BoardRegistry.replaceBoard`.

### The cleanup pipeline

`CleanupPipeline.clean({ boardId, leaseId })` runs by family and mode. A generic-serial board answers `unidentified` at once: the port being there is its healthcheck. A family without idle firmware gets a reset and a probe. An `esp` or `sim` board runs the steps of its mode, each a driver call with its own timeout (`STEP_TIMEOUTS`):

| Step | Timeout | What it does |
|---|---|---|
| `fingerprint` | 30 s | Step zero (plan KTD20): `driver.probe`, compared with `sameBoard` (a simulated board's `sim-mac` matches the `mac` the esp driver reports for it). Another fingerprint than the board's: `CleanupBoards.replaced`, failure `replaced` in the odometer, outcome `error` / `board_replaced` (void, since the board is `offline` by then). A new flash size is written to `board.flash_size`. |
| `efuse` | 30 s | Step one (plan R15, AE6): `driver.readEfuse`, compared eFuse by eFuse with `board.efuse_baseline` (`efuseChanges`). A difference is `tainted` with detail `efuse_changed: <names>` (at most 8 names). No baseline yet: the dump becomes it. eFuse protection off: a changed dump becomes the new baseline, logged at info. |
| `readTable` | 30 s | `driver.readFlash(0x8000, 0xc00)`, skipped when `tunnel_flashed` is set. A read that fails for another reason than `connect` counts as a missing table. |
| `erase` | 120 s partial, 180 s full | `erasePlan`: `driver.eraseRegion` over each range, or `driver.erase` (`erase-flash`). The ranges are counted in `board_health.erase_regions` (a full erase as `0` to `flash_size`). |
| `idle_flash` | 120 s | `driver.flash` of the chip's image at `0x0`, with esptool's MD5 verify (plan KTD24), counted by `recordFlashWrite`. |
| heartbeat | 15 s | `waitForHeartbeat` on the console; the self-test result goes to `recordSelfTest`. |
| `reset` | 30 s | `driver.reset`, counted in `resets`. |
| `deep_test` | 900 s | Only on suspicion (below). |

Modes (`PipelineMode`): `full` (the default, from `board_settings.cleanup`) runs fingerprint, eFuse, erase, idle flash and heartbeat; `reset` (the per-board reset-only setting) runs fingerprint, eFuse and reset; `idle` runs the idle flash and the heartbeat; `flash-test` runs the deep test, then the idle flash and the heartbeat. A chip the idle firmware is not built for (`IDLE_CHIPS`: `esp32`, `esp32s3`, `esp32c3`, `esp32c6`) is reset instead of flashed and returns `free` without a heartbeat.

The erase plan (`erasePlan`): a full `erase-flash` when the lease item's `tunnel_flashed` is set (the tunnel saw an esptool flash write or erase command, [the tunnel technical document](tunnel-technical.md)), or when the table at `0x8000` is missing, unreadable or invalid (`parsePartitionTable`: an erased first entry, an entry without the magic `0xAA 0x50`, an MD5 entry `0xEB 0xEB` that does not match, a partition that is empty, starts before `0x9000`, overlaps another or ends past `flash_size`, no end marker, or an unknown flash size). A table at another offset is not looked for, so it is "missing". Otherwise one range from `0x0` to `0x9000` (the bootloader, at `0x0` or `0x1000` by chip, and the table's sector), every listed partition, and every range in `lease_item.flash_regions` (server-side flashes, `recordServerFlash`), each grown to 4 KB sectors, clipped to the flash and merged. Without a lease ID (a restart, an owner request) the board's most recent ended lease item decides.

Failures: a `DriverError` with `failure` `connect` (esptool's `Failed to connect to`, `No serial data received` or `Wrong boot mode detected`) is `unreachable` with detail `download_mode`; any other failure or timeout is `error` with detail `cleanup_<step>`; no heartbeat is `error` / `no_heartbeat`; a missing image is `error` / `idle_firmware_missing`. Every other outcome than `free` and `unidentified` adds one to the board's `failures`: under its detail for `error` (`no_heartbeat`, `flash_worn`, …), under `tainted` or `unreachable` otherwise; a replaced board is counted once, as `replaced`, by step zero. Once a shutdown has called `CleanupPipeline.stop`, every cleanup ends as `{ status: "aborted" }` (`CleanupAborted`), whatever its steps returned or threw: one that was running, one still in `begin`, and one the engine starts afterwards, which runs nothing. It records nothing, neither a cleanup nor a failure, and logs no failed step; an error other than an aborted driver call (`DriverError` of kind `aborted`) is logged at `error` as `cleanup of <boardId> failed during the shutdown; it runs again after the restart`. The pipeline decides on `aborted` where it would otherwise record the cleanup, so a cleanup it recorded is never `aborted`; the engine never applies it, even while it still runs ([the leases technical document](leases-technical.md#the-end-of-a-lease)), so the board keeps `cleaning` with `needs_cleanup` and its cleanup runs again from the start after the restart. An owner request's `CleanResult.outcome` is then `aborted` too. The engine stores the `board.status` of `error`, `tainted` and `unreachable` as a notification ([the leases technical document](leases-technical.md#the-end-of-a-lease)). The `unavailableReason` message of an `unreachable` board depends on its `recoverable` flag ([the decision](../decisions/leases.md#an-unreachable-boards-hint-depends-on-its-interface)): on a board with a UART bridge it is `The board does not enter download mode; release EN and GPIO0 (or whatever holds them), then retry the board. Only a board without auto-reset needs BOOT held while it resets.`, otherwise `The board does not respond; hold BOOT and press reset on it.`

### Flash health and the deep test

Every esptool write is verified by esptool's MD5 check. A failed verify adds one to `failures.verify`, sets `last_verify_ok` false, emits `board.flash_health` `verify_failed`, and is retried once; a second failure runs the deep test, and a pass flashes the idle image a third time (`error` / `cleanup_idle_flash` if that fails too). A heartbeat with `flash=fail` adds one to `failures.self_test`; it runs the deep test when a verify failed in the same cleanup, when there was no deep test or the last one failed (a board back from `flash_worn` is tested again), or when the last passing deep test is 7 days old or more (`DEEP_TEST_INTERVAL_MS`, `selfTestDeepTestDue`). A pass then records a warning on the tested sector (`flash_warnings`, at most 20, and a `self_test_warning` notification), flashes the idle image again (the test erased it) and reads its heartbeat. A self-test failure within the week after a passing deep test runs nothing more and the board returns `free`.

The deep test (`#deepTest`) reads the table at `0x8000`; its ranges are those of the partial erase (after an idle flash: `0x0` to `0xf000` and `0x10000` to `0xa0000`, which includes the `selftest` partition), or the first 4 MB (`DEEP_TEST_FALLBACK_BYTES`) without a usable table. It writes `deepTestPattern(offset, size)` (xorshift32 seeded by the offset) over every range in one `driver.flash`, reads each back with `driver.readFlash`, compares, and erases each with `driver.eraseRegion`. A verify failure of the write or a byte that differs fails it: `last_deep_test_ok` false, `failures.deep_test`, a `flash_worn` notification (level `error`), and the board `error` with detail `flash_worn`, whose `unavailableReason` code is `flash_worn`. Each tested sector counts two erase cycles.

Wear (`recordErase`): `board_health.erase_regions` holds non-overlapping segments with a cycle count each; every erase and write adds one to the sectors it touches, rounded out to whole 4 KB sectors since esptool erases whole sectors (`toSectors`, `addEraseCycles`). When the highest count crosses 80% of `RATED_ERASE_CYCLES` (100,000, in `flash-ranges.ts`), one `wear_warning` notification is stored; the board stays in the pool. The estimate counts only what the farm wrote (plan KTD24).

The odometer: `countLeases` adds one lease and its seconds from claim (or grant) to end to every board of an ended lease; each pipeline run adds one cleanup and its resets; each write adds one flash write. The counters are keyed by board ID, which follows the fingerprint, so a board with a MAC keeps them in another slot, and a board with a slot-bound fingerprint is a new board there with a new row.

`recordSelfTest` writes `last_self_test_*` and adds `psram` (`PSRAM_TAG`) to `board_settings.tags` when the heartbeat reports PSRAM. It never removes the tag.

### The healthcheck of free boards

`FreeBoardHealthcheck.start()` checks every `free` board without `needs_cleanup` that is present, one at a time, every 60 s (`HEARTBEAT_CHECK_INTERVAL_MS`). `checkKind`: an `esp` board with cleanup `full` and a chip with an idle image is listened to (`heartbeat`); generic-serial and simulated boards are not checked (a free simulated board has no simulator running); any other board is probed (`probe`), at most every 10 min (`PROBE_CHECK_INTERVAL_MS`).

- `heartbeat`: `waitForHeartbeat` for up to 15 s, without a reset sequence (on a board whose UART holds EN low while RTS is asserted, opening the port restarts the chip once, [the boards technical document](boards-technical.md#the-esp-driver)). None: `failures.healthcheck_heartbeat`, then `pipeline.request(boardId, "idle")`, one re-flash as a cleanup (the board is `cleaning`, out of the pool, meanwhile), which the round starts without waiting for; no heartbeat after it is `error` / `no_heartbeat`. A board new to the farm, which never ran the idle firmware, gets it this way from its first check.
- `probe`: `driver.probe` (30 s, `PROBE_CHECK_TIMEOUT_MS`); on failure a `driver.reset` and a second probe; on failure again `failures.healthcheck_probe` and `error` / `healthcheck_failed`. Before the reset and before the `error` it checks that the board is still `free`, present and not aborted; the `error` command reads the status again inside its transaction.

After `identify on`, `BoardActions.identify` tells the healthcheck how long the board blinks (`blinking(boardId, seconds)`, the seconds asked for or `IDENTIFY_DEFAULT_SECONDS`, 60), and `identify off` that it stopped (`blinking(boardId, null)`); a board no longer free when identify returns, a lease that starts and a cleanup (`release`) forget it. Until then the heartbeat check skips the board, since identify has just heard it, and on a board that restarts when its port opens a check would end the blink.

Each board's port has one user at a time from the healthcheck's side: a heartbeat check, a probe check or an identify, kept in `#consoles`. A lease that starts aborts whichever runs on its boards (`onLeaseStarted`); an identify cut short this way sends `identify off` before it closes the port. `withConsole(boardId, use)` stops a running check and keeps new ones off while `use` runs (identify uses it); `release(boardId)` stops every user and resolves once the port is closed (the cleanup's `begin` uses it). `waitForHeartbeat` settles only after the port is closed, so the next user never meets it open.

### Owner actions

`CleanupPipeline.request(boardId, mode, { rebaseline })` is one scheduler command: it refuses with `board_unavailable` a board that is `leased`, `power_cycling`, `cleaning` or `probing` (or already has a request), one that is `offline` or `powered_off`, and a `tainted` board unless `rebaseline` is set; otherwise it sets `needs_cleanup` and moves the board through `engine.transitionBoard` to `free` (`unidentified` for generic-serial), which the engine turns into `cleaning` and a cleanup. The returned promise resolves with the outcome (and the deep test's result) after the engine has applied it. When the board left `cleaning` meanwhile (unplugged), the engine ignores the outcome: the result says `interrupted`, and the request's mode and `rebaseline` stay for the cleanup that runs when the board comes back, so a `rebaseline` is not lost (a replaced board's request ends there). While it waits, another request for the `offline` board is refused as not present, with the hint `Plug the board in (or power its slot on) first. The cleanup asked for before it went runs when it comes back.`; a board that never comes back keeps the waiting request in memory until the server restarts. `BoardActions`:

| Method | What it does |
|---|---|
| `retry(id)` | `request(id, "full")`: probing (step zero) and the whole cleanup. |
| `rebaseline(id)` | `request(id, "full", { rebaseline: true })`: the eFuse dump becomes the baseline without a diff, then the rest of the cleanup. |
| `clean(id, mode?)` | `request(id, mode ?? board_settings.cleanup)`; `mode` is `full`, `reset` or `idle`. |
| `flashTest(id)` | `request(id, "flash-test")`, awaited; a board of another family than `esp` or `sim` is refused first with `board_unavailable`. |
| `disable(id)` | `board_settings.excluded` 1 (the row is created for a board without one, such as a simulated board); a `free` or `unidentified` board becomes `disabled`. |
| `enable(id)` | `excluded` 0; a `disabled` board becomes `free` (`unidentified` for generic-serial). |
| `identify(id, { on, seconds? })` | Below. |

Identify (plan R35): refused with `board_unavailable` unless the board is `free` without `needs_cleanup`, its `checkKind` is `heartbeat`, and `board_settings.led` is not `none`. Then, holding the console (`withConsole`), it reads the board's status again (waiting for the port, it may have been leased or sent to cleanup, and is then refused the same way), sends `identify on [<seconds>] led=<led>` or `identify off` and waits up to 5 s (`IDENTIFY_TIMEOUT_MS`) for a heartbeat whose `identify` is the asked state. The refusal's hint names the board's last slot and its hub and port, and the unplug check.

## Schema

The partition table (`firmware/idle/partitions.csv`, at the default offset 0x8000):

| Name | Type | Subtype | Offset | Size |
|---|---|---|---|---|
| `nvs` | data | `nvs` | 0x9000 | 0x6000 |
| `factory` | app | `factory` | 0x10000 | 0x80000 |
| `selftest` | data | `undefined` (0x06) | 0x90000 | 0x10000 (16 sectors of 4 KB) |

The layout ends at 0xa0000. The image header says 2 MB (`CONFIG_ESPTOOLPY_FLASHSIZE_2MB`), so the image needs a flash of 2 MB or more: on a smaller one ESP-IDF logs `Detected size(…k) smaller than the size in the binary image header(2048k). Probe failed.` and stops at startup. On a larger flash ESP-IDF logs `Detected size(…k) larger than the size in the binary image header(2048k). Using the size in the binary image header.` and runs normally. The app takes 220 KB (esp32c6) to 285 KB (esp32s3) of its 512 KB partition.

The build writes one image per chip into `firmware/idle/dist/`:

| File | What it is |
|---|---|
| `boardyard-idle-esp32.bin`, `boardyard-idle-esp32s3.bin`, `boardyard-idle-esp32c3.bin`, `boardyard-idle-esp32c6.bin` | The bootloader, partition table and app merged by `esptool merge_bin` from the build's `flash_args`, to be written at offset 0x0. Gaps between the parts are filled with `0xFF`, so writing the image also erases `nvs` (0x9000 to 0xf000) but never reaches `selftest`. |
| `SHA256SUMS` | `sha256sum` of the four images. |

Build settings, from `sdkconfig.defaults` for every chip and `sdkconfig.defaults.<chip>` for one:

| Setting | Chips | Why |
|---|---|---|
| `CONFIG_PARTITION_TABLE_CUSTOM=y`, `CONFIG_PARTITION_TABLE_CUSTOM_FILENAME="partitions.csv"`, `CONFIG_PARTITION_TABLE_OFFSET=0x8000` | all | The table above, at the default offset, which cleanup's partial erase expects (plan U15). |
| `CONFIG_ESPTOOLPY_FLASHSIZE_2MB=y` | all | The smallest header that holds the layout. |
| `CONFIG_ESP_CONSOLE_UART_DEFAULT=y`, `CONFIG_ESP_CONSOLE_UART_BAUDRATE=115200` | all | UART0 console. |
| `# CONFIG_APP_COMPILE_TIME_DATE is not set`, `CONFIG_APP_REPRODUCIBLE_BUILD=y` | all | No build time or paths in the image, so the same source gives the same bytes. |
| `CONFIG_USJ_ENABLE_USB_SERIAL_JTAG=y`, `CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG=y` | esp32s3, esp32c3, esp32c6 | USB-Serial/JTAG stays on, as secondary console output. |
| `CONFIG_SPIRAM=y`, `CONFIG_SPIRAM_IGNORE_NOTFOUND=y` | esp32, esp32s3 | PSRAM detection that boots on without PSRAM. |
| `CONFIG_SPIRAM_MODE_OCT=y` | esp32s3 | Octal PSRAM (N8R8, N16R8 modules). |

The heartbeat line is specified in [the heartbeat specification](../idle-heartbeat-v1.md#heartbeat), and `IdleHeartbeat` mirrors it: `version` (`1`), `chip`, `mac` (lowercased), `uptimeSeconds`, `flash` (`"ok"` or `"fail"`), `flashSector` (`null` for `sector=none` or no `sector`), `psramMb` (`null` for `psram=none`) and `identify` (`"on"`, `"off"`, or `null` when the line has no `identify`).

## Interfaces

```bash
firmware/idle/build.sh [chip ...]
```

Builds the given chips (default `esp32 esp32s3 esp32c3 esp32c6`) in `espressif/idf:v5.5.6` with Docker, as the calling user (`--user $(id -u):$(id -g)`, `HOME=/tmp`) with `firmware/idle/` mounted at `/project`, so the build output stays removable. Inside the container it runs, per chip, `idf.py -B build/<chip> -DIDF_TARGET=<chip> -DSDKCONFIG=build/<chip>/sdkconfig build` with the component manager off (`IDF_COMPONENT_MANAGER=0`: the project has no managed components, and the manager would write into the image's `/opt/esp`), merges the image into `dist/`, writes `SHA256SUMS`, and then runs `python test/qemu_smoke.py <chips>`. `dist/` is emptied first.

To flash an image by hand: `esptool.py --chip esp32c6 write_flash 0x0 firmware/idle/dist/boardyard-idle-esp32c6.bin`, then read the heartbeat at 115200 baud, for example with `python -m serial.tools.miniterm <port> 115200`, and type `ping`.

`packages/server/src/cleanup/idle-heartbeat.ts` exports:

- `parseIdleHeartbeat(line: string): IdleHeartbeat | null`;
- `type IdleHeartbeat`, above;
- `IDLE_HEARTBEAT_MARKER` (`"BOARDYARD-IDLE"`), the first word of a heartbeat of any version.

The server side:

- `new CleanupPipeline({ repo, engine, boards, images, clock, logger, timeouts? })`, a `CleanupHandler`; `request(boardId, mode, { rebaseline? })`; `stop()` aborts the running steps, a cleanup still in `begin` then runs none, and every cleanup from then on ends as `aborted`.
- `new FreeBoardHealthcheck({ repo, engine, pipeline, boards, images, present, clock, logger, intervalMs?, probeIntervalMs? })`; `start()`, `stop()`, `checkAll()`, `check(boardId)`, `withConsole(boardId, use)`.
- `new BoardActions({ repo, engine, pipeline, healthcheck, boards, images, clock })`.
- `waitForHeartbeat({ open, clock, timeoutMs?, signal?, command?, match?, onAbort? })`: rejects with `IdleCommandError` when the firmware answers `ERR <reason>` to `command`; `onAbort` is a line sent before the port closes when `signal` aborts after `command` was sent. It settles only once the port is closed. A port that cannot be opened or closes with an error is opened again every 500 ms (`REOPEN_DELAY_MS`) until the timeout.
- `parsePartitionTable(bytes, flashSize)`, `erasePlan({ tunnelFlashed, table, flashSize, serverWrites })`.
- `recordServerFlash(ctx, leaseId, boardId, ranges, verified)`: `BoardOperations.flash` (plan U13) calls it after each write, with `verified` true, false for a failed MD5 check, or null for another failure (the ranges are kept, no write is counted).

The owner routes and `boardyard admin board …` commands are in [the API technical document](api-technical.md#owner-routes) and [the admin CLI technical document](admin-cli-technical.md).

## Configuration

| Variable | Default | Read by |
|---|---|---|
| `IDF_IMAGE` | `espressif/idf:v5.5.6` | `build.sh`: the ESP-IDF container. The pin lives in `build.sh`, inside `firmware/`, so changing it changes the CI cache key ([the decision](../decisions/firmware.md#esp-idf-is-pinned-to-v556-in-buildsh)). |
| `IDF_LOCAL` | unset | `build.sh`: `1` builds with the ESP-IDF already exported in the shell (`. $IDF_PATH/export.sh`) instead of Docker. |
| `IDLE_SKIP_QEMU` | unset | `build.sh`: `1` skips the QEMU smoke test. |

| `BOARDYARD_IDLE_FIRMWARE_DIR` | `firmware/idle/dist` of the tree the server runs from (`DEFAULT_IDLE_FIRMWARE_DIR`) | `startServer`: where cleanup reads `boardyard-idle-<chip>.bin` ([the server user document](server-user.md#configuration)). |

The firmware itself has no settings: the LED to blink comes with each `identify on` command, from the board's `board_settings.led` (`auto` by default; plan U26 adds the form that edits it). A board's cleanup mode is `board_settings.cleanup` (`full` or `reset`).

## Failure modes

On the board:

| What the firmware reports | Cause |
|---|---|
| `flash=fail` | A step of the sector test failed (erase, the `0xFF` check, write, read, compare), or the `selftest` partition is missing (then also `sector=none`, and the log line `self-test partition "selftest" not found` at boot). |
| log `NVS unavailable (<error>), using a random boot counter` | NVS could not be initialised; the tested sector is then random. |
| log `USB-Serial/JTAG driver not installed; commands work on UART0 only` | The driver failed to install; the heartbeat then goes to UART0 only. |
| `ERR …` answers | See [the specification](../idle-heartbeat-v1.md#commands). |
| no heartbeat | The firmware is not running, or is hung. Cleanup and the healthcheck (plan U15) treat a missing heartbeat as a failure. |

Known limits:

- esp32s3 boards with quad PSRAM (N8R2 modules) report `psram=none`: the image probes octal PSRAM only ([the decision](../decisions/firmware.md#esp32s3-images-probe-octal-psram-only)).
- On boards without PSRAM the startup probe still drives the PSRAM pins briefly: GPIO16 and GPIO17 on esp32, the PSRAM chip select GPIO26 on esp32s3.
- More PSRAM than the address space can map leaves no room to map flash: with 32 MB of PSRAM (QEMU's default for esp32s3) ESP-IDF maps 31 MB, `esp_partition_find_first` fails, and the heartbeat says `flash=fail sector=none`. The 8 MB and 16 MB parts of real modules leave room.
- `pin_restore` gives a pin the GPIO function back. A pin whose function after reset is another one (the JTAG pins, for example GPIO12 to GPIO15 on esp32) stays a GPIO after a blink, until the next reset.
- On esp32, ESP-IDF's `rmt_disable` waits for the RMT hardware to report the end of a transmission, so a WS2812 blink would hang the firmware on a chip whose RMT never finishes. A WS2812 frame takes under 1 ms on hardware; QEMU's esp32 has no RMT, which is why the smoke test skips that mode there.
- Lines written to USB-Serial/JTAG while no host reads it are partly kept (about 1 KB) and partly dropped, each one whole, so the first lines a host reads after opening the port can be old. `uptime` tells them apart.

`parseIdleHeartbeat` has no errors: anything it cannot read as v1 is `null`.

On the server, a cleanup's outcome is the board's status and `status_detail`:

| Status / detail | Cause |
|---|---|
| `tainted` / `efuse_changed: <names>` | The eFuse dump differs from the baseline (protection on). Only `rebaseline` clears it. |
| `unreachable` / `download_mode` | esptool could not connect: the chip does not enter download mode. |
| `error` / `no_heartbeat` | No heartbeat within 15 s of the idle flash, or of the healthcheck's re-flash. |
| `error` / `flash_worn` | The deep test failed. |
| `error` / `idle_firmware_missing` | No image for the chip in `BOARDYARD_IDLE_FIRMWARE_DIR`. The log says `no idle firmware image <file>; build it with firmware/idle/build.sh or set BOARDYARD_IDLE_FIRMWARE_DIR`. |
| `error` / `cleanup_<step>` | A step failed or timed out (`cleanup_fingerprint`, `cleanup_efuse`, `cleanup_readTable`, `cleanup_erase`, `cleanup_idle_flash`, `cleanup_reset`, `cleanup_deep_test`, `cleanup_heartbeat`); the log line `cleanup of <board>: <step> failed: <message>` gives esptool's error. |
| `error` / `healthcheck_failed` | A free board without idle firmware failed its probe twice, around a reset. |
| `error` / `board_replaced` | Step zero found another board; the board is `offline` by then, so this outcome is void. |

The owner actions refuse with `board_unavailable` (409): `Board <id> is <status>: it is busy.`, `… it is not present.`, `… its eFuses changed after a lease.` (hint `Check the board, then boardyard admin board rebaseline takes the eFuses as they are now.`), and for identify `Board <id> cannot blink: it is <status>, and only a free board blinks.`, `… it does not run the idle firmware.`, `… its LED setting is none.`, each with the hint `It is in slot <slot> (hub <path>, port <n>); unplug the board you suspect there and check that this board goes offline.` Identify answers `operation_failed` with `The idle firmware refused: <reason>` or `Board <id> sent no heartbeat with identify=<state> within 5 s.`; flash-test answers `board_unavailable` with `Board <id> is a <family> board: the flash test needs an ESP board.`, and `operation_failed` with `The deep test did not run: the board ended <status> (<detail>) first.` or `Board <id> left cleaning before the flash test ended (unplugged); the test runs when it comes back.`

Known limits of the pipeline:

- Flash changed without an esptool write or erase command through the tunnel (a RAM program loaded with `load-ram`, `write-mem` or `write-reg` driving the SPI controller) is not seen and gets the partial erase (plan U15); the eFuse diff still runs.
- The healthcheck opens a free board's tty for up to 15 s each minute. A grant aborts it at once, but the abort and the close are asynchronous, so the lease's recording may find the port busy once and retry it after 1 s ([the serial logs technical document](serial-logs-technical.md)).
- A lease that starts during a probe check kills esptool before its `--after` reset, so a reset-only board can reach the agent in its ROM bootloader instead of running the previous firmware. The agent's own reset brings it out.
- The deep test writes the whole region in use in one `write-flash`; on a 16 MB table it holds the board for minutes.
- The esptool runs of a simulated board's cleanup use esptool's own timeouts, from `ESPTOOL_CFGFILE` when it is set (the end-to-end test raises them for host load), and four times each driver step's deadline in `STEP_TIMEOUTS` (not `heartbeat`, which reads the console), since every esptool command costs about 0.2 s over the RFC2217 loopback ([the simulated boards technical document](sim-boards-technical.md)).

## Tests

| Test | What it covers |
|---|---|
| `packages/server/test/cleanup/idle-heartbeat.test.ts` | `parseIdleHeartbeat`: the spec's example line (`psram=8MB`, no `sector`, no `identify`), the line the firmware prints, `psram=none`, `identify=on`, `flash=fail` with `sector=none`, a trailing `\r`, text before the marker and unknown fields, MAC case, unknown versions ignored, lines that are not heartbeats, and invalid lines: a missing required field, a duplicate field, a token without `=`, and invalid MAC, uptime, flash, PSRAM, sector, identify and chip values. |
| `firmware/idle/test/qemu_smoke.py` | Run by `build.sh` in the ESP-IDF container. Boots each image in Espressif's QEMU (esp32, esp32c3 and esp32s3; esp32c6 is skipped because QEMU does not emulate it) from a 4 MB flash, with 4 MB of PSRAM on esp32 and 8 MB octal on esp32s3, and on UART0 checks: a heartbeat within 15 s with the right `chip`, `flash=ok`, a sector, the expected `psram` and `identify=off`; `uptime` counting up; `ping`; the error answers for unknown commands, bad seconds, `led=none`, a bad `led=` value, UART0, USB, flash and input-only pins, a bad `identify` form and a long line; `identify on 3 led=gpio:4` reporting `identify=on` and then `off` after 3 s; `identify on` with `led=auto`, then a second `identify on` that replaces the running blink, and `identify off` with a tab as the separator; and, except on esp32, `ws2812:<n>` twice in a row. |

Not covered on the server: the healthcheck's timer, the pipeline against a real esptool and a real board, the idle console's released lines and the second `identify` command on a real board that restarts when its port opens (run by hand on the ESP32-S3 clone of #86, [the hardware checklist](../guides/hardware-checklist.md#a-board-that-holds-en-low-while-rts-is-asserted-2026-12-03)), and the simulated-board cleanup, which only the end-to-end suite runs ([the simulated boards technical document](sim-boards-technical.md#end-to-end-test)): `test/e2e/cleanup.test.ts` the full erase after a tunnel write, and `test/e2e/acquire-flash-capture.test.ts` the partial erase after a server-side flash.

The pipeline ran on a Raspberry Pi 4 with esptool 5.7.0 on an esp32 (LOLIN32, CH340), an esp32c3 and an esp32c6 (USB-Serial/JTAG only) ([the checklist](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7312770931), [part 2](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7315537498)). After a lease each board went `cleaning`, then `free` with the idle heartbeat on its port, in 19.5 to 23 s on the esp32 and 6.7 to 9 s on the native-USB boards; the esp32c6, polled every 0.25 s, showed no `offline` in between. A partial erase removed an app's NVS data, an agent's flash through the tunnel led to `erase-flash`, the healthcheck flashed boards running other firmware, a lease granted while the healthcheck held the port recorded at once, `flash-test` passed (107 s on the esp32, 21 s on the others), a restart during a cleanup ran it again to `free` (on the esp32 after about 2.4 s `offline` and one `fingerprint failed: … has no interface present`, #61), and a board held in reset became `unreachable` and came back with `retry`. A free esp32 whose cleanup was "reset only" was probed with `flash-id` every 10 minutes, which reset it each time, and it stayed `free`. Once, a minute after one of those probes, another `flash-id` ran that the healthcheck could not have started, since it probes a board at most every 10 minutes; the kernel logged no USB event, and the log had another `board <id>: uart interface in slot 1-1.2.1:1 on /dev/ttyUSB0` line, which the registry writes only when it attaches a board that was absent or whose interface changed ([part 3](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7320793741)). About 30 leases on the esp32 and the esp32c6 tainted no board ([U15 part 1](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7312770931)). The `psram` tag and a 16 MB board came later, with an esp32s3 whose leases each ended with a full cleanup ([the hardware checklist](../guides/hardware-checklist.md#m1-2026-12-02)). On that esp32s3, with 16 MB of flash and 8 MB of PSRAM on a CH343, a cleanup after a lease with nothing flashed (a partial erase of 2 ranges, 651264 bytes in use) took 19.1 s and one after a flash through the tunnel (`erase-flash` of all 16 MB) 21.3 s, and `flash-test` passed in 103 s ([part 5](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7355350594)). Not run there: a 1200 baud touch before a tunnel flash. Burning an eFuse to see the diff is left out on purpose, since it spoils a board.

Not covered by the firmware tests: esp32c6 and USB-Serial/JTAG (no emulation), whether the pins actually blink (QEMU does not show pin levels), RMT on esp32, a failing flash sector, the sector rotating across reboots, and the plan's esp32sim scenario (`identify on 5` toggling the configured GPIO), which needs the esp32sim transport of plan U36. On the Raspberry Pi the cleanup flashed the images on an esp32, an esp32c3 and an esp32c6: each sent its heartbeat with `flash=ok` and `psram=none`, on UART0 (esp32) and on USB-Serial/JTAG (esp32c3, esp32c6). `identify` blinked the WS2812 on GPIO8 of the esp32c6 with `led=auto`, and the LED of the esp32, a LOLIN32, with `led=gpio:22` ([the user document](cleanup-user.md#finding-a-board)); on the esp32c3, a board with a plain blue LED on GPIO8, `led=auto` blinked that LED and left it dark when the blink ended. Through the port without a reset, on the esp32 (UART0) and the esp32c3 (USB-Serial/JTAG only): `ping` answered `OK` within 0.1 s, and three resets each moved the self-test to the next sector, always with `flash=ok`. On the esp32c3, `identify on 20` turned the heartbeat to `identify=on` from the next second and back to `identify=off` 20 s later; `identify on 5` followed at once by `identify on 30` kept `identify=on` past the first one's 5 s until `identify off` ended it; and esptool connected through the same USB-Serial/JTAG port after the firmware ran. On the esp32, `identify on 5 led=gpio:22` and `identify off` answered `OK` and switched the heartbeat the same way ([the checklist](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7320793741), [the replacement](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7324856953)). On the esp32c6's USB-Serial/JTAG, `ping` and `identify on 5` answered `OK` and the heartbeat switched to `identify=on`; once, in the first run right after the server stopped, the first `ping` got no answer and the next command `ERR command`, which ten more runs did not repeat. TODO(owner): find out whether bytes lost when the port opened, or left in the firmware's line buffer, caused it, since `identify` after the server lets go of the port is the usual path (tracked in #47). Three resets of the esp32c6 moved the self-test to the next sector each time. An esp32s3 with 16 MB of flash and 8 MB of PSRAM, on a CH343, sent `psram=8MB` and `flash=ok` after the idle flash and got the tag `psram`, and `ping` and `identify` answered `OK` on the esp32c3 and esp32c6 again in the M1 run of [the hardware checklist](../guides/hardware-checklist.md#m1-2026-12-02). On that esp32s3, `ping` answered `OK` and five resets moved the self-test from sector 8 to 13, one sector each, with `flash=ok`; on an esp32s3 board sold as N16R8 whose chip reports no embedded PSRAM, the octal probe failed and the heartbeat said `psram=none`. On that second board, a clone, `led=auto` blinked nothing: its RGB LED is wired to neither GPIO48 nor GPIO38, and its plain LED is on GPIO34, which `led=gpio:34` blinked ([part 5](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7355350594)). No esp32c3-DevKitM-1 was available for its WS2812 ([the decision](../decisions/firmware.md#m1-closes-without-a-ws2812-on-an-esp32c3)). On the esp32 (LOLIN32), `identify on 10 led=ws2812:4` on a pin with nothing attached answered `OK`, and after `identify off` and after a 3 s blink that ended by itself the heartbeat went on every second with `identify=off`, so `rmt_disable` on esp32 does not hang; no WS2812 was attached to see it light.

## See also

- [The heartbeat specification](../idle-heartbeat-v1.md)
- [Firmware decisions](../decisions/firmware.md)
- [The cleanup user document](cleanup-user.md)
- [The leases technical document](leases-technical.md), for the cleanup seam the pipeline fills
- `firmware/idle/README.md`
- The CI job `firmware` in [the development guide](../guides/development.md#ci)

The heartbeat reads the six-byte factory address with `esp_read_mac(mac, ESP_MAC_EFUSE_FACTORY)`. On ESP32-C6 the separate IEEE 802.15.4 address is eight bytes. Failure to read the factory address stops startup before the firmware can publish a heartbeat with an incorrect board identity.
