# Board and device decisions

Decisions taken while building the device layer in `packages/server/src/devices/` (plan U5): which ports are slots, which kernel links pair the halves of a USB3 hub, how hotplug events are read, and what the hub record means. How it works is in [the boards technical document](../features/boards-technical.md).

## The host's own sockets are not slots

Status: decided

A slot is a port of a hub that belongs to the farm, not to the computer. A serial device plugged straight into a socket of the computer is logged as ignored and never becomes a board. The farm's boards sit in hubs, and a computer's own sockets also hold what is not a board: the hub itself, a USB stick, a keyboard, or a serial adapter used to reach the host's console. Treating them as slots would offer such an adapter to agents as a `generic-serial` board.

The computer's sockets are the ports of its root hubs, and the ports of a hub of the host: a USB2 hub in a root port that is `hardwired` (`connect_type`, from ACPI), or that is the only port of its root hub and is not `hotplug`. The second case is the Raspberry Pi 4, the farm's host: its USB2 root hub `usb1` has one port, with the on-board VL805 hub (`2109:3431`, USB path `1-1`) behind it, and all four sockets on the VL805; its device tree describes no ports, so `connect_type` is `unknown` or missing. A rule for root hubs alone would make all four Pi sockets slots there. A one-port root hub that says `hotplug` (a USB-C port of a laptop) is a socket, so a hub plugged into it is a farm hub.

Known limits, since no configuration says otherwise (plan R1): on a host whose only USB2 root port is a real socket and whose firmware does not describe it (a Raspberry Pi Zero 2 W, 3A+, or a CM4 on `dwc2`), the first hub plugged in is taken for the host's: its ports are not slots (`hub skipped: …, because it is a hub of the host, whose sockets are not slots`), and only the hubs behind it give slots, so a UH720 there loses the three slots of its first chip. On a host with two levels of on-board hubs (the Raspberry Pi 3B+: `0424:2514` at `1-1`, another at `1-1.1`), only the first level is the host's, and the sockets on the second become slots. Both hosts are outside the spec's hardware (a Raspberry Pi 4).

`SlotIdSchema` in `@boardyard/shared` still accepts `usb<bus>:<port>`, because the shared contract was written before this was decided and a response schema that accepts more costs nothing. TODO(owner): confirm on the RPi that `/sys/bus/usb/devices/usb1/1-0:1.0/usb1-port1/connect_type` is not `hotplug`, and that a serial adapter in a Pi socket is logged as `device ignored: …, because it is in a socket of the host`. Tracked in #47.

**Rejected:** root ports as slots named `usb<bus>:<port>`, because a computer's own sockets would then be offered as farm boards, and plan U5's own test scenario has a device on the RPi's own port ignored. **Rejected:** root hub ports alone, because on the Raspberry Pi 4 they protect nothing. **Rejected:** a list of on-board hubs by VID/PID (VL805, the Pi 3's LAN9514), because it needs an entry per host model and still fails on the next one. **Rejected:** a list of hubs to use, because detection must need no configuration (plan R1).

## A USB3 port takes the name of its USB2 twin only through a trusted link

Status: decided

A USB 3 hub is two hubs to the kernel, a USB2 half and a USB3 half, and every physical socket has a port on each. Boards are USB 1.1 or 2.0 devices, so the slot is the USB2 port, and the USB3 port is recorded as the slot's `usb3_twin` for uhubctl. A port of a USB3 hub is never a slot of its own.

The kernel links ports with the `peer` symlink in sysfs (`/sys/bus/usb/devices/1-2/1-2:1.0/1-2-port3/peer`), but only root hub ports are paired from platform data (ACPI on x86) or by port number. Any other hub's ports are paired by inheritance: the kernel takes the peer of the port the hub hangs from and pairs with the hub behind that peer (`find_and_link_peer` in `drivers/usb/core/port.c`). The link is therefore right only when both halves hang from ports that are twins themselves. On a Raspberry Pi 4 it is not: with the UH720 in socket 2 there is no link (`usb1` has one port, so `usb2-port2` has no peer), and in socket 1 the kernel links the UH720's first USB3 chip to the VL805 and its second USB3 chip to its first USB2 chip. The root link `usb2-port1` ↔ `usb1-port1` is itself wrong there: `usb1-port1` leads to the VL805, not to a socket, so trust cannot start at it, or a hub on VIA chips (vendor `2109`, like the VL805) would pass the vendor check and get twins from another chip. The device layer trusts a link between two root hubs unless the USB2 port leads to a hub of the host, and a link between two other hubs only when the USB2 side is not SuperSpeed, both have the same vendor ID, and the ports they hang from are trusted twins. A slot without a trusted twin has `usb3_twin` null, and a USB3 hub none of whose ports has one is logged as skipped. On the Raspberry Pi 4 the UH720 thus has its seven slots and no USB3 twins, which v1 does not need (plan KTD14: no uhubctl before 1.0).

**Rejected:** taking every `peer` link as the kernel's truth, because the inherited links pair different physical hubs and a wrong pairing would later switch the power of another socket. **Rejected:** pairing the halves by their position in the tree (`2-2.1` with `1-2.1` because the port numbers match), for the same reason. **Rejected:** showing a USB3 port without a twin as a slot, because no board can appear there, and slot rows are never deleted. **Rejected:** pairing by the Container ID in the hubs' BOS descriptors, as uhubctl does, for now: it would pair the UH720 on the Pi, but needs the binary `descriptors` file parsed, and nothing in v1 uses the USB3 twin. It is the way to go when the uhubctl backend (plan U29) needs twins on the Pi.

## Hotplug events trigger a sysfs scan

Status: decided

`udevadm monitor` reports each plug-in as several events (the USB device, each interface, the tty, the driver bind), and a remove event may lack the properties the add event had. Instead of building device state from those events, each event asks for a full scan of sysfs 100 ms later, and the scan is compared with the previous one. The startup scan, the periodic scan for missed events (plan KTD5) and a hotplug event then run the same code and end in the same state, and the events that leave the source are computed from two consistent snapshots. A scan reads a few hundred small files, which takes milliseconds on the RPi.

A device's key includes its USB device number, which the kernel changes on every enumeration, so a native-USB board that resets between two scans is still reported as removed and added.

**Rejected:** applying each udev event to an in-memory model, because ordering between the `usb` and `tty` subsystems, missing properties on remove, and the reconciliation with the periodic scan would be a second code path with its own bugs. **Rejected:** the `udev` and `usb` npm packages, for the reasons plan KTD5 gives.

## A different hub at a recorded path starts its slots' power over

Status: decided

The `hub` table is keyed by USB path and holds the hub's VID/PID. When a hub with another VID/PID appears at a recorded path, the row takes the new identity and `first_seen_at`, and the slots of that hub start over as new slots do (plan U16): `power_backend` `none`, `power_verdict` `unverified` with no date, `power_state` `unknown`. All three are facts about one hub. A power verdict is (docs/spec.md, "Automatic power verification": a different hub at this place in the USB tree reruns the test), and keeping it would let a hub that cannot cut VBUS inherit `per-port` from one that could. The backend says what the hub can do, and a stored `off` state restored after a restart (plan R7) would leave a port of the new hub switched off. The server logs a warning, because the change can also mean the hubs were plugged into each other's sockets.

**Rejected:** keeping one hub row per identity, because slot IDs are USB paths, and two hubs with one path would need slot IDs that carry the hub identity, which the API does not have. **Rejected:** resetting the verdict only, because the backend and the stored state would still describe the old hub.

## The UH720 fixture is written by hand until it is captured on the RPi

Status: postponed

Plan U5 asks for tests built on a sysfs tree and a hotplug log captured from the RPi with the UH720. The RPi was not reachable while the unit was built, so `packages/server/test/fixtures/sysfs-uh720/` is written by hand after the kernel's layout and the spec's port map. A capture from a Linux laptop with the UH720 and one ESP32 board came later (`packages/server/test/fixtures/sysfs-uh720-captured/`): its hub tree, `peer` links and slots are those of the hand-written tree, which stays for the cases one board cannot show. What only the RPi can show (the VL805 as a hub of the host, the Pi's `peer` links) still has no capture; it is left to the hardware checklist (plan U21), and a capture with another layout changes the expected slot names in the tests.

**Rejected:** waiting for the capture before writing the device layer, because the layer's rules come from the kernel's sysfs layout, which the hand-written tree follows, and the board registry (plan U6) needs the source.
