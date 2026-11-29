# Boards and slots

The farm finds the boards plugged into its USB hubs by itself: there is nothing to configure. Each hub socket is a slot with a name taken from the USB tree, and every serial device the server sees is reported with its slot. Today the server logs what it finds and remembers the hubs and slots; the board list (`GET /api/v1/boards`) does not show the devices yet.

## Slots

A slot is a socket of a USB hub, named `<hub>:<port>`: `1-2.1:3` is port 3 of the hub at USB path `1-2.1`. The name comes from where the hub is plugged in, so it stays the same across restarts as long as the hubs stay in the same sockets.

- A socket of the computer itself is not a slot. That includes the sockets behind a hub chip on the computer's board, such as the four sockets of a Raspberry Pi 4. A serial adapter plugged in there is logged as ignored and is not a farm board. On a computer with a single USB socket (a Raspberry Pi Zero 2 W or 3A+), the first hub plugged in is taken for part of the computer and logged as `hub skipped`: plug the boards into a hub behind it. On a Raspberry Pi 3B+ two of the Pi's own sockets count as slots.
- A port that leads to another hub is not a slot; the sockets of that hub are.
- A USB 3 hub appears to the computer as two hubs, a USB 2 half and a USB 3 half. Each socket is one slot, named after the USB 2 half. Boards are USB 2 devices and always use that half.

The TP-Link UH720 has seven sockets, and the hub is two chips, the first leading to the second through its port 1. On a Raspberry Pi 4 with the UH720 in the Pi's socket 2, the slots are `1-1.2:2`, `1-1.2:3`, `1-1.2:4` and `1-1.2.1:1` to `1-1.2.1:4`. In port 2 of a computer whose USB controller has its sockets directly, they are `1-2:2` to `1-2:4` and `1-2.1:1` to `1-2.1:4`.

Seen from the front, the UH720's sockets are, from left to right, `<hub>.1:1`, `<hub>.1:2`, `<hub>.1:3`, `<hub>.1:4`, `<hub>:2`, `<hub>:3` and `<hub>:4`, where `<hub>` is the USB path the hub is plugged into: `1-2.1:1` to `1-2.1:4`, then `1-2:2` to `1-2:4` in port 2 of a laptop. This order was checked with a board in each socket on a Linux laptop. TODO(owner): confirm the Raspberry Pi 4 names on the RPi. Tracked in #47.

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

A board with two USB connectors plugged into two sockets (an ESP32-S3 DevKitC on its UART and its native USB) shows as two devices, one in each slot. A board whose native USB resets is logged as removed and added again.

A device that is not in a slot is logged once, for example `device ignored: /dev/ttyUSB1, 0403:6001 at USB path 1-3, because it is not in a hub port`, or `… because it is in a socket of the host` in a socket of a Raspberry Pi 4. A device without a serial port (a USB stick) is not logged.

The server also logs, once, each hub it does not use for slots: the computer's own hub chip (`hub skipped: 1-1, 2109:3431, because it is a hub of the host, whose sockets are not slots` on a Raspberry Pi 4), and on some computers the USB 3 half of a hub (`hub skipped: 2-2, 0bda:0411, because it is the USB3 half of a hub whose USB2 half could not be matched, and a USB3 port alone is not a slot`). Neither changes which slots the hub's sockets are.

## Changing hubs

The server remembers each hub by where it is plugged in and its vendor and product ID. When another kind of hub takes a hub's place, it logs a warning such as `hub at 1-2 changed from 0bda:5411 to 05e3:0610; the power settings of its slots start over`.

## When boards are not detected

- On a computer that is not Linux, the server logs `WARNING: device detection is off: it reads Linux sysfs and udev, and this is darwin` (or another platform) and sees no devices.
- Without `udevadm` the server logs `WARNING: udevadm not found: hotplug events are off, and devices are found by the sysfs scan every 30 s instead`: a board then shows up within 30 seconds instead of at once.

## See also

- [Boards and slots: technical](boards-technical.md)
- [Server](server-user.md)
