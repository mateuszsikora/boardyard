# Firmware decisions

Decisions taken while building the idle firmware in `firmware/idle/` (plan U14). How it works is in [the cleanup technical document](../features/cleanup-technical.md), and its line protocol in [the heartbeat specification](../idle-heartbeat-v1.md).

## ESP-IDF is pinned to v5.5.6 in build.sh

Status: decided

The images are built in the official container `espressif/idf:v5.5.6`, the latest release of the v5.5 line. The firmware was written and tested against it: the console behaviour plan U14 asks to confirm (the secondary USB-Serial/JTAG console is output only) was checked in its Kconfig, and the QEMU smoke test runs on its QEMU. Nothing in the firmware needs a newer API.

The pin is the default of `IDF_IMAGE` in `firmware/idle/build.sh`, not a value in the workflow. The CI cache key is a hash of `firmware/`, so a new ESP-IDF version changes the key and rebuilds the images; a version in `ci.yml` would leave the cached images of the old version in place.

**Rejected:** ESP-IDF v6.1, the newest release, because v6 removes and moves APIs and the firmware gains nothing from it; moving is a change of its own, tested on the four chips. **Rejected:** the `latest` or `release-v5.5` tags, because they move, and the same source would then give different images.

## UART0 stays the console, and commands are read through both drivers

Status: decided

UART0 is the primary console and USB-Serial/JTAG its secondary output (the ESP-IDF default), so boot logs and panic output reach boards that only have native USB. Because the secondary console cannot read, the firmware installs the UART and USB-Serial/JTAG drivers, reads commands from both in a task each, and writes the heartbeat to both. stdout is moved onto the drivers too (`uart_vfs_dev_use_driver`, `usb_serial_jtag_vfs_use_driver`), so the console and the firmware never write the same hardware FIFO from two places.

**Rejected:** USB-Serial/JTAG as the primary console, because boards wired through a UART bridge would then have no console input. **Rejected:** no secondary console, because a panic on a board with only native USB would print nowhere the farm can read.

## The image is one merged file per chip, flashed at 0x0

Status: decided

`build.sh` merges the bootloader, partition table and app of each chip into `boardyard-idle-<chip>.bin` with `esptool merge_bin`. Cleanup (plan U15) and the Docker image (plan U20) then handle one file per chip at one offset, without knowing that the bootloader sits at 0x1000 on esp32 and at 0x0 on the other three. The merged file also fills the gap after the partition table with `0xFF`, so every idle flash leaves a blank NVS; the boot counter copes with that by starting at a random value.

**Rejected:** shipping the three parts with `flasher_args.json`, because every consumer would have to read offsets the build already knows.

## esp32s3 images probe octal PSRAM only

Status: decided

ESP-IDF picks quad or octal PSRAM for esp32s3 at build time (`CONFIG_SPIRAM_MODE_OCT` or `CONFIG_SPIRAM_MODE_QUAD`), with no detection at run time. The image uses octal, the PSRAM of N8R8 and N16R8 modules. Boards with quad PSRAM (N8R2) report `psram=none`, and their `psram` tag has to be set by hand.

**Rejected:** a second esp32s3 image for quad PSRAM, because cleanup would then need to know which image a board takes before it has run either. **Rejected:** reading the PSRAM size from eFuse (`PSRAM_CAP`) when the octal probe fails, because it reports what the chip was sold with, not PSRAM that was found and tested, and cannot tell a quad part from a failed octal one.

## A QEMU smoke test runs after every firmware build

Status: decided

Plan U14 places the firmware's integration test in esp32sim, which arrives with plan U36. Until then, `firmware/idle/test/qemu_smoke.py` boots the images in the QEMU that ships in the ESP-IDF container and checks the heartbeat and every command on UART0 for esp32, esp32c3 and esp32s3. It needs nothing beyond the container, and while the firmware was written it caught what a build alone would not: a blocking RMT queue that froze the heartbeat, and the failed partition lookup on an esp32s3 with more PSRAM than it can map.

**Rejected:** testing the firmware only on hardware, because CI cannot reach the boards and a broken image would only show up after cleanup flashed it.

## M1 closes without a WS2812 on an esp32c3

Status: decided (#22)

Plan U21 asks the M1 hardware checklist to see `identify` with `led=auto` blink both a WS2812 on GPIO8 of an ESP32-C3-DevKitM-1 and the plain LED on GPIO8 of an ESP32-C3 SuperMini. The farm has no DevKitM-1, and the owner has none. The plain LED on GPIO8 of an esp32c3 blinked and was dark afterwards ([the hardware checklist](../guides/hardware-checklist.md#m1-2026-12-02)), and the WS2812 on GPIO8 of an esp32c6 DevKitC-1 blinked in #47. `led=auto` is the same GPIO8 mode on esp32c3 and esp32c6 ([the heartbeat](../idle-heartbeat-v1.md)), so the WS2812 waveform on GPIO8 has been seen; what stays unseen is that waveform from the esp32c3's own RMT. M1 is closed without it, and the check stays in the checklist for a run on a farm that has such a board.

**Rejected:** keeping M1 open until a DevKitM-1 is bought, because the one remaining difference is the chip's RMT peripheral, which `identify` on the esp32c3 already drives for the plain LED.
