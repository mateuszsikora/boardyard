# sysfs-uh720

Test data for the device layer (`packages/server/src/devices/`): a sysfs tree with a TP-Link UH720 and a hotplug event log.

- `sys/` is what `readSysfs` reads: `bus/usb/devices/*` and `class/tty/*` as relative symlinks into `devices/`, with the attribute files the reader uses (`idVendor`, `idProduct`, `bDeviceClass`, `speed`, `busnum`, `devnum`, `serial`, `product`, `manufacturer`, `bInterfaceNumber`), the hub ports (`<hub>-port<N>`) with their `peer` links and `connect_type` (`hotplug` everywhere), and the interfaces' `driver` links.
- `udevadm-monitor.txt` (not `.log`, which `.gitignore` leaves out) is the output of `udevadm monitor --udev --property --subsystem-match=tty --subsystem-match=usb` while the CP2102 board in `1-2.1.3` is unplugged and plugged back.

The tree holds:

| USB path | Device | Slot |
|---|---|---|
| `usb1`, `usb2` | xHCI root hubs `1d6b:0002` (480 Mbit/s) and `1d6b:0003` (5000 Mbit/s), ports 1 to 4 linked as twins, as on an x86 host with ACPI | none: root hubs have no slots |
| `1-2`, `1-2.1` | UH720, USB2 halves of its two Realtek controllers, `0bda:5411`; `1-2.1` is in port 1 of `1-2` | `1-2:2..4`, `1-2.1:1..4` |
| `2-2`, `2-2.1` | the USB3 halves, `0bda:0411`, every port linked to the same port of the USB2 half | named after the USB2 half |
| `1-1` | SanDisk USB stick `0781:5567`, no tty | none |
| `1-3` | FTDI adapter `0403:6001`, `ttyUSB1`, in a root port | none: not in a hub |
| `1-2.1.3` | CP2102 `10c4:ea60`, serial `0001`, `ttyUSB0` (`cp210x`) | `1-2.1:3` |
| `1-2.2` | ESP32-S3 USB-Serial/JTAG `303a:1001`, serial `F4:12:FA:C0:FF:EE`, `ttyACM0` (`cdc_acm`) | `1-2:2` |
| `1-2.3` | the same S3's CH343 UART bridge `1a86:55d3`, `ttyACM1` (`cdc_acm`) | `1-2:3` |

Two non-USB ttys (`tty0`, `ttyS0`) check that the reader skips them.

Both files are written by hand after the kernel's layout and the spec's UH720 port map (`docs/spec.md`, "Hardware and environment"). The hub tree, its `peer` links and its slots match a real capture from a Linux laptop in `../sysfs-uh720-captured/`; this tree stays for the devices that capture lacks (the two-connector ESP32-S3, the adapter in a root port, a USB3-side device). TODO(owner): capture the RPi with the UH720 as well: run `../capture-sysfs.sh <dir>/sys` on the host with boards plugged in, and `udevadm monitor --udev --property --subsystem-match=tty --subsystem-match=usb > udevadm-monitor.txt` while you unplug and replug one. The tests in `packages/server/test/devices/` name the USB paths and slots they expect, so a capture with another layout (the UH720 behind the Raspberry Pi 4's own hub, which `topology.test.ts` already models on `FakeDeviceSource`) needs their expectations changed too. Tracked in #47.
