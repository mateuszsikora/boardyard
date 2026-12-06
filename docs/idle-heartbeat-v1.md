# Idle firmware heartbeat and commands, v1

The line protocol between the server and the idle firmware (`firmware/idle/`): the heartbeat the firmware prints every second, and the commands it answers. The firmware writes it in `firmware/idle/main/main.c`; the server reads the heartbeat with `parseIdleHeartbeat` in `packages/server/src/cleanup/idle-heartbeat.ts`. How both work is in [the cleanup technical document](features/cleanup-technical.md).

## Transport

- The firmware speaks on UART0 at 115200 baud, 8N1, and, on chips with USB-Serial/JTAG (esp32s3, esp32c3, esp32c6), on the native USB port too. Both carry the same heartbeat; a command is answered on the port it came from.
- Lines are ASCII. The firmware ends every line with `\r\n`; it accepts commands ended by `\r`, `\n` or `\r\n`.
- Other output can appear between heartbeats: the ROM and bootloader output at reset, ESP-IDF log lines during startup, and log lines of level warning or error after it. A reader takes only lines with the marker.

## Heartbeat

One line per second, the first one as soon as the startup self-test is done:

```
BOARDYARD-IDLE v1 chip=esp32c6 mac=40:4c:ca:01:02:03 uptime=12 flash=ok sector=3 psram=none identify=off
```

The line is the marker `BOARDYARD-IDLE`, the format version `v1`, and `key=value` fields separated by single spaces. The firmware writes the fields in the order of this table.

| Field | Values | Meaning |
|---|---|---|
| `chip` | `esp32`, `esp32s3`, `esp32c3`, `esp32c6` | The ESP-IDF target the image was built for. |
| `mac` | six lowercase hex pairs joined by `:` | The factory MAC from eFuse (`esp_read_mac(mac, ESP_MAC_EFUSE_FACTORY)`), the one esptool reads. |
| `uptime` | whole seconds, from `0` | Time since the firmware started. It falls back to `0` only when the board resets. The power verification reads it before and after switching the board's port off, to tell whether the board lost power ([the power technical document](features/power-technical.md#power-verification)). |
| `flash` | `ok`, `fail` | The flash self-test of this boot: erase one sector of the `selftest` partition, check that it reads `0xFF`, write a pattern, read it back. `fail` also when the partition is missing. |
| `sector` | a sector index from `0`, or `none` | The sector of the `selftest` partition that the self-test used, or `none` when there is no such partition. |
| `psram` | `<n>MB`, or `none` | The PSRAM the ESP-IDF PSRAM driver found and tested at startup, in whole MB. |
| `identify` | `on`, `off` | Whether the board is blinking for `identify` now. The first heartbeat after the blink time ends says `off`. |

Rules for readers, as `parseIdleHeartbeat` applies them:

- A line whose version is not `v1` is ignored, never read as v1. A change that existing readers would misread bumps the version and gets a new document, `idle-heartbeat-v2.md`.
- Within v1 the firmware may add fields, so a reader ignores keys it does not know. `chip`, `mac`, `uptime`, `flash` and `psram` are required. `sector` and `identify` are optional for readers, because the spec's example line has neither; the firmware always prints both.
- A field given twice, a token without `=`, or a value outside the table makes the line invalid as a whole.
- Text before the marker on the same line is ignored: a line the board was printing when it reset can run into the first heartbeat.

## Commands

Tokens are separated by spaces or tabs; commands are lowercase. A tab counts as a space; other characters outside printable ASCII are dropped. Lines longer than 128 characters are discarded and answered `ERR line too long`. An empty line, or one of spaces only, gets no answer. Every other line gets exactly one answer, `OK` or `ERR <reason>`.

| Command | Answer | Effect |
|---|---|---|
| `ping` | `OK` | None. |
| `identify on [<seconds>] [led=<led>]` | `OK` | Starts a fast blink (5 Hz: 100 ms lit, 100 ms dark) on the LED, replacing a blink already running. It stops by itself after `<seconds>`, 1 to 600, default 60. `<led>` defaults to `auto`. The two arguments may come in either order. |
| `identify off` | `OK` | Stops the blink, also when none is running. |

`<led>` says which LED to drive:

| Value | What the firmware drives |
|---|---|
| `auto` | The chip's DevKit default: on esp32s3, WS2812 data on GPIO48 and GPIO38 (DevKitC-1 v1.0 and v1.1); on esp32c3 and esp32c6, GPIO8 in a mode that blinks a WS2812 (DevKitM-1, DevKitC-1) and an active-low plain LED (C3 SuperMini) alike, by alternating a lit WS2812 frame with the line held low and a dark frame with the line held high; on esp32, a plain LED on GPIO2. |
| `none` | Nothing: the command is refused. |
| `gpio:<n>` | A plain LED on GPIO `<n>`, toggled high and low, so it blinks whether it is active-high or active-low. |
| `ws2812:<n>` | A WS2812 on GPIO `<n>`, alternating white (each channel at 0x40) and dark. |

The firmware drives a pin only while a blink runs. When it stops, the pin gets the GPIO function back with its output off and its pull-up, pull-down and input enable as they were before the blink; a WS2812 is left dark.

Errors, verbatim (`<n>` is the pin, `<chip>` the chip):

| Answer | Cause |
|---|---|
| `ERR unknown command` | The first word is not `ping` or `identify`. |
| `ERR usage: ping` | `ping` followed by anything. |
| `ERR usage: identify on [seconds] [led=auto\|none\|gpio:<n>\|ws2812:<n>] \| identify off` | Any other form of `identify`, including an argument given twice. |
| `ERR seconds must be 1 to 600` | `<seconds>` out of range. |
| `ERR led=none: this board has no LED to blink` | `led=none`. |
| `ERR led must be auto, none, gpio:<n> or ws2812:<n>` | Any other `led=` value. |
| `ERR GPIO<n> is not an output pin on <chip>` | The pin does not exist or is input-only (GPIO34 to GPIO39 on esp32). |
| `ERR GPIO<n> is reserved for flash or PSRAM` | ESP-IDF reserved the pin for the SPI flash or PSRAM before the firmware's own code started. A pin the blink itself is driving is not refused, so `identify on` can replace a running blink on the same pin. |
| `ERR GPIO<n> is UART0` | The UART0 TX or RX pin: GPIO1 and GPIO3 on esp32, GPIO43 and GPIO44 on esp32s3, GPIO21 and GPIO20 on esp32c3, GPIO16 and GPIO17 on esp32c6. |
| `ERR GPIO<n> is USB` | The USB D− or D+ pin: GPIO19 and GPIO20 on esp32s3, GPIO18 and GPIO19 on esp32c3, GPIO12 and GPIO13 on esp32c6. |
| `ERR cannot drive GPIO<n>: <ESP-IDF error>` | The GPIO or RMT driver refused the pin; `<ESP-IDF error>` is the name `esp_err_to_name` gives, such as `ESP_ERR_NOT_FOUND`. |
| `ERR line too long` | More than 128 characters before the end of the line. |

The state of a blink is read from the heartbeat's `identify` field, not from the answer.
