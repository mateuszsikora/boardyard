# sysfs-rpi4-uh720-captured

Test data for the device layer (`packages/server/src/devices/`), captured on 2026-12-01 from a Raspberry Pi 4 Model B (Debian 13, kernel 6.18.50+rpt-rpi-v8) with a TP-Link UH720 in the Pi's socket 2. Nothing here is written by hand, except the USB serial numbers below.

- `sys/` was copied with `../capture-sysfs.sh` while three boards were in the hub. The ESP32-C3 reports its MAC as its USB serial, so its serial was replaced with the made-up `7C:DF:A1:00:00:03`; the Arduino's serial was replaced with `0123456789ABCDEF0123`.
- `udevadm-monitor.txt` is the output of `udevadm monitor --udev --property --subsystem-match=tty --subsystem-match=usb`, recorded on 2026-12-02 while the ESP32 went from the first socket to the fourth, fifth and sixth and back, and then the boards in the second (an ESP32-C6 on its USB-Serial/JTAG, which was not there for `sys/`), third and seventh sockets were unplugged and plugged in again, so a tty is added in each of the seven sockets. The serials are replaced as in `sys/`, and the ESP32-C6's (its MAC) with `40:4C:CA:5A:7B:2C`. It is `.txt` because `.gitignore` leaves out `*.log`.

What the capture shows:

| USB path | Device | Slot |
|---|---|---|
| `usb1`, `usb2` | the VL805's root hubs `1d6b:0002` (one port) and `1d6b:0003` (four ports); `usb1-port1` and `usb2-port1` are each other's `peer`, the only `peer` link in the tree; every `connect_type` is `unknown` | none |
| `1-1` | the Pi's own hub, VIA `2109:3431`, behind `usb1-port1` | none: a hub of the host |
| `1-1.2`, `1-1.2.1` | UH720, USB2 halves, `0bda:5411`, without `peer` links | `1-1.2:2..4`, `1-1.2.1:1..4` |
| `2-2`, `2-2.1` | UH720, USB3 halves, `0bda:0411`, without `peer` links | none: skipped, no trusted twin |
| `1-1.2.1.1` | an ESP32 (LOLIN32) on its CH340 `1a86:7523`, no USB serial, `ttyUSB0` (`ch341`) | `1-1.2.1:1` |
| `1-1.2.1.3` | an ESP32-C3 on its USB-Serial/JTAG `303a:1001`, `ttyACM0` (`cdc_acm`) | `1-1.2.1:3` |
| `1-1.2.4` | an Arduino Uno R3 `2341:0043`, `ttyACM1` (`cdc_acm`) | `1-1.2:4` |

The sockets from left to right are `1-1.2.1:1` to `1-1.2.1:4`, then `1-1.2:2` to `1-1.2:4`; the boards were in the first, third and seventh.
