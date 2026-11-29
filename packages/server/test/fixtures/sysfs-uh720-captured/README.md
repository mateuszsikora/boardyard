# sysfs-uh720-captured

Test data for the device layer (`packages/server/src/devices/`), captured on 2026-11-29 from a Linux laptop (Ubuntu 26.04, kernel 7.0, Intel xHCI) with a TP-Link UH720 in root port 2. Unlike `../sysfs-uh720/`, nothing here is written by hand.

- `sys/` was copied with `../capture-sysfs.sh` while an ESP32 board with a CH340 bridge (`1a86:7523`, no USB serial, `ttyUSB0`, driver `ch341`) was in the third socket from the left. The laptop's own USB devices, none of which has a tty (fingerprint sensor, webcam, card reader, Bluetooth), were deleted afterwards, because they carry serial numbers of that machine.
- `udevadm-monitor.txt` is the output of `udevadm monitor --udev --property --subsystem-match=tty --subsystem-match=usb` while the same board was plugged into each of the seven sockets in turn, from left to right, and unplugged again. It is `.txt` because `.gitignore` leaves out `*.log`.

What the capture shows:

| USB path | Device | Slot |
|---|---|---|
| `usb1`, `usb2` | Intel xHCI root hubs `1d6b:0002` (480 Mbit/s, 12 ports) and `1d6b:0003` (5000 Mbit/s, 6 ports); `usb1-port2` and `usb2-port2` are each other's `peer`, `connect_type` `hotplug` | none |
| `1-2`, `1-2.1` | UH720, USB2 halves, `0bda:5411` `4-Port USB 2.0 Hub`; each port's `peer` is the same port of `2-2` and `2-2.1`, `connect_type` `unknown` | `1-2:2..4`, `1-2.1:1..4` |
| `2-2`, `2-2.1` | UH720, USB3 halves, `0bda:0411` `4-Port USB 3.0 Hub` | named after the USB2 half |
| `1-2.1.3` | the ESP32's CH340 | `1-2.1:3` |

The sockets, from left to right on the hub, are `1-2.1:1`, `1-2.1:2`, `1-2.1:3`, `1-2.1:4`, `1-2:2`, `1-2:3`, `1-2:4`.

Directories that held no attribute the script copies (the tty directory, the driver directories) contain an empty `.keep`, because git keeps no empty directory and the links into them would dangle.
