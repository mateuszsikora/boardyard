# sysfs-rpi4-uh720-socket1-captured

Test data for the device layer (`packages/server/src/devices/`), captured on 2026-12-02 from the Raspberry Pi 4 of `../sysfs-rpi4-uh720-captured/` with the TP-Link UH720 moved to the Pi's socket 1, the socket whose `peer` links differ. Nothing here is written by hand, except the USB serial numbers below.

- `sys/` was copied with `../capture-sysfs.sh` while four boards were in the hub. The ESP32-C3 and the ESP32-C6 report their MACs as their USB serials, so their serials were replaced with the made-up `7C:DF:A1:00:00:03` and `40:4C:CA:5A:7B:2C`; the Arduino's serial was replaced with `0123456789ABCDEF0123`.
- There is no `udevadm-monitor.txt`: the hotplug log of `../sysfs-rpi4-uh720-captured/` covers the seven sockets.

What the capture shows:

| USB path | Device | Slot |
|---|---|---|
| `usb1`, `usb2` | the VL805's root hubs `1d6b:0002` (one port) and `1d6b:0003` (four ports); `usb1-port1` and `usb2-port1` are each other's `peer`; every `connect_type` is `unknown` | none |
| `1-1` | the Pi's own hub, VIA `2109:3431`, behind `usb1-port1`; each of its ports has the same port of `2-1` as its `peer` | none: a hub of the host |
| `1-1.1`, `1-1.1.1` | UH720, USB2 halves, `0bda:5411`; each port of `1-1.1` has the same port of `2-1.1` as its `peer`, and `1-1.1.1` has no links | `1-1.1:2..4`, `1-1.1.1:1..4` |
| `2-1`, `2-1.1` | UH720, USB3 halves, `0bda:0411`, linked to the VL805 and to the hub's first USB2 chip: the kernel inherits the pairing from `usb1-port1`, so it crosses the chips | none: skipped, no trusted twin |
| `1-1.1.1.1` | an ESP32 (LOLIN32) on its CH340 `1a86:7523`, no USB serial, `ttyUSB0` (`ch341`) | `1-1.1.1:1` |
| `1-1.1.1.2` | an ESP32-C6 on its USB-Serial/JTAG `303a:1001`, `ttyACM1` (`cdc_acm`) | `1-1.1.1:2` |
| `1-1.1.1.3` | an ESP32-C3 on its USB-Serial/JTAG `303a:1001`, `ttyACM2` (`cdc_acm`) | `1-1.1.1:3` |
| `1-1.1.4` | an Arduino Uno R3 `2341:0043`, `ttyACM0` (`cdc_acm`) | `1-1.1:4` |

The sockets from left to right are `1-1.1.1:1` to `1-1.1.1:4`, then `1-1.1:2` to `1-1.1:4`; the boards were in the first, second, third and seventh.

Directories that held no attribute the script copies contain an empty `.keep`, because git keeps no empty directory and the links into them would dangle.
