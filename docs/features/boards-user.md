# Boards and slots

The farm finds the boards plugged into its USB hubs by itself: there is nothing to configure. Each hub socket is a slot with a name taken from the USB tree, every serial device the server sees is reported with its slot, and each becomes a board in the board list (`GET /api/v1/boards`), which keeps a board while it is unplugged.

## Slots

A slot is a socket of a USB hub, named `<hub>:<port>`: `1-2.1:3` is port 3 of the hub at USB path `1-2.1`. The name comes from where the hub is plugged in, so it stays the same across restarts as long as the hubs stay in the same sockets.

- A socket of the computer itself is not a slot. That includes the sockets behind a hub chip on the computer's board, such as the four sockets of a Raspberry Pi 4. A serial adapter plugged in there is logged as ignored and is not a farm board. On a computer with a single USB socket (a Raspberry Pi Zero 2 W or 3A+), the first hub plugged in is taken for part of the computer and logged as `hub skipped`: plug the boards into a hub behind it. On a Raspberry Pi 3B+ two of the Pi's own sockets count as slots.
- A port that leads to another hub is not a slot; the sockets of that hub are.
- A USB 3 hub appears to the computer as two hubs, a USB 2 half and a USB 3 half. Each socket is one slot, named after the USB 2 half. Boards are USB 2 devices and always use that half.

The TP-Link UH720 has seven sockets, and the hub is two chips, the first leading to the second through its port 1. On a Raspberry Pi 4 with the UH720 in the Pi's socket 2, the slots are `1-1.2:2`, `1-1.2:3`, `1-1.2:4` and `1-1.2.1:1` to `1-1.2.1:4`. In port 2 of a computer whose USB controller has its sockets directly, they are `1-2:2` to `1-2:4` and `1-2.1:1` to `1-2.1:4`.

Seen from the front, the UH720's sockets are, from left to right, `<hub>.1:1`, `<hub>.1:2`, `<hub>.1:3`, `<hub>.1:4`, `<hub>:2`, `<hub>:3` and `<hub>:4`, where `<hub>` is the USB path the hub is plugged into: `1-2.1:1` to `1-2.1:4`, then `1-2:2` to `1-2:4` in port 2 of a laptop. This order was checked with a board in each socket on a Linux laptop. On a Raspberry Pi 4 with the UH720 in its socket 2, the server logged `hub added: 1-1.2, 0bda:5411, slots 1-1.2:2, 1-1.2:3, 1-1.2:4` and `hub added: 1-1.2.1, 0bda:5411, slots 1-1.2.1:1, 1-1.2.1:2, 1-1.2.1:3, 1-1.2.1:4`, and with a board in each of the seven sockets in turn, the slots were, from left to right, `1-1.2.1:1` to `1-1.2.1:4`, then `1-1.2:2` to `1-1.2:4`. With the UH720 in the Pi's socket 1, the slots were `1-1.1.1:1` to `1-1.1.1:4` and `1-1.1:2` to `1-1.1:4`.

## Plugging and unplugging boards

The server logs a line for every hub and every serial device it finds, at startup for what is already plugged in, and within about a second when something is plugged in or out:

```text
hub added: 1-2, 0bda:5411, USB3 twin 2-2, slots 1-2:2, 1-2:3, 1-2:4
hub added: 1-2.1, 0bda:5411, USB3 twin 2-2.1, slots 1-2.1:1, 1-2.1:2, 1-2.1:3, 1-2.1:4
device added: slot 1-2.1:3, /dev/ttyUSB0, 10c4:ea60, serial 0001, uart (USB 1-2.1.3, interface 0, driver cp210x)
device removed: slot 1-2.1:3, /dev/ttyUSB0, 10c4:ea60, serial 0001, uart (USB 1-2.1.3, interface 0, driver cp210x)
```

`docker logs` shows them in the container. Each device line has the slot, the device node, the USB vendor and product ID, the USB serial number when the device has one, and the kind of interface:

| Kind | Device |
|---|---|
| `uart` | A USB-to-UART bridge (CP210x, CH340, CH343, CH9102, FTDI, PL2303, or any other `ttyUSB` device). |
| `usb-serial-jtag` | The native USB of an ESP32-S3, -C3 or -C6 (`303a:1001`). |
| `usb-cdc` | Any other USB serial device, for example firmware that brings its own USB stack. |

A board with two USB connectors plugged into two sockets (an ESP32-S3 DevKitC on its UART and its native USB) shows as two devices, one in each slot. A board whose native USB resets is logged as removed and added again. During a cleanup, and for a reset the agent's esptool asks for through the tunnel, the server waits up to 10 seconds for such a board to come back and goes on with the device it came back as (`POST /leases/<id>/reset` and flash refuse the board while it is away, with `board_busy_operation`, or `board_unavailable` while its port is not open yet): an ESP32-S3 whose firmware has its console on the native USB (`usb-cdc`, `303a:0009`) leaves the bus at each reset and often comes back as another `ttyACM`.

A device that is not in a slot is logged once, for example `device ignored: /dev/ttyUSB1, 0403:6001 at USB path 1-3, because it is not in a hub port`, or `… because it is in a socket of the host` in a socket of a Raspberry Pi 4. A device without a serial port (a USB stick) is not logged.

The server also logs, once, each hub it does not use for slots: the computer's own hub chip (`hub skipped: 1-1, 2109:3431, because it is a hub of the host, whose sockets are not slots` on a Raspberry Pi 4), and on some computers the USB 3 half of a hub (`hub skipped: 2-2, 0bda:0411, because it is the USB3 half of a hub whose USB2 half could not be matched, and a USB3 port alone is not a slot`). Neither changes which slots the hub's sockets are.

## Boards

Every serial device in a slot belongs to a board, and a board is what the farm knows it by, its fingerprint: the chip's MAC for an ESP board, or for any other device its USB serial number when that is unique. A board's ID is made from its fingerprint and its chip, for example `c6-a1b2c3` for an ESP32-C6 (`esp32`, `s3`, `c3`, `c6`) or `serial-4f09d2` for a device no driver identifies, so the same board always has the same ID.

The esp driver handles the devices an ESP board shows up as: Espressif's own USB (`303a:…`, the native USB of an ESP32-S3, -C3 or -C6) and the UART bridges of ESP DevKits, the CP2102 (`10c4:ea60`), the CH340 (`1a86:7523`), the CH9102 (`1a86:55d4`) and the CH343 (`1a86:55d3`). These bridges also sit in plain USB-serial adapters, so such an adapter is probed too: esptool resets it with DTR and RTS and finds no chip, and after the probe fails, in up to 30 seconds, it becomes a `generic-serial` board. It talks to the board with esptool, which the server needs: esptool 5 or later, with its `esptool` and `espefuse` commands on the server's `PATH` (`pip install esptool`). Every other device, for example an FTDI adapter, is a `generic-serial` board with status `unidentified`, which only `{"family": "generic-serial"}` selectors get.

Whenever the server opens an ESP board's UART bridge (a lease's recording, the idle firmware's heartbeat check), it releases DTR and RTS right after the open, because opening a port asserts both, and some boards (an ESP32-S3 clone sold as "ESP32-S3 N16R8 rev 1.1", with a CH340) hold the chip in reset while RTS is asserted. Such a board restarts once each time the server opens its UART; a DevKit does not notice. A lease that set the lines through the tunnel gets its own back instead.

A board the server saw before it had the esp driver was a `serial-…` board. When it is plugged in again, or at the first start with the esp driver, it is identified as an ESP board with a new ID, and the `serial-…` board stays in the list as `offline`, with the settings set on it.

What happens when a board is plugged in:

1. The board is identified: an ESP board by a short probe with esptool that resets it (`probing`) and reads its chip, its MAC and the size of its flash, then its eFuses are read once with espefuse, the first time the farm sees it. Boards are probed one at a time.
2. A board the farm knows comes back with its ID, its tags and its history, in any slot, because those follow the fingerprint.
3. A new board gets a new ID and becomes `free` (an ESP board) or `unidentified`.
4. A device that cannot be identified (the probe fails or takes longer than 30 seconds) becomes a `generic-serial` board, `unidentified`.

A device without a unique USB serial (most CH340 adapters have none, and many CP2102 report `0001`) cannot be told apart from another of its kind, so as a generic-serial board it is bound to its slot: two of them in two slots are two boards, and one moved to another slot is a new board with a new ID. ESP boards do not have this problem, since their MAC identifies them.

Firmware can bring its own USB stack on an ESP32-S3's native USB, as an Arduino sketch built with USB-OTG (TinyUSB, `USB CDC On Boot` enabled, the default of many Arduino S3 boards) does. Such a board shows up as a `usb-cdc` interface, even under the `303a:1001` ID of Espressif's USB-Serial/JTAG, which the server tells apart by the USB product string (the chip's own interface is `USB JTAG/serial debug unit`; an Arduino sketch names its board, `ESP32S3_DEV`). When esptool's reset does not reach such a board, the server restarts it into download mode with a 1200 baud touch, waits for it to come back on the bus as the chip's own USB interface, and runs esptool there, so its probe, its cleanup and the idle firmware need no one to press BOOT. During a lease the same holds for a reset into the firmware (`by reset`, `POST /leases/:id/reset` with `mode: "normal"`) and a flash (`by flash`), which end with the board running its firmware again. A reset into the bootloader (`by reset --bootloader`) does not touch the board, because the touch leaves the chip in download mode in a way that the lease's later resets could not undo; when the firmware does not answer esptool's reset, it fails with `operation_failed` and a hint. To reach download mode on such a board, restart the firmware there yourself (an Arduino sketch does on a 1200 baud touch through the tunnel), run esptool through the tunnel with `--before no-reset`, and end with `--after watchdog-reset` (esptool 4.9 to 4.x spells them `no_reset` and `watchdog_reset`; older versions have no watchdog reset). esptool can then end with `Invalid head of packet (0x54)` after `Hard resetting with a watchdog...`: the tunnel follows the board back to its firmware, whose output reaches esptool; the reset is done. That restart sets the chip's "force download boot" bit, and until a watchdog reset every `by reset` and `by flash` of the lease restarts the chip into download mode again. It works with firmware that restarts into download mode on a 1200 baud touch, as the Arduino cores do; a board whose firmware supports neither esptool's reset nor the touch still ends `unreachable`: hold BOOT and press reset on it, then `boardyard admin board retry <board id>` ([the cleanup user document](cleanup-user.md)).

The probe also keeps what esptool printed about the chip and its flash, which `GET /boards`, `by boards --json`, the MCP tool `list_boards` and every lease show as the board's `hardware`: the chip model and package (`ESP32-C6FH4`, `QFN32`), the silicon revision (`v0.2`), the features (`Wi-Fi 6`, `BT 5 (LE)`, `Embedded Flash 4MB`), the crystal, the MAC, the flash's JEDEC manufacturer and device IDs, size, type and voltage, the esptool version and when the server stored what the probe read. `by boards` adds the revision to the chip (`esp32c6 v0.2`). The cleanup after every lease probes the board again and refreshes it, with either cleanup setting (`full` or `reset`); a free board that the healthcheck probes rather than listens to (one with the `reset` setting, or whose chip has no idle firmware) is probed every 10 minutes, which refreshes it too. An `idle` clean that the owner asks for does not probe. A board the farm knew before `hardware` existed shows `hardware: null` until its next probe: a board on a UART bridge is probed when the server starts, while one on its native USB (USB-Serial/JTAG), which the farm recognises by the MAC in its USB serial without a probe, waits for the cleanup after its next lease, or, with the `reset` setting, for the healthcheck's probe.

An ESP32-S3 or similar DevKit plugged in through both its UART and its native USB connector is one board with two interfaces: the native one is recognised by the MAC it reports, without a second probe. `GET /boards` lists each interface with its slot, its device node (`/dev/ttyUSB0`) and whether it is present, and marks the board `recoverable` when it has a UART interface, which firmware cannot take over.

### What a reset and a power cycle are on each board

The farm resets an ESP board (a reset a lease asks for, the end of a flash) through the first of its interfaces in the order `uart`, `usb-serial-jtag`, `usb-cdc` that is present. On a UART bridge the reset pulls the chip's EN pin low, which the firmware reports as a power-on (`ESP_RST_POWERON`). Without one the reset goes through the chip's own USB. On a board whose only interface is its USB-Serial/JTAG (`usb-serial-jtag`), such as an ESP32-C3 or ESP32-C6 DevKit without a UART bridge, the firmware reports `ESP_RST_USB` (ROM reset cause 21), and the log of a flash or a normal reset holds its output from the ROM's first line on; after a reset into the bootloader, or with firmware that takes over the USB port as it starts, the start of the output can be lost ([the serial log](serial-logs-user.md)). On a board whose only interface is `usb-cdc` (an ESP32-S2 or -S3 whose firmware brings its own USB stack, without a UART bridge) the reset is esptool's RTC watchdog reset, which an Arduino sketch on the farm's ESP32-S3 reported as a power-on too (`esp_reset_reason()` 1, `ESP_RST_POWERON`), after a reset and after a flash ([the hardware checklist](../guides/hardware-checklist.md#check-of-180-2026-12-22)); a firmware's own reset reason there does not tell a farm reset from a power cycle.

A power cycle cuts the board's power only where its slot can: where the slot's `power.verdict` is `per-port` (in `GET /api/v1/slots` and Settings, not on the board; [which slots can cut power](power-user.md#which-slots-can-cut-power)), and, for a `uhubctl` slot, where the server has uhubctl to switch hub ports. The board's `capabilities.power_cycle` tells them apart: `real` on such a slot, where a cycle is a power-on; `emulated` on any other, where a cycle is the same reset as above and its answer says `emulated: true`; and `none` on a board the farm cannot reset at all (a generic-serial board on a slot that cannot cut power). One exception reads `emulated` but does not reset: a `uhubctl` slot with the verdict `per-port` on a server without uhubctl (such as a slot from a backup of another farm), where every power action, `cycle` included, is `capability_missing`. `by boards` shows it in the column `POWER` ([the CLI](cli-user.md)), and `by boards --json` and the MCP tool `list_boards` give it as `capabilities.power_cycle`, so an agent whose test needs a real power-on can choose a board with a `uart` interface or a `real` power cycle before it leases, and one whose test needs the first output after a reset a board with a `uart` interface. The request itself is in [power control](power-user.md).

The server logs each change, for example:

```text
board added: c6-1a2b3c, esp esp32c6, mac 7c:df:a1:00:00:01, uart in slot 1-2.1:3 on /dev/ttyUSB0
board c6-1a2b3c: usb-serial-jtag interface in slot 1-2:2 on /dev/ttyACM0
board removed: c6-1a2b3c from slot 1-2.1:3
```

## Board settings

Each board has settings, which the owner changes in the Settings section of the Board view of the web UI ([the web UI](web-ui-user.md#a-board)) or with `PATCH /api/v1/boards/<id>/settings` ([the API](api-user.md#boards-settings-and-holds)). An agent token can neither read nor change them; the `board.settings` event every token sees carries only the tags, the note, whether the board is `efuse_writable` and its cleanup after a lease, which `GET /boards` shows anyway.

| Setting | Default | What it does |
|---|---|---|
| Tags | none | Labels such as `psram` or `bme280@i2c`, up to 32, lowercase letters, digits and `@._:/+-`. Selectors match them (`{"tags": ["bme280@i2c"]}`, `by acquire --tag bme280@i2c`), and `GET /boards` lists them. The idle firmware's self-test adds `psram` when it finds PSRAM. |
| Note | none | Free text for people, up to 500 characters, shown in `GET /boards` as `note`. |
| Protection against permanent damage (`efuseProtection`) | on | Off makes the board expendable: it gets the `efuse_writable` capability, which only a selector with `allowEfuseWritable` matches (even one that names the board by `boardId`), images that burn eFuses may be flashed on it, and a cleanup takes the eFuses as they are after a lease as the new baseline instead of taking the board out as `tainted`. It cannot change while the board is leased and not held, by an agent or by your own ordinary lease (`409` `board_unavailable`, `The eFuse protection of board <id> cannot change during the lease of token <name>.`): the agent got the board under the protection it asked for. The same holds until the cleanup after an agent's lease has run (`The eFuse protection of board <id> cannot change until the cleanup after its last lease has run.`): for a board unplugged at the end of its lease, until it comes back and is cleaned, for a board you took with Force release and hold, until you release the hold and it is cleaned, and for a board that cleanup left `tainted`, `error` or `unreachable`, until you re-baseline or retry it (`The eFuse protection of board <id> cannot change while it is tainted after a lease.`, with what to run in the hint). Change it then, or during your own hold of a cleaned board; the web UI greys the checkbox out while the board is leased (not held). |
| Don't power off (`keepPowered`) | off | The farm never switches the board off when it is unused. Nothing switches boards off before 1.0, and no slot of the UH720 can, so this only takes effect on a hub that cuts power, once that comes. |
| Cleanup after a lease (`cleanup`) | `full` | `full` erases the flash and flashes the idle firmware; `reset` only resets the board, which is faster, but the board keeps the agent's firmware ([the cleanup user document](cleanup-user.md)). Agents see the setting as the board's `cleanup` in `GET /boards`, `by boards --json`, `list_boards` and the board of a lease, and `by boards` notes `keeps firmware` on a `reset` board. |
| Excluded from the pool (`excluded`) | no | Agents get no lease on the board: a free board becomes `disabled` at once, a leased one when its lease ends, and it stays `disabled` when it is unplugged and plugged in again or the server restarts. The Exclude from pool button and `boardyard admin board disable` set the same flag. |
| LED for identify (`led`) | `auto` | Which LED the board blinks on identify: `auto` (the DevKit's: GPIO2 on an ESP32, a WS2812 on GPIO48 and GPIO38 on an ESP32-S3, GPIO8 on an ESP32-C3 and -C6), `none` (never blink), `gpio:<n>` (a plain LED on GPIO `<n>`) or `ws2812:<n>` (a WS2812 on GPIO `<n>`). Choose `none` when the default pin drives something attached to the board: on many ESP32-C3 boards GPIO8 is also I2C SDA. |

A pin whose driving would hang the idle firmware or cut the farm's link to the board is refused, for example `led=gpio:7 is refused: GPIO7 is a flash pin on esp32: driving it would hang the idle firmware.`:

| Chip | Flash and PSRAM | USB | UART0 |
|---|---|---|---|
| ESP32 | GPIO6–11, and GPIO16–17 (the flash of an ESP32-PICO-D4, the PSRAM of a WROVER module) | none | GPIO1, GPIO3 |
| ESP32-S3 | GPIO26–32, and GPIO33–37 (octal PSRAM) | GPIO19–20 | GPIO43–44 |
| ESP32-C3 | GPIO12–17 | GPIO18–19 | GPIO20–21 |
| ESP32-C6 | GPIO24–30 | GPIO12–13 | GPIO16–17 |

The octal PSRAM pins of an ESP32-S3 are allowed once the idle firmware's self-test has shown that the board has no PSRAM (and it has no `psram` tag); GPIO16–17 of an ESP32 never are. A pin that does not exist or only reads input (GPIO34–39 on an ESP32) is refused too, and a board without the idle firmware (a generic-serial board) takes only `auto` or `none`.

Settings belong to the board, so they follow its fingerprint: a board moved to another slot keeps them. A board whose fingerprint is bound to its slot (a generic-serial device without a unique USB serial) keeps them only in that slot; moved, it is a new board with the defaults.

### Describing a board for agents

The farm reads the chip, its revision and features, the flash and the interfaces itself (`hardware` and `interfaces` in `GET /boards`), but not the dev board around the chip: an agent cannot tell a bare DevKit from a board with a display, or which of two ESP32-S3 boards has octal PSRAM, unless the tags and the note say so. Agents choose boards by tag and read the note in `by boards --json`, so describe each board there:

- Tags for what an agent selects by, in lowercase: the board's model (`waveshare-s3-touch-lcd-4b`, `lolin32`), what is on it or wired to it (`lcd`, `touch`, `camera`, `sd`, `audio-codec`, `tca9554@i2c`, `bme280@i2c`), and the PSRAM when it matters (`octal-psram`, `quad-psram`; the self-test adds `psram` by itself).
- The note for the rest, in a sentence or two: the model with its maker, the flash and PSRAM sizes, what is wired to which pins, and anything unusual, for example `ESP32-S3 board with an SPI LCD on GPIO10 to GPIO14 and a TCA9554 I/O expander on I2C (SDA GPIO8, SCL GPIO9); 16 MB flash, 8 MB octal PSRAM.`

## ESP flash images

Flash a leased board with `POST /api/v1/leases/<id>/flash` ([the API](api-user.md#flash-reset-and-the-serial-log)). Name the files of a build directory by their path inside it: a name in the upload or in `flasher_args.json` that is absolute (`/data/auth-secret`) or contains `..` is refused, so an upload can only flash its own files. Supply raw binary data for a single image and for each file listed in an ESP-IDF build. The driver rejects files whose first line has Intel HEX record framing and a valid checksum, since esptool can take addresses from those records. An image built for another chip than the board's is refused with `The build is for esp32c6, and the board is an esp32s3.`, whether it comes as a build directory, a single `.bin` or one of several files: the driver reads the chip from `flasher_args.json` and from the header of each bootloader and application. A merged image is checked by its bootloader. When the files are for different chips, the message names the one that does not fit, for example `app.bin is built for esp32s3, and the board is an esp32c6.` Other files, such as a file system or NVS data, name no chip and are written as they are.

Firmware for another chip that the board only stores, such as an ESP32-P4 board's ESP32-C6 coprocessor firmware, is accepted when the same flash writes the partition table and the file lies in one of its data partitions. A build directory has the table already. To write only that file, add the board's table: `by flash LEASE --part 0x8000=partition-table.bin --part 0x5F0000=slave_fw.bin`.

Each build part must occupy separate 4 KiB erase sectors. The last byte of every part must fit within the 32-bit flash address range even when the board’s flash size is unknown. Unless the board has `efuse_writable`, the driver rejects images with a Secure Boot v2 signature block in any of the three slots in the final 4096 bytes, including files signed without padding.

## Unplugging boards

An unplugged board stays in the board list as `offline`, with its tags, and comes back when it is plugged in again. A board that is `tainted` (its eFuses changed after a lease) stays `tainted` while it is unplugged and after it comes back, so plugging it in again does not put it back in the pool.

- Unplugging a leased board ends its lease with `board_removed`, and the board is cleaned when it comes back.
- A board on native USB can disappear and come back when its chip resets: firmware with its own USB stack does. An ESP32-C3 or -C6 on its USB-Serial/JTAG keeps its port through esptool's resets (checked on a Raspberry Pi 4). During a lease, and while the farm runs an operation on any board, the farm waits 10 seconds for a board on native USB that disappears to return in the same slot: it is then the same board, the lease goes on, and nothing is reported as removed. If it comes back with another USB ID (firmware with its own USB stack), it is still the same board and the lease's owner gets a `board.interface_changed` event.
- Firmware with its own USB stack can also take the USB port without the host noticing: the chip's old interface stays in the list, and nothing reaches the board through it. A flash, a reset or a cleanup that meets such a board resets its USB device from the host, waits for the firmware's own interface and goes on there. The server needs write access to `/dev/bus/usb` for it, which the compose file gives ([installation](../guides/install.md)).
- A different board in the slot of a leased board ends that lease with `board_replaced`.
- A board the owner holds keeps its hold while it is unplugged, raises no alarm, and returns to the hold when it is plugged back into any slot ([manual holds](leases-user.md), "Hold a board for yourself").

## Changing hubs

The server remembers each hub by where it is plugged in and its vendor and product ID. When another kind of hub takes a hub's place, it logs a warning such as `hub at 1-2 changed from 0bda:5411 to 05e3:0610; the power settings of its slots start over`.

A hub plugged into another socket of the computer is a new hub to the server, at a new path with new slot IDs (the UH720 moved from the Raspberry Pi's socket 2 to socket 1 goes from `1-1.2` and `1-1.2.1` to `1-1.1` and `1-1.1.1`). The server keeps what it recorded about the old path, but the slot list (`GET /api/v1/slots`) and the web app show only the slots of the hubs plugged in now, so the hub is not shown twice, and not the port its second chip hangs from (`1-1.1:1`), which the server may have recorded as a slot for the moment before that chip appeared. A board plugged into the moved hub is the same board when it has a MAC or a unique USB serial number; it keeps its ID and settings. A board not plugged in again stays `offline` with its last slot on the old path.

## When boards are not detected or identified

- On a computer that is not Linux, the server logs `WARNING: device detection is off: it reads Linux sysfs and udev, and this is darwin` (or another platform) and sees no devices.
- A probe that fails is logged, for example `WARNING: probe of /dev/ttyUSB0 in slot 1-2.1:3 by the esp driver failed: esptool flash-id did not finish before the deadline of probe and was stopped; its last output: …` with the last lines esptool printed before it hung, or `… failed: esptool flash-id failed: Failed to connect to Espressif device: No serial data received.` with esptool's own error, and the device is added as `generic-serial`, `unidentified`. Unplug the board and plug it in again to retry.
- Without esptool every ESP board fails its probe this way, with `… failed: esptool is not installed: the esp driver needs esptool 5 or later on PATH`, and with an older esptool `… failed: esptool 4.12.0 is too old; the esp driver needs esptool 5 or later`. Install esptool 5 (`pip install --upgrade esptool`); the running server picks it up, and the boards are identified when they are plugged in again.
- A chip whose eFuses put it in Secure Download Mode refuses esptool's probe, so it fails with `… failed: esptool flash-id failed: The 'flash-id' command is not available in Secure Download Mode.`
- An ESP8266 board (a NodeMCU or Wemos D1 mini on a CH340 or CP2102) is probed but refused, with `… failed: esptool flash-id found an esp8266; the esp driver takes ESP32 chips only, whose eFuses espefuse reads`, and becomes a `generic-serial` board: the farm cannot take the eFuse baseline that protects a board, since espefuse does not read the ESP8266.
- A board whose eFuses cannot be read the first time is `error` (`WARNING: eFuse baseline of board <id> failed: …`) and is not leased; plugging it in again retries.
- Without `udevadm` the server logs `WARNING: udevadm not found: hotplug events are off, and devices are found by the sysfs scan every 30 s instead`: a board then shows up within 30 seconds instead of at once.

## See also

- [Boards and slots: technical](boards-technical.md)
- [Power control](power-user.md)
- [Server](server-user.md)

## Simulated boards

Simulated boards appear with family `sim`, a recoverable virtual UART and the ESP capabilities. Their USB IDs and physical slot are null. See [simulated boards](sim-boards-user.md).
