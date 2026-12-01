# Cleanup and idle firmware: technical

How the idle firmware in `firmware/idle/` works, how it is built and tested, and how the server reads its heartbeat (plan U14, plan R8, plan R34, plan R35). The firmware is what post-lease cleanup flashes onto an ESP board before the board returns to the pool, and its heartbeat is how cleanup and the healthcheck of free boards know the board is alive.

What exists today is the firmware, its build, and the heartbeat parser `parseIdleHeartbeat` in `packages/server/src/cleanup/idle-heartbeat.ts`. Nothing in the server calls the parser yet: the cleanup pipeline, the healthcheck of free boards and the identify route arrive with plan U15, and until then the lease engine cleans with its reset-only stand-in ([the leases technical document](leases-technical.md#data-flow)). No route or command reaches the firmware, so there is no user document yet. The wire format between the two is specified in [the heartbeat specification](../idle-heartbeat-v1.md).

## Data flow

| Path | What it holds |
|---|---|
| `firmware/idle/main/main.c` | The whole firmware: self-test, output, command readers, identify, heartbeat. |
| `firmware/idle/CMakeLists.txt`, `firmware/idle/main/CMakeLists.txt` | The ESP-IDF project `boardyard-idle` (`PROJECT_VER` `1`), built with `MINIMAL_BUILD`, so only the components `main` requires are compiled. |
| `firmware/idle/partitions.csv` | The partition table, below. |
| `firmware/idle/sdkconfig.defaults`, `firmware/idle/sdkconfig.defaults.<chip>` | The build settings for every chip and per chip, below. |
| `firmware/idle/build.sh` | Builds the images in the pinned ESP-IDF container and runs the QEMU smoke test. |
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

`parseIdleHeartbeat(line)` turns one line of serial output into an `IdleHeartbeat` or `null`, following the reader rules of [the specification](../idle-heartbeat-v1.md#heartbeat). It is pure and has no callers yet.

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

## Configuration

| Variable | Default | Read by |
|---|---|---|
| `IDF_IMAGE` | `espressif/idf:v5.5.6` | `build.sh`: the ESP-IDF container. The pin lives in `build.sh`, inside `firmware/`, so changing it changes the CI cache key ([the decision](../decisions/firmware.md#esp-idf-is-pinned-to-v556-in-buildsh)). |
| `IDF_LOCAL` | unset | `build.sh`: `1` builds with the ESP-IDF already exported in the shell (`. $IDF_PATH/export.sh`) instead of Docker. |
| `IDLE_SKIP_QEMU` | unset | `build.sh`: `1` skips the QEMU smoke test. |

The firmware itself has no settings: the LED to blink comes with each `identify on` command, from the board's LED setting on the server (plan U26).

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

## Tests

| Test | What it covers |
|---|---|
| `packages/server/test/cleanup/idle-heartbeat.test.ts` | `parseIdleHeartbeat`: the spec's example line (`psram=8MB`, no `sector`, no `identify`), the line the firmware prints, `psram=none`, `identify=on`, `flash=fail` with `sector=none`, a trailing `\r`, text before the marker and unknown fields, MAC case, unknown versions ignored, lines that are not heartbeats, and invalid lines: a missing required field, a duplicate field, a token without `=`, and invalid MAC, uptime, flash, PSRAM, sector, identify and chip values. |
| `firmware/idle/test/qemu_smoke.py` | Run by `build.sh` in the ESP-IDF container. Boots each image in Espressif's QEMU (esp32, esp32c3 and esp32s3; esp32c6 is skipped because QEMU does not emulate it) from a 4 MB flash, with 4 MB of PSRAM on esp32 and 8 MB octal on esp32s3, and on UART0 checks: a heartbeat within 15 s with the right `chip`, `flash=ok`, a sector, the expected `psram` and `identify=off`; `uptime` counting up; `ping`; the error answers for unknown commands, bad seconds, `led=none`, a bad `led=` value, UART0, USB, flash and input-only pins, a bad `identify` form and a long line; `identify on 3 led=gpio:4` reporting `identify=on` and then `off` after 3 s; `identify on` with `led=auto`, then a second `identify on` that replaces the running blink, and `identify off` with a tab as the separator; and, except on esp32, `ws2812:<n>` twice in a row. |

Not covered: esp32c6 and USB-Serial/JTAG (no emulation), whether the pins actually blink (QEMU does not show pin levels), RMT on esp32, a failing flash sector, the sector rotating across reboots, and the plan's esp32sim scenario (`identify on 5` toggling the configured GPIO), which needs the esp32sim transport of plan U36. Flashing the images on the four chips on the Raspberry Pi (the plan's verification of plan U14) has not been done yet; the checks to run are listed in issue #47, section "U14: idle firmware". TODO(owner): record their results here.

## See also

- [The heartbeat specification](../idle-heartbeat-v1.md)
- [Firmware decisions](../decisions/firmware.md)
- [The leases technical document](leases-technical.md), for the cleanup seam the pipeline of plan U15 will fill
- `firmware/idle/README.md`
- The CI job `firmware` in [the development guide](../guides/development.md#ci)

The heartbeat reads the six-byte factory address with `esp_read_mac(mac, ESP_MAC_EFUSE_FACTORY)`. On ESP32-C6 the separate IEEE 802.15.4 address is eight bytes. Failure to read the factory address stops startup before the firmware can publish a heartbeat with an incorrect board identity.
