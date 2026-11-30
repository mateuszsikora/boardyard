# Board and device decisions

Decisions taken while building the device layer in `packages/server/src/devices/` (plan U5) and the drivers and board registry in `packages/server/src/drivers/` and `packages/server/src/boards/` (plan U6): which ports are slots, which kernel links pair the halves of a USB3 hub, how hotplug events are read, what the hub record means, and how devices become boards. How it works is in [the boards technical document](../features/boards-technical.md).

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

## Until the esp driver, every tty is a generic-serial board

Status: decided

Plan U6 builds the driver contract, the board registry and the generic-serial driver; the esp driver is plan U7. The registry runs in `boardyard serve` from plan U6 on, with generic-serial as its only driver, so every tty in a slot becomes an `unidentified` board `serial-<6 hex>` that only generic-serial selectors get. Plan U6's verification asks for `GET /boards` to list the plugged boards on the RPi, and the identity rules (slots, weak and strong fingerprints, removal, `offline`) already hold for these boards. The ESP paths (probe, MAC fingerprints, the eFuse baseline, native USB) run in the tests with the fake driver, which matches what the esp driver will. When plan U7 adds the esp driver, an ESP board that was a generic-serial board gets a new board (a MAC fingerprint, `<chip>-<6 hex>`), and the generic-serial board stays `offline`, because board rows are never deleted. Nothing is lost with it: tags and notes can be set only from the UI (plan U26, M2), and M1 is not deployed, so these rows carry no settings and no real lease history.

**Rejected:** starting the registry in `boardyard serve` only with plan U7, because the board list would stay built from rows nothing writes, and the registry would first meet real hotplug timing together with esptool. **Rejected:** offering the fake driver in production, because its answers are scripted.

## A USB serial identifies a board only when it is unique

Status: decided

A generic-serial board is fingerprinted by its USB descriptors alone, since its driver identifies nothing. Its USB serial is its fingerprint (`usb-serial`, `<vid>:<pid>:<serial>`, roaming across slots) only when the serial can tell it from others: at least 4 characters, not one character repeated (`0000`, `FFFFFFFF`), and not a known shared value (`0001`, which most CP2102 report, and runs of digits such as `1234567890`). Otherwise the fingerprint is the slot with the VID/PID (`slot`, `<slot>:<vid>:<pid>`), so two CH340 boards without a serial in two slots are two boards and one moved to another slot is a new board (plan KTD4). The VID/PID is part of it so a different adapter plugged into the slot is a different board. A second serial interface of one USB device (a CP2105's two UARTs) appends its interface number, so each is a board.

**Rejected:** the USB serial whenever there is one, because `0001` on every CP2102 would make all of them one board. **Rejected:** detecting non-unique serials by seeing two devices with one serial at the same time, because a junk serial is usually seen on one board at a time, and the next board with it would take over the first one's ID, tags and history.

## A tainted board stays tainted while it is unplugged

Status: decided

A board whose last interface goes away becomes `offline`, and comes back `free` (or `unidentified`, or `leased` for a hold). A `tainted` board stays `tainted` instead: its eFuses changed after a lease, only the owner can put it back (plan U15, rebaseline), and the status is the only place the taint is kept. Unplugging it and plugging it back must not return it to the pool. An `error` board is not kept: the plan's board lifecycle retries it on a replug, and the next cleanup or healthcheck finds a fault that is still there.

**Rejected:** `offline` for every board with the taint kept in `status_detail`, because every reader of statuses (the allocator, the API, the UI) would need to look at the detail too.

## A leased board is the same board unless its descriptors prove another

Status: decided

The registry never probes a leased board, because a probe resets it (docs/spec.md, "Drivers"). So a device in the slot of a leased board, during its 10 s re-enumeration window, is that board, whatever its VID/PID or interface type (docs/spec.md, "Firmware that takes over native USB"); a board whose lease outlived its absence (a manual hold, a lease restart recovery keeps) returns to its lease when a device with its old VID/PID and USB serial appears in its slot (plan U10). The one exception is a device whose USB descriptors prove a strong fingerprint other than the board's (an Espressif USB-Serial/JTAG interface with another MAC): it is another board, and the lease ends `board_replaced`. A device that is identified as another board after a probe, in the slot of a leased board that is away, ends that lease `board_replaced` too. A manual hold never ends this way: it outlives the board's absence (plan R9), and its board may come back in another slot.

**Rejected:** probing a device that returns during a lease to check its fingerprint, because the probe resets the board under the agent's firmware. **Rejected:** ending a hold when another board takes its slot, because the owner who holds a board may have moved it to the desk and used the slot for another one.

## board.added and board.removed follow presence

Status: decided

Board rows are never deleted: a board unplugged stays as `offline` with its tags and history keyed by its fingerprint. `board.added` is emitted when a board is first written and every time an absent board gets an interface again, with the full board; `board.removed` when its last interface is gone and no re-enumeration window is open. An interface that comes and goes while the board stays present gives `board.interface_changed` instead, and a window that closes with the interface back as it was gives no event at all. So a client that keeps a list of present boards needs only the two events, and a native-USB reset during a lease shows as nothing.

**Rejected:** `board.added` only for boards never seen before, because a client would then have to read `board.status` `offline` to tell that a board left and any status after it to tell that it came back.

## A failed eFuse baseline takes the board out of the pool

Status: decided

A board first seen by a driver that reads eFuses gets its eFuse dump as its baseline before it becomes `free` (plan board lifecycle: probe ok, eFuse baseline on first sight). When that read fails or passes its deadline, the board becomes `error` with detail `efuse_baseline_failed`, because without a baseline the comparison after a lease (plan R15) cannot tell whether an agent wrote an eFuse. When the board comes back after an unplug, the read is tried again.

**Rejected:** `free` without a baseline and a baseline from the first cleanup, because a lease granted in between could write eFuses that the farm would then take as the board's normal state.

## The API shows presence and ttys from the board registry

Status: decided

`GET /boards` and lease answers take, per interface, `present` and `tty` from the board registry, which knows which devices are plugged in now, and the capabilities from the family's driver. A board counts as present while one of its interfaces is, and also during a re-enumeration window, so its `power` and status stay as they were through a native-USB reset. Route tests that build `Services` without a registry keep the earlier rule: a board that is not `offline` has every interface present, on no known tty, and capabilities from the family.

**Rejected:** storing presence and the tty in `board_interface`, because a tty name means nothing after a restart, and presence is runtime state that the first scan rebuilds.
