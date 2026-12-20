# Board and device decisions

Decisions taken while building the device layer in `packages/server/src/devices/` (plan U5) and the drivers and board registry in `packages/server/src/drivers/` and `packages/server/src/boards/` (plan U6): which ports are slots, which kernel links pair the halves of a USB3 hub, how hotplug events are read, what the hub record means, and how devices become boards. How it works is in [the boards technical document](../features/boards-technical.md).

## The host's own sockets are not slots

Status: decided

A slot is a port of a hub that belongs to the farm, not to the computer. A serial device plugged straight into a socket of the computer is logged as ignored and never becomes a board. The farm's boards sit in hubs, and a computer's own sockets also hold what is not a board: the hub itself, a USB stick, a keyboard, or a serial adapter used to reach the host's console. Treating them as slots would offer such an adapter to agents as a `generic-serial` board.

The computer's sockets are the ports of its root hubs, and the ports of a hub of the host: a USB2 hub in a root port that is `hardwired` (`connect_type`, from ACPI), or that is the only port of its root hub and is not `hotplug`. The second case is the Raspberry Pi 4, the farm's host: its USB2 root hub `usb1` has one port, with the on-board VL805 hub (`2109:3431`, USB path `1-1`) behind it, and all four sockets on the VL805; its device tree describes no ports, so `connect_type` is `unknown` or missing. A rule for root hubs alone would make all four Pi sockets slots there. A one-port root hub that says `hotplug` (a USB-C port of a laptop) is a socket, so a hub plugged into it is a farm hub.

Known limits, since no configuration says otherwise (plan R1): on a host whose only USB2 root port is a real socket and whose firmware does not describe it (a Raspberry Pi Zero 2 W, 3A+, or a CM4 on `dwc2`), the first hub plugged in is taken for the host's: its ports are not slots (`hub skipped: …, because it is a hub of the host, whose sockets are not slots`), and only the hubs behind it give slots, so a UH720 there loses the three slots of its first chip. On a host with two levels of on-board hubs (the Raspberry Pi 3B+: `0424:2514` at `1-1`, another at `1-1.1`), only the first level is the host's, and the sockets on the second become slots. Both hosts are outside the spec's hardware (a Raspberry Pi 4).

`SlotIdSchema` in `@boardyard/shared` still accepts `usb<bus>:<port>`, because the shared contract was written before this was decided and a response schema that accepts more costs nothing. On a Raspberry Pi 4 (kernel 6.18), `/sys/bus/usb/devices/usb1/1-0:1.0/usb1-port1/connect_type` is `unknown`, not `hotplug`, and so are the four ports of the VL805 at `1-1`. An ESP32 on a CH340 plugged into a socket of the Pi itself was logged as `device ignored: /dev/ttyUSB0, 1a86:7523 at USB path 1-1.4, because it is in a socket of the host`.

**Rejected:** root ports as slots named `usb<bus>:<port>`, because a computer's own sockets would then be offered as farm boards, and plan U5's own test scenario has a device on the RPi's own port ignored. **Rejected:** root hub ports alone, because on the Raspberry Pi 4 they protect nothing. **Rejected:** a list of on-board hubs by VID/PID (VL805, the Pi 3's LAN9514), because it needs an entry per host model and still fails on the next one. **Rejected:** a list of hubs to use, because detection must need no configuration (plan R1).

## A USB3 port takes the name of its USB2 twin only through a trusted link

Status: decided

A USB 3 hub is two hubs to the kernel, a USB2 half and a USB3 half, and every physical socket has a port on each. Boards are USB 1.1 or 2.0 devices, so the slot is the USB2 port, and the USB3 port is recorded as the slot's `usb3_twin` for uhubctl. A port of a USB3 hub is never a slot of its own.

The kernel links ports with the `peer` symlink in sysfs (`/sys/bus/usb/devices/1-2/1-2:1.0/1-2-port3/peer`), but only root hub ports are paired from platform data (ACPI on x86) or by port number. Any other hub's ports are paired by inheritance: the kernel takes the peer of the port the hub hangs from and pairs with the hub behind that peer (`find_and_link_peer` in `drivers/usb/core/port.c`). The link is therefore right only when both halves hang from ports that are twins themselves. On a Raspberry Pi 4 it is not: with the UH720 in socket 2 there is no link (`usb1` has one port, so `usb2-port2` has no peer), and in socket 1 the kernel links the UH720's first USB3 chip to the VL805 and its second USB3 chip to its first USB2 chip (`packages/server/test/fixtures/sysfs-rpi4-uh720-socket1-captured/`). The root link `usb2-port1` ↔ `usb1-port1` is itself wrong there: `usb1-port1` leads to the VL805, not to a socket, so trust cannot start at it, or a hub on VIA chips (vendor `2109`, like the VL805) would pass the vendor check and get twins from another chip. The device layer trusts a link between two root hubs unless the USB2 port leads to a hub of the host, and a link between two other hubs only when the USB2 side is not SuperSpeed, both have the same vendor ID, and the ports they hang from are trusted twins. A slot without a trusted twin has `usb3_twin` null, and a USB3 hub none of whose ports has one is logged as skipped. On the Raspberry Pi 4 the UH720 thus has its seven slots and no USB3 twins, which v1 does not need (plan KTD14: no uhubctl before 1.0).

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

## The slot list shows only what is a slot now

Status: decided

Slot IDs are USB paths, so a hub plugged into another socket of the computer is a new hub to the server, with new slot IDs: the UH720 moved from the Raspberry Pi 4's socket 2 to socket 1 went from `1-1.2` and `1-1.2.1` to `1-1.1` and `1-1.1.1`. Hub and slot rows are never deleted, because boards, their interfaces and their history refer to slots, so the old paths stay recorded, and a list of every recorded slot showed the same hub twice, once with its boards and once empty with the last offline boards. The same list showed the port the UH720's second chip hangs from (`1-1.1:1`) as an empty slot, because a scan can see the first chip before the second and record that port as a slot for that moment. `GET /slots`, which the web app draws its board grid and its power settings from, now lists only the recorded slots that are slots in the device source's topology now (`BoardPresence.hasSlot`). A board last seen in a slot that is not listed shows in the web app's section for boards outside the slots shown. No farm event announces a hub, so the web app reads the slot list again when a board appears in a slot the list it holds lacks; a hub with no board in it shows or goes away there only the next time the app reads the farm again. A farm event for hubs would close that gap and is left for later, since an empty hub has nothing to lease. A slot that is not listed cannot have its power checked again either: `POST /slots/:id/power/verify` answers `not_found`. A hub that comes back at an old path gets its old slots back, with what was learnt about their power.

**Rejected:** deleting a hub's or a slot's rows when it goes away, because board interfaces and lease history refer to slots, and a hub unplugged for a moment would lose its power verdicts. **Rejected:** a `present` field on each slot for the web app to filter, because no reader of `GET /slots` needs a slot that is not there, and such a slot offered for a power check could not be tested anyway.

## Power verification runs in v1, reads the heartbeat's uptime, and tests one slot per hub

Status: decided

Plan KTD14 left the `uhubctl` backend and the power verification (plan U29) for after 1.0, because the UH720 cannot cut VBUS. The owner wants the boards view to say that a slot cannot cut power, instead of `unverified`, and only a test can say it: the hub reports per-port switching (`ppps`) and a port `off` either way. So the verification and the `uhubctl` backend it hands a per-port slot are built now; `idlePowerOff` stays after 1.0.

The signal is the uptime in the idle firmware's heartbeat ([the format](../idle-heartbeat-v1.md)), which every free ESP board with `full` cleanup already prints: read it, switch the port off for 2 s and on, read it again. A board that kept power counts on; one that lost it starts over. Checked on the Raspberry Pi 4 with the UH720 on 2026-12-06: after `uhubctl -a 0` and `-a 1` the kernel dropped and re-enumerated the device, and the uptime kept counting on a CH340 (ESP32), a CH343 (ESP32-S3) and three USB-Serial/JTAG boards (ESP32-S3, C3, C6). A second read before the switch catches a board that restarts when its port opens (#86), which would otherwise look like one that lost power; a board younger than 10 s is read again later, and young twice gives no verdict.

The same run lost a board: an ESP32 on a CH340 in `1-1.2:2` did not reconnect after its port came back on (the hub reported power without a connection) and stayed away until it was plugged in again, though its bridge never lost power. So the verifier tests one slot per hub, under the board whose USB reconnects most surely (USB-Serial/JTAG, then USB CDC, then a UART bridge), gives the hub's other slots that verdict (a hub's ports switch alike, and a different hub at the path starts over, [above](#a-different-hub-at-a-recorded-path-starts-its-slots-power-over)), and stops its own tests of a hub after a switched test without a verdict, until the hub is seen again or the server restarts. The owner's "Check again" tests the slot asked for whatever the rest of its hub says. The loss turned out to be the board's USB cable: on a new one it reconnected within half a second after the same switch ([the hardware checklist](../guides/hardware-checklist.md#check-10-and-a-ch340-boards-port-switch-2026-12-07)). The safeguards stay, since a worn cable or connector can lose a board the same way.

A hub may switch its ports together while it says otherwise, so a test cuts every board under it: a test waits while a board under the hub (sub-hubs included) is leased, cleaned, power cycled or probed, holds the hub's free boards `probing` meanwhile, and counts for `ganged` only devices that went away between the switch off and 2 s after the switch on. A hub that says itself `ganged` or `nops` is not switched and gets `none`. A switch that cannot reach a hub (uhubctl missing, no access to `/dev/bus/usb`) gives no verdict, because that is the host's problem; the server only verifies when `uhubctl -v` runs at start. The test writes the slot's state `off` before the switch, so a server that dies while the port is off switches it on at its next start.

**Rejected:** a radio beacon (a WiFi AP or BLE advertisement that disappears with power), the user's first idea and plan U29's second signal, because it needs test firmware and a free WiFi or Bluetooth adapter, while the heartbeat already answers. **Rejected:** the USB device disappearing as the signal, because the UH720 drops the data connection and keeps VBUS on, which is exactly what the test must tell apart. **Rejected:** the bootloader signal of the specification (download mode, then esptool `--before no_reset`), because it needs a reset and esptool where the heartbeat needs neither. **Rejected:** testing every slot, because each test on a hub that keeps VBUS on may lose a board until someone plugs it in again. **Rejected:** testing only when the owner asks, because the owner should not have to know that the slots need a test.

## The UH720 fixture is written by hand until it is captured on the RPi

Status: decided (#47)

Plan U5 asks for tests built on a sysfs tree and a hotplug log captured from the RPi with the UH720. The RPi was not reachable while the unit was built, so `packages/server/test/fixtures/sysfs-uh720/` is written by hand after the kernel's layout and the spec's port map. A capture from a Linux laptop with the UH720 and one ESP32 board came later (`packages/server/test/fixtures/sysfs-uh720-captured/`): its hub tree, `peer` links and slots are those of the hand-written tree, which stays for the cases one board cannot show. What only the RPi can show was captured there later (`packages/server/test/fixtures/sysfs-rpi4-uh720-captured/`): the VL805 as a hub of the host, the UH720 in the Pi's socket 2 without `peer` links, and boards in three sockets. The rest followed: a hotplug log with a tty added in each of the seven sockets (that fixture's `udevadm-monitor.txt`) and the UH720 in the Pi's socket 1 (`packages/server/test/fixtures/sysfs-rpi4-uh720-socket1-captured/`), so every Pi 4 case of plan U5 rests on a capture.

**Rejected:** waiting for the capture before writing the device layer, because the layer's rules come from the kernel's sysfs layout, which the hand-written tree follows, and the board registry (plan U6) needs the source.

## Until the esp driver, every tty is a generic-serial board

Status: superseded

Replaced by [ESP boards known from before the esp driver leave their generic-serial boards offline](#esp-boards-known-from-before-the-esp-driver-leave-their-generic-serial-boards-offline).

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

## ESP boards known from before the esp driver leave their generic-serial boards offline

Status: decided

From plan U7 on, `boardyard serve` runs the esp driver, so an ESP board is probed and becomes a board with its MAC as fingerprint and an ID `<chip>-<6 hex>`. A board the server knew while generic-serial was its only driver (plan U6) was a generic-serial board `serial-<6 hex>`: on its next plug-in, or the first scan after the upgrade, its device goes through the probe queue, the old board is the probe's candidate (`probing`), and when the probe finds the MAC, a new board is added and the old one goes back to `offline`, where it stays, since board rows are never deleted. Nothing is lost with it: tags and notes can be set only from the UI (plan U26, M2), and M1 was never deployed, so these rows carry no settings and no real lease history. The test paths of plan U6 (probe, MAC fingerprints, the eFuse baseline, native USB) ran on the fake driver, which now takes its USB IDs and its USB-Serial/JTAG fingerprint from the esp driver, so the two cannot drift apart.

**Rejected:** moving the old rows onto the ESP boards, because nothing links a `slot` or `usb-serial` fingerprint to a MAC except a probe, and the rows hold nothing worth moving. **Rejected:** offering the fake driver in production, because its answers are scripted.

## The esp driver resets boards through esptool

Status: decided

`reset` and `enterBootloader` run `esptool --before <reset into the bootloader> --after <hard-reset or no-reset> --no-stub chip-id`: esptool resets the chip into its ROM bootloader, reads the chip ID without loading its flasher stub, then resets it into its firmware with an RTS pulse (`run`) or leaves it in the bootloader (`bootloader`). esptool has no command that only resets, so a reset takes about a second and the chip passes through the bootloader once, which the firmware never sees. Going through esptool keeps every operation on one path: the port may be an `rfc2217://` URL for a simulated board (plan KTD16), which only esptool's pyserial opens; esptool already knows the reset sequences of a UART bridge and of USB-Serial/JTAG and their timings; and the port has one owner at a time, as esptool's exclusive lock needs (plan KTD6). The choices per interface are in `resetStrategy` (`usb-reset` before on USB-Serial/JTAG, so esptool does not have to recognise the port's USB ID; a watchdog reset after on `usb-cdc`, where RTS reaches no reset line).

**Rejected:** toggling DTR and RTS from the server with a serial port library, for now: it would add a native dependency before the serial layer of plan U8 exists, could not reach a simulated board's `rfc2217://` port, and would duplicate esptool's sequences. Plan U8's `SerialTransport` and plan U12's reset detection run sequences on an open port themselves; when a reset must happen while the server holds the port (a capture that starts before the reset, plan U13), that is the place to do it.

## The esp driver takes ESP32 chips only

Status: decided

esptool 5 knows the ESP8266 as well as the ESP32 family, and the boards that carry one (NodeMCU, Wemos D1 mini) sit on the CH340 and CP2102 the esp driver matches. espefuse reads the eFuses of the ESP32 family only, so an ESP8266 would pass its probe, fail its eFuse baseline, and be `error` (`efuse_baseline_failed`) on every plug-in, out of the pool for good. The probe refuses any chip whose esptool name does not start with `esp32` (`esptool flash-id found an esp8266; the esp driver takes ESP32 chips only, whose eFuses espefuse reads`), so the board registry falls back to generic-serial and the board is an `unidentified` board that generic-serial selectors still get for its serial port.

**Rejected:** taking ESP8266 boards without an eFuse baseline, because every protection after a lease (plan R15) rests on that baseline and the ESP8266 would be the one board without it; it needs its own decision, with the spec, if the farm ever wants ESP8266 boards. **Rejected:** only writing the limit down, because the board would still end in `error` with no way back.

## The esp driver takes the CH343 too

Status: decided

The spec's Drivers table listed the bridges of the esp driver as CP210x `10c4:ea60` and CH340 `1a86:7523/55d4` (`55d4` is the CH9102). Some Espressif DevKits put a CH343 (`1a86:55d3`) on their UART port (none of the boards first checked on the Raspberry Pi in #47 does: an ESP32 on a CH340, and an ESP32-C3 and an ESP32-C6 on their native USB; an ESP32-S3 added later does, and the driver probed it through the CH343, which the kernel serves with `cdc_acm` as `/dev/ttyACM…`, as a `uart` board with `recoverable: true`), and a bridge the driver does not take is never probed: a DevKit plugged in through it alone would be an `unidentified` generic-serial board that cannot be flashed or reset, and one plugged in through both connectors would be an ESP board on its native USB without `recoverable`, next to a separate generic-serial board for its UART. `ESP_USB_IDS` and the spec's table therefore include the CH343. The cost is the one the spec already accepts for the CP2102 and CH340, which also sit in plain USB-serial adapters: such an adapter is probed with esptool (DTR and RTS toggled, up to the 30 s probe deadline) before it falls back to generic-serial.

**Rejected:** keeping the spec's list, because the boards it would leave out are ESP DevKits. **Rejected:** taking every bridge `interfaceTypeOf` knows (FTDI, PL2303), because ESP boards rarely carry them and every plain adapter with one would pay for a probe.

## The esp driver needs esptool 5

Status: decided

Plan KTD6 pins esptool 5, which names commands and options with hyphens (`flash-id`, `--before default-reset`); esptool 4 knows only the underscored names and its espefuse has no `--after`, so a dump of the eFuses would leave the chip in its bootloader. Rather than keep two command syntaxes, the driver runs `esptool version` before its first run and refuses an esptool below 5 with `esptool <version> is too old; the esp driver needs esptool 5 or later`. The check is remembered only when it passes, so installing esptool on a running server needs no restart. The output parser still reads esptool 4's banner (`Chip is`, `Detecting chip type...`), which costs two patterns and keeps a minor format change from breaking probes.

**Rejected:** supporting esptool 4 by version-dependent names, because espefuse 4 cannot reset the chip after a read, and the container pins 5 anyway. **Rejected:** no version check, because esptool 4 would fail every run with a usage error that does not say what is wrong.

## An ESP board's fingerprint is its 6-byte base MAC

Status: decided

esptool prints a chip's MAC as `MAC:`, except on chips with an IEEE 802.15.4 radio (ESP32-C6, ESP32-H2), where `MAC:` is the 8-byte EUI-64 and the 6-byte MAC follows as `BASE MAC:`. The probe takes `BASE MAC` when esptool prints it, and `MAC` otherwise, because the 6-byte MAC is what the chip's USB-Serial/JTAG reports as its USB serial: a DevKit seen on UART and native USB must give one fingerprint on both, or its native interface would not be linked to the board without a probe (plan KTD4).

**Rejected:** the EUI-64, because no USB descriptor carries it.

## An eFuse dump is each eFuse's raw value

Status: decided

The board's eFuse baseline, and every dump compared with it after a lease (plan U15), is an object of each eFuse's name and its `raw_value` from `espefuse summary --format json` (`"WR_DIS": "0x00000000"`), or the JSON of its `value` for an entry without a raw value. The raw value is the bits as stored, so any write changes it, including the write and read protection bits, which are eFuses themselves (`WR_DIS`, `RD_DIS`). The rest of espefuse's entry (description, category, position, readable and writeable flags derived from those bits) is the same for every chip of a kind and would only make the stored dump ten times larger.

**Rejected:** storing espefuse's whole JSON, because a change in its descriptions between espefuse versions would look like a written eFuse. **Rejected:** `espefuse dump` (the raw blocks, or one `EFSR:` token for all of them), because a diff of blocks would not name the eFuse that changed, and the owner who rebaselines a `tainted` board needs that name.

## The esptool outputs are written from esptool's source until recorded on the RPi

Status: decided (#47)

Plan U7 asks for tests on recorded esptool outputs per chip. No board was attached while the driver was built, so `packages/server/test/fixtures/esptool/` held `flash-id` outputs of an ESP32, -S3, -C3 and -C6 written after the format strings of esptool 5.7.0, with made-up MACs; the ESP32-C6 eFuse summary is real output of `espefuse --virt`, and the signed images of `packages/server/test/fixtures/images/` are real output of `espsecure sign-data`. The ESP32, ESP32-S3, ESP32-C3, ESP32-C6 and ESP8266 outputs were later recorded on the RPi (with made-up MACs) and replaced the written ones; the real output has two lines more, `Serial port <port>:` and `Detecting chip type... <chip>`, which change nothing: the parser takes the chip from `Connected to <chip> on` first. No written `flash-id` output is left; the error outputs (a failed connection, Secure Download Mode, a port that goes away) stay written.

**Rejected:** waiting for hardware before writing the driver, because the parser follows esptool's source, which the fixtures copy, and plan U13 builds on the driver.

## Simulated and physical MAC fingerprints have separate kinds

Status: decided (#13)

An owner can give a simulated chip the MAC of the physical board whose firmware is under test. Boardyard identifies the simulator with the fingerprint kind `sim-mac` and the configured six-byte MAC. The existing unique index on kind and value then preserves a separate board ID, lease history and settings for each. Removing a definition preserves the board row, so defining the same simulated chip and MAC again restores its identity.

On a simulated UART the lease tunnel forwards modem lines to the transport's DevKit detector (KTD16). That detector drives the virtual strap and reset directly. The private RFC2217 endpoint remains available to server-side esptool operations. This keeps agent data and its reset on the same connection and avoids starting a second esptool while an agent is synchronizing with the ROM.

**Rejected:** using `mac` for both families, because registering a simulator could then collide with a physical board in the farm database.

## Flash and reset reset the board with the lines on the open port

Status: decided (#14)

`POST /leases/:id/flash` writes with `esptool write-flash --after no-reset`, reopens the board's port, and then resets the board into the new firmware with the driver's DTR/RTS sequence (`resetLines`) set on the open port; `POST /leases/:id/reset` uses the same sequences, `run` or `bootloader`. The port records throughout, so a capture that starts before the reset (plan U13) holds the ROM's first line. With esptool's own reset the chip restarts while esptool still holds the tty, and on a UART bridge the bytes it prints before the server reopens the port are lost; a simulated board's ROM output goes to the loopback connection esptool used, not to the lease's. The sequences are esptool 5's (`esptool/reset.py`), kept by the esp driver beside `resetStrategy`, so the knowledge of each interface stays in the driver as plan KTD9 wants. Only a UART bridge gets them. On USB-Serial/JTAG a chip reset can take the USB device, and the tty, away half way through the sequence, so a flash that worked would be answered as failed, and the bytes before the device is back are lost anyway; there, and on `usb-cdc`, where no line reaches a reset, the driver resets through esptool as before, and the capture starts when the port reopens. A failure of the sequence after a successful write is answered `operation_failed` with `details.written: true`, so the agent resets instead of flashing again.

This takes up what [the esptool reset decision](#the-esp-driver-resets-boards-through-esptool) left for plan U13. The driver's own `reset` and `enterBootloader` stay esptool runs for everything else (power cycles emulated by a reset, and the tunnel's recognised sequences on USB-Serial/JTAG); the tunnel's recognised sequences on a UART bridge use the open port too, see [the tunnel decision](#the-tunnel-resets-a-uart-board-with-the-lines-on-the-open-port).

**Rejected:** esptool's `--after hard-reset` and a capture that starts when the port reopens, because it misses the banner the capture is for. **Rejected:** starting the capture before the write, because the port is lent to esptool during it and records nothing.

## The tunnel resets a UART board with the lines on the open port

Status: decided (#70)

When `EspResetDetector` recognises esptool's reset or bootloader sequence on a UART bridge, the tunnel runs the driver's `resetLines` sequence on the open port (`LogicalPort.pulse`), as `POST /leases/:id/reset` does, instead of lending the port to an esptool `chip-id` run. That is what the spec asks of the tunnel ("executed locally with correct timing, like `esp_rfc2217_server`"). The esptool run held the tty for one to two seconds on a Raspberry Pi 4, during which the logical port dropped the agent's writes, so esptool's first SYNCs after its reset went nowhere, and the ROM's banner (`rst:… boot:… waiting for download`), which esptool reads to tell the boot mode, was lost between the server closing the port and reopening it. On the open port the sequence takes 150 ms, writes made meanwhile wait for it in the port's queue, and the banner reaches the agent and the session log. USB-Serial/JTAG keeps the esptool run, for the reason [the flash and reset decision](#flash-and-reset-reset-the-board-with-the-lines-on-the-open-port) gives.

A freshly reset ESP32 ROM ignores its first SYNC or two whichever way it was reset, while the esptool run had left it already synchronised; over the tunnel every missed SYNC costs esptool about half a second of pySerial's fixed waits, so esptool connected only about half a second sooner on a Raspberry Pi 4 (5.2 to 6.0 s against 5.8 to 6.3 s, #70); the gain is mostly the banner and the writes no longer dropped.

**Rejected:** keeping the esptool run, because it drops the agent's bytes and the ROM's banner for a second or more. **Rejected:** having the server send SYNCs itself after the reset, so the ROM is synchronised before the agent's first one, because its answers would reach the agent and the log as bytes the agent never asked for.

## A board on native USB that esptool's reset does not reach gets a 1200 baud touch

Status: decided (#89)

Firmware with its own USB stack decides itself whether esptool's reset reaches the chip. An Arduino-ESP32 sketch built with USB-OTG (TinyUSB, `CDCOnBoot=cdc`) on an ESP32-S3 enumerated as `303a:1001`, the USB-Serial/JTAG controller's ID, with the product `ESP32S3_DEV` and the MAC without colons as serial; the driver took it for USB-Serial/JTAG, its `usb-reset` got `No serial data received`, and the board went `unreachable` until a 1200 baud touch by hand restarted it into the ROM's download mode, where it came back as the real USB-Serial/JTAG and `esptool --before no-reset` connected at once ([#47, part 7](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7356977463)). The server now tells the two apart by the product string, which the controller in the chip always reports as `USB JTAG/serial debug unit`: a `303a:1001` device with another product is `usb-cdc`, so it gets `default-reset` (which the Arduino core implements) and the tunnel passes DTR and a 1200 baud change through to it (plan KTD9, plan U12). A device without a product string keeps its ID's type, since the controller's never lacks one. When the reset still gets no answer on `usb-cdc`, or the device goes away under esptool, the esp driver touches the port, waits for the device that takes its place in the slot, and runs esptool on it with `--before no-reset`; the board is `unreachable` only when that fails too. A device going away under esptool reaches the registry only after udev and a sysfs scan, so after a failure other than "no answer" the driver gives the registry a second to report it before it gives up; and it does not touch a board with less than 5 s left before the call's deadline, where the touch would end in a `timeout` that cleanup reports as `error` instead of `unreachable`. The waits run on the server's monotonic clock, since the Pi's wall clock jumps when NTP syncs. After the touch the run itself ends with `--after no-reset`, and a separate `esptool --after watchdog-reset --no-stub chip-id` restarts the chip: the Arduino core sets the chip's "force download boot" bit before it restarts into download mode, and on the farm esptool's RTS reset through USB-Serial/JTAG left the chip in download mode, so the idle firmware never ran; the RTC watchdog reset clears the bit, and espefuse 5.7's own watchdog reset fails. With that, the sketch's healthcheck re-flash ended `free` in 13.3 s and a full cleanup in 60 s on the Pi. A cleanup after an agent's touch through the tunnel showed one more gap: the fingerprint step reset the ROM through USB-Serial/JTAG, the sketch took the bus (on the same tty name) only after that step had returned, and the next step's espefuse talked to it as USB-Serial/JTAG, so no touch followed and the board went `unreachable`. A failed run on USB-Serial/JTAG whose device another one replaced (seen within a second) therefore starts over once on that device, with its own reset; the same cleanup then ended `free`. After a run that restarts the firmware, the driver waits for the firmware's USB device to come back before it returns, so the operation holds the board through both re-enumerations, and the registry, the healthcheck and the next cleanup step never open a port that is half gone (the gap #88 describes between cleanup steps). The board registry gives the driver `DriverTarget.current()`, the board's native interface now in the slot, for the probes and operations of boards without a lease; a leased board's re-enumerations stay with its lease (power returns and the lease's window), so its resets get no touch.

**Rejected:** `--after hard-reset` on the ROM's USB-Serial/JTAG after the touch, because it leaves the chip in download mode (see above). **Rejected:** touching first on every `usb-cdc` board, because the ROM's own USB-OTG port and firmware that implements esptool's reset answer `default-reset` without leaving the bus, while a touch costs them a re-enumeration and a wait. **Rejected:** a touch on USB-Serial/JTAG too, because the controller is in silicon and ignores the baud rate: the touch never helps it, and every failed call would wait for a re-enumeration that does not come. **Rejected:** remembering which board needed the touch, to touch it first next time, because the agent's next flash may bring firmware that answers `default-reset`, and each call recovers on its own at the cost of one failed esptool connection. **Rejected:** typing a `303a:1001` device without a product string as `usb-cdc`, because a product that could not be read says nothing, and the controller, which every ESP32-S3, -C3 and -C6 has, is far more often behind that ID than firmware reusing it.

## Driver calls on a simulated board get four times the deadline

Status: decided

A simulated board's driver calls (a lease's flash and reset, every cleanup step that runs the driver: all but the heartbeat, which reads the console and keeps its 15 s) run with `simDeadlineMs`, four times the deadline a USB board gets (`SIM_DEADLINE_FACTOR` in `packages/server/src/devices/sim/leased-boards.ts`). The deadlines were sized for esptool on a tty, where a command takes milliseconds. On a simulated board esptool goes through pyserial's RFC2217 client (plan KTD16), which renegotiates the port settings and the flow control on every change of the read timeout, polling for each reply every 50 ms, and esptool changes the timeout before and after each command: measured on the loopback, a timeout change costs about 105 ms, a command about 0.2 s, and `esptool flash-id` on an ESP32-S3 (88 commands) 28 to 34 s, against 30 s for the cleanup's fingerprint step. The `sim-e2e` job failed on that step from #56 on, and on the esp32c3 server-side flash (87 s) from #55 on. The deadlines only stop an esptool that hangs, so a longer one costs nothing on a run that works.

The cost grows with the number of esptool commands, not with the USB deadline, so a fixed factor is an approximation fitted to the steps measured: `flash-id` 28 to 34 s and `espefuse summary` 27 s on an ESP32-S3 against 30 s (both get 120 s), the esp32c3 server-side flash 67 s against 87 s (it gets 349 s). The steps with a short deadline and many commands (`efuse`, `readTable`, 30 s each) are the first that could outgrow it; a new driver step, or a step that sends more commands, needs its time on a simulated board checked against four times its deadline.

**Rejected:** raising `STEP_TIMEOUTS` and `flashTimeoutMs` for every board, because a hung esptool on a USB board would then hold the board four times as long. **Rejected:** reaching the simulator through `socket://` without RFC2217, which has no per-command cost, because esptool then cannot reset the chip with DTR/RTS (plan KTD16). **Rejected:** lowering pyserial's cost from the server, because the 50 ms polls are in the client and the server already answers within milliseconds.

## The server releases DTR and RTS after opening an ESP board's UART

Status: decided (#86)

Linux asserts DTR and RTS whenever a tty opens, and `hupcl: false` (plan KTD9) only keeps them as they are when it closes. A DevKit's auto-reset circuit, two cross-coupled transistors, leaves EN and GPIO0 high while both lines are asserted, so the server set no line after an open. An ESP32-S3 clone sold as "ESP32-S3 N16R8 rev 1.1" has a CH340 whose circuit holds EN low while RTS is asserted, whatever DTR is: through that connector the chip stayed in reset as long as the server held the port, the healthcheck heard no heartbeat, and cleanup put the board in `error`; plugged in through its native USB as well, the reset took that interface off the bus too. So the esp driver says which lines let a board run (`openLines`: both released on a UART bridge, which is "run" on every ESP auto-reset circuit), and whoever opens the port sets them right after the open: a lease's logical port, while the lease has set no lines, and the idle console of cleanup and the healthcheck. Native USB gets none: USB-Serial/JTAG takes no raw line change (plan KTD9), and on `usb-cdc` the lines belong to the firmware.

The cost is one reset per open on a board like that clone (the kernel's assert, then the release), and on a DevKit both changes reset nothing. Without the release such a board never runs at all while the server holds its port. With it, its idle firmware restarts at every heartbeat check, once a minute, and each start erases one sector of the `selftest` partition for its flash self-test: about 90 erase cycles a day per sector, so about three years to the 100,000 a NOR flash is rated for. A board that esptool left in its bootloader starts its firmware when the server opens the port again. Its native USB, when plugged in as well, leaves the bus for about 0.2 s and comes back at every open, with two `board.interface_changed` events each time ([the boards technical document](../features/boards-technical.md#the-esp-driver)). And the first command `identify` sends reaches the ROM, so the console sends a command again when a heartbeat comes 250 ms or more after it without an answer, and the healthcheck leaves a blinking board alone until its blink ends; on a DevKit the first command is answered within milliseconds, so neither costs anything there.

**Postponed:** spacing out the heartbeat checks of a board that restarts when its port opens (the server could see the ROM banner before the first heartbeat), or running the firmware's flash self-test only on the first boot after a flash, because the wear takes years to matter and either is a decision of its own.

**Rejected:** a board setting for circuits like this one, because it needs the owner to know the circuit of every board, and a wrong setting would still leave the board in `error` (plan R1: no configuration). **Rejected:** probing the circuit by watching the output under each combination of the lines, because it takes seconds per board, resets it several times, and still ends in the same release. **Rejected:** releasing the lines in `openSerialportTransport` for every tty, because the transport does not know the board, and a generic-serial board or firmware with its own USB stack may need the lines as the open leaves them.

## The esp driver reads the eFuses of a usb-cdc board without espefuse's reset

Status: decided (#88)

espefuse 5.7 closes its port in its exit handler and only then runs the `--after` reset. A hard reset reopens the port to pulse RTS, but a watchdog reset writes the chip's RTC watchdog registers through the loader, on the closed port, so `espefuse --after watchdog-reset` always ends with `PortNotOpenError` after it has written its summary. The watchdog reset is the only way out of the bootloader on `usb-cdc` (RTS reaches no reset line there), so on that interface `readEfuse` runs espefuse with `--after no-reset` and then the driver's own reset, the esptool run every other reset of the board uses. On an ESP32-S3 with its console on USB-OTG the chip stayed on the same tty through espefuse's `--before default-reset`, and the esptool reset after it restarted the app.

**Rejected:** treating espefuse's exit code 1 as a success when the summary file was written, because it would also hide a failure of the read itself and leave the chip in its bootloader. **Rejected:** `--after hard-reset` on `usb-cdc`, because RTS does not reset the chip there and it would stay in its bootloader.

## A driver operation waits for a board that is re-enumerating

Status: decided (#88)

A reset at the end of one driver call takes a native USB port off the bus: an ESP32-S3 with its console on USB-OTG leaves 0.08 to 0.27 s after esptool's watchdog reset and comes back about 0.3 s later as another `ttyACM` (esptool still holds the old one open), while esptool still runs. The server hears of it later: the Linux source waits 100 ms after a udev event and then scans sysfs, so a removal can reach the registry after esptool has exited. Cleanup holds `busy` across its steps, so the removal opens the board's 10 s re-enumeration window, but the next step's `operate` found no interface present and failed at once (`board <id> has no interface present`), and the board went `error`. `operate` now waits, within the operation's own deadline, for an interface of a board that has a window open, and runs on the tty the board came back as; without a window it fails without waiting, once the scan below has found no interface. It also scans the devices (`refresh`, the source's `scan()`) at its start, within its deadline, and at its end, while it still counts as running and for at most 2 s past the deadline (`REFRESH_TIMEOUT_MS`, so a sysfs read that hangs cannot keep the operation from ending): on the Pi a step that started before the previous reset was reported ran espefuse on the tty that had just gone, and a removal reported after the last step would have taken the board `offline`. The eFuse baseline and the tunnel's reset gain the wait too, which is what the window already promises: the board counts as present while it lasts. The lease routes (`POST /leases/:id/reset`, flash) refuse a board that is away before they reach `operate` (`board_busy_operation` while the lease is `reenumerating`, `board_unavailable` while its port is not open), and a leased board away from its lease's power slot gets no window (the power action follows its return itself, `identifyPowerInterface`), so both behave as before.

**Rejected:** holding `busy` for another 10 s after each operation instead of the scan at its end, because the kernel removes the port while esptool still runs (it waits 0.5 s after the watchdog reset), so a scan then finds it, and a board unplugged right after an operation would take 10 s to go `offline`. **Rejected:** a shorter settle in the Linux source, because the scans it saves are what keeps a plug-in to one scan, and the race would only get narrower. **Rejected:** a wait in the cleanup pipeline between its steps, because the registry already knows when the board is back and the lease routes need the same wait. **Rejected:** a fixed delay after each reset, because how long a port is away depends on the chip and the firmware, and a board that does not re-enumerate would pay for it every time.

## An LED pin is checked against the chip's pins, and PSRAM pins until a self-test shows no PSRAM

Status: decided (#27)

`PATCH /boards/:id/settings` refuses an LED setting `gpio:<n>` or `ws2812:<n>` whose pin does not exist or only reads input on the board's chip, or that drives the SPI flash, USB D− or D+, or UART0 (plan U26), with the pin lists checked against the ESP32, ESP32-S3, ESP32-C3 and ESP32-C6 datasheets. The octal PSRAM pins of an ESP32-S3 (GPIO33–37) cannot be told from the chip alone, so they are refused until the idle firmware's self-test has reported no PSRAM; a `psram` tag or a self-test that found PSRAM keeps them refused. An S3 with quad PSRAM, whose GPIO33–37 are free, is refused too. GPIO16–17 of an ESP32 are refused on every board, without that exception: a WROVER module's PSRAM uses them, and so does the in-package flash of an ESP32-PICO-D4, which has no PSRAM and whose self-test would report none. A board without the idle firmware (no ESP chip the farm knows) takes only `auto` or `none`. The idle firmware refuses such pins again at run time (docs/idle-heartbeat-v1.md), so the server's check answers early, when the owner sets the LED, instead of at the first identify.

**Rejected:** allowing the PSRAM pins until a self-test reports PSRAM, because a board identified for the first time has no self-test yet, and the owner would learn only at the first identify that the pin is the PSRAM's. **Rejected:** telling octal from quad PSRAM by the reported size, because module families of the same size use both.

## eFuse protection cannot change during an agent's lease

Status: decided (#27)

The flash route checks images against the board's eFuse protection when it flashes, and the cleanup after a lease reads it when it compares the eFuses with the baseline. Changed in the middle of a lease, it would apply to a lease granted under the other value: turned off, an agent whose selector never asked for `efuse_writable` could flash an image that burns eFuses, and the cleanup would take the burnt eFuses as the new baseline, with no `tainted` and no notification (plan R15); turned on, an agent that asked for `efuse_writable` would leave a board `tainted` for what it was allowed to do. `PATCH /boards/:id/settings` therefore refuses a change of `efuseProtection` with `board_unavailable` while the board has an active lease that is not a hold, and also while the cleanup after a lease is still due (`needs_cleanup`): a board unplugged when its lease ended is cleaned when it comes back, and a board handed over to the owner's hold by a force release is cleaned when the hold ends, and either cleanup must compare the eFuses under the protection the agent's lease had. A cleanup that ended `tainted`, `error` or `unreachable` keeps `needs_cleanup` until the owner re-baselines or retries the board, so the change waits for that too, and the refusal says which: an owner who wants to declare a tainted board expendable re-baselines it first, knowingly, instead of turning the protection off and having the next cleanup take the changed eFuses as the baseline without a word. The owner's own hold of a cleaned board may change it, since the owner then answers for what happens to the board.

**Rejected:** keeping the value in force at the grant on the lease item and having the flash route and the cleanup read that, because it needs a schema change and two readers that know about leases for a setting the owner changes rarely, and the refusal says what to do (wait until the lease has ended and the board has been cleaned).

## A board shows the hardware its probe read

Status: decided

The esp driver's probe keeps everything esptool's `flash-id` prints about the chip and its flash, and the API shows it as the board's `hardware`, in `GET /boards` and in the `board` of every lease item: the chip model, package and silicon revision, the features, the crystal, the USB mode, the base MAC and EUI-64, the flash's JEDEC IDs, size, type and voltage, the esptool version, and when the server stored what the probe read. An agent that tests firmware on the farm needs to say which silicon it tested on, and the chip family alone does not: an ESP32-C3 of revision v0.3 and one of v0.4 differ in their errata, and an `ESP32-C6FH4` has flash in its package where an `ESP32-C6` module has it beside the chip. None of this is secret: an agent with a lease could read it with esptool itself, at the cost of a run that holds the port and resets the board. The probe already printed it, and only the chip, the MAC and the flash size were kept. The cleanup after every lease probes the board again (step zero, with either cleanup setting, `full` or `reset`), and so does the healthcheck of a free board it probes rather than listens to, so `hardware` is never more than one lease old without another esptool run; the boot log is no source for it, since on USB-Serial/JTAG the chip's first output after a reset, where the bootloader prints the revision, is lost before the host reads the port ([session logs](../features/serial-logs-user.md)). The flash answer's `written` carries the SHA-256 of each part for the same reason: it names the firmware a result came from. Both fields are required in the answers, so they ship in a minor release: a client of the new minor is refused by an older server with `client_outdated` ([the client range](api.md#the-client-range-ends-at-the-servers-minor)) rather than failing to read its answers.

**Rejected:** adding the whole eFuse summary to the API, because the eFuses that tell the silicon apart (`WAFER_VERSION_*`, `PKG_VERSION`, `FLASH_CAP`, `PSRAM_CAP`) are what esptool's chip line and features already decode, while the key and user data blocks can hold what the owner's own firmware put there. **Rejected:** an esptool run when an agent asks for a board's hardware, because it holds and resets a board that may be leased, for data that changes only when the board is replaced. **Rejected:** parsing the revision from the boot log, because native USB loses the bootloader's first lines and firmware may print nothing.
