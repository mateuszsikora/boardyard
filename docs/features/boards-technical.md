# Boards and slots: technical

How `packages/server/src/devices/` turns the kernel's USB devices and ttys into slot-addressed device events: the snapshot of the USB tree read from sysfs, the topology that names slots (`1-2.1:3`) and applies the UH720 rules (a port that leads to a hub is not a slot, a USB3 port is never a slot of its own and is named after its USB2 twin when the kernel's link between them can be trusted, the host's own sockets are not slots), the sources that produce events (the Linux one with `udevadm monitor`, and a fake for tests), and the hub and slot rows recorded on first sight (plan U5, plan R1, plan KTD5). Then how `packages/server/src/drivers/` and `packages/server/src/boards/` turn those events into boards: the driver contract with its deadlines, the driver registry, the esp, generic-serial and fake drivers, the checks of the images the esp driver flashes, and the board registry, which probes devices through one global queue and applies the identity rules of plan KTD4 (plan U6, plan U7, plan R1 to R4, plan R13, plan R15, plan R33). What a user sees is in [the boards user document](boards-user.md).

The registry reports attached and removed interfaces to lease recording using the identified board ID and serial device. When a board returns in its re-enumeration window, the registry passes the previous device with the new one so recording can follow a changed USB interface number. A restored recording can wait for discovery before opening its port.

The events reach the server log and the board registry, which records hubs and slots and makes every serial device in a slot an interface of a board. `boardyard serve` runs the esp driver, which identifies ESP boards with esptool (see The esp driver); every other tty, and a device whose probe fails, becomes an `unidentified` generic-serial board with an ID `serial-<6 hex>`. The board registry's tests run on the fake driver, and the esp driver's on a stand-in for esptool.

## Data flow

| Module | What it holds |
|---|---|
| `src/devices/topology.ts` | The snapshot types (`UsbSnapshot`, `UsbDeviceNode`, `UsbPortNode`, `TtyNode`), the topology types (`Topology`, `HubInfo`, `SlotInfo`, `SerialDevice`, `IgnoredDevice`, `SkippedHub`), `buildTopology(snapshot)`, `interfaceTypeOf`, `UART_BRIDGES`, `HUB_CLASS`, `HOST_HUB_REASON`, `UNPAIRED_USB3_REASON`, `EMPTY_SNAPSHOT`, `EMPTY_TOPOLOGY`, and the helpers `parentPort`, `childPath`, `interfaceDevice`, `isRootHub`, `portRef`, `splitPortRef`, `compareSlotIds`, `compareTtys`. Pure. |
| `src/devices/sysfs.ts` | `readSysfs(sysRoot = "/sys")`, which reads a `UsbSnapshot`, and `SYSFS_ROOT`. |
| `src/devices/source.ts` | The `DeviceSource` interface, the events (`DeviceEvent`, `HubEvent`, `SourceEvent`, `SourceListener`), `diffTopology`, `TopologyTracker`, `deliver`, and the log lines `describeEvent`, `describeIgnored` and `describeSkipped`. |
| `src/devices/linux-source.ts` | `LinuxDeviceSource`, `UdevMonitorParser`, `UDEVADM_MONITOR_ARGS`, `SYSFS_RESCAN_INTERVAL_MS`, `SETTLE_MS`, `UDEVADM_RESTART_MIN_MS`, `UDEVADM_RESTART_MAX_MS`, and the types `MonitorProcess`, `LinuxDeviceSourceOptions`, `UdevEvent`. |
| `src/devices/fake-source.ts` | `FakeDeviceSource` and its `FakePlug` and `FakeHub` inputs. |
| `src/devices/hubs.ts` | `recordHub(repo, hub, now)` and its result `HubRecord`. |
| `src/drivers/contract.ts` | The `Driver` interface, `DriverCall`, `DriverTarget`, `ProbeResult`, `DriverCapabilities`, `FlashImage`, `DriverError` with its `DriverErrorKind`, and `withDeadline(clock, operation, timeoutMs, run, abort?)`. |
| `src/drivers/registry.ts` | `DriverRegistry`: the drivers in the order they are tried, generic-serial last. |
| `src/drivers/generic-serial.ts` | `genericSerialDriver`. |
| `src/drivers/esp/driver.ts` | `EspDriver` with `EspDriverOptions`, `ESP_FAMILY` (`esp`), `ESP_USB_IDS`, `USB_SERIAL_JTAG` (`303a:1001`), `ESP_CAPABILITIES` (frozen), `matchesUsbIds(ids, device)`, `usbSerialJtagFingerprint(device)` and `isSupportedChip(chip)`. |
| `src/drivers/esp/esptool.ts` | `Esptool` with `EsptoolOptions`, `runTool`, the command lines `esptoolArgs` and `espefuseSummaryArgs`, the parsers `parseVersion`, `parseChipInfo`, `parseEfuseSummary`, `failureOf`, `cleanOutput`, `chipIdOf`, `flashSizeBytes`, `withTempDir`, the constants `ESPTOOL_MIN_MAJOR` (5), `KILL_GRACE_MS` (2000), `OUTPUT_LIMIT_BYTES` (1 MiB), and the types `EsptoolInvocation`, `BeforeReset`, `AfterReset`, `ToolResult`, `ChipInfo`. |
| `src/drivers/esp/reset.ts` | `resetStrategy(interfaceType)`, `resetInvocation(kind, port, interfaceType)`, and the types `ResetStrategy`, `ResetKind`. Pure. |
| `src/drivers/esp/image.ts` | `imageFromBin`, `imageFromBuild`, `parseFlasherArgs`, `hasSecureBootV2Signature`, `parseOffset`, `normalizePath`, `MAX_IMAGE_BYTES` (16 MiB, `MAX_FLASH_IMAGE_BYTES` of `@boardyard/shared`), `FLASHER_ARGS` (`flasher_args.json`), `SIGNATURE_SECTOR_BYTES` (4096), and the types `ImagePolicy`, `CheckedImage`, `FlasherArgs`, `FlasherFile`. Pure. |
| `src/drivers/fake.ts` | `FakeDriver` and the types `FakeChip`, `FakeAnswer`, `FakeCall`, `FakeDriverOptions`. For tests. |
| `src/boards/identity.ts` | Pure rules: `boardIdFor`, `shortChip`, `descriptorFingerprint`, `isUniqueSerial`, `JUNK_SERIALS`, `normalizeMac`, `isStrong`, `removalWaits`, `returningStatus`, `REENUMERATION_GRACE_MS` (10 000), `NATIVE_INTERFACES`, `GENERIC_SERIAL`. |
| `src/boards/registry.ts` | `BoardRegistry`, the `BoardPresence` interface it implements for `GET /boards`, `activeLeaseOf(q, boardId)`, `PROBE_TIMEOUT_MS` (30 000), `EFUSE_TIMEOUT_MS` (30 000), and `BoardRegistryOptions`. |

Both sources hold a `TopologyTracker`. Every time they have a new `UsbSnapshot` (a sysfs scan, or a change a test makes), `tracker.apply(snapshot)` builds its `Topology`, logs every newly ignored device with `describeIgnored` and every newly skipped hub with `describeSkipped`, and returns `diffTopology(previous, next)`; the source hands those events to its listener with `deliver`, which logs a listener that throws as `device event listener failed:` with the error and goes on with the next event. A scan at startup, a hotplug event and a periodic scan therefore produce the same events.

`startServer` starts the source it is given in `StartOptions.devices` after the lease engine and the board registry, logs every event with `describeEvent` at `info`, and hands it to `BoardRegistry.handle`, which calls `recordHub` for every `hub-added` and turns `added` and `removed` into boards (see The board registry). After the first scan it calls `reconcile()` ([the server technical document](server-technical.md#startup-and-shutdown)). `boardyard serve` gives it a `LinuxDeviceSource` on Linux and none elsewhere.

### The snapshot

`readSysfs(sysRoot)` reads, with `node:fs/promises` and nothing else:

1. Every entry of `<sysRoot>/bus/usb/devices` named like a device (`usb<bus>` or `<bus>-<port>(.<port>)*`; interfaces such as `1-2:1.0` are skipped). Each is a `UsbDeviceNode` from the attribute files `idVendor`, `idProduct` (lowercased), `bDeviceClass` (default `00`), `speed` (a number in Mbit/s, or null), `busnum`, `devnum`, `serial`, `product` and `manufacturer` (null when missing). An entry without `idVendor`, `idProduct`, `busnum` or `devnum` (it went away during the scan) is left out.
2. For a hub (`bDeviceClass` `09`), its ports: the directories `<path>-port<N>` inside its interface directory (`<path>:1.0`, or `<bus>-0:1.0` for a root hub), each with the port its `peer` symlink points to, written `<hub>:<N>` (`2-2.1-port3` becomes `2-2.1:3`, `usb2-port1` becomes `usb2:1`), and its `connect_type` file (`hotplug`, `hardwired`, `not used`, `unknown`; null when missing). The kernel means `peer` to link the USB2 and USB3 ports of one socket, but gets it wrong in some trees (see Slots).
3. Every entry of `<sysRoot>/class/tty` whose real path runs through a USB interface (a path segment like `1-2.1.3:1.0`): a `TtyNode` with the tty's name, that interface, its `bInterfaceNumber` (hex) and the basename of its `driver` link (null when unbound). Other ttys (`tty0`, `ttyS0`) are left out.

A directory that cannot be listed gives an empty list, so a machine without `/sys/bus/usb` gives an empty snapshot.

### Slots

`buildTopology(snapshot)` names slots from the USB paths:

- The device at `1-2.1.3` is in port 3 of hub `1-2.1`; the device at `1-2` is in port 2 of the root hub `usb1` (`parentPort`).
- A hub is SuperSpeed when its `speed` is 5000 or more. Boards are USB 2.0 devices, so a port of a SuperSpeed hub is never a slot of its own; at most it is the USB3 half of a slot.
- The USB2 twin of a SuperSpeed port is its `peer`, but only when the link can be trusted (`trustedTwin`, inside `buildTopology`). The kernel pairs the ports of root hubs itself (from ACPI on x86, by port number elsewhere), and pairs the ports of any other hub by inheriting the pairing of the port that hub hangs from (`find_and_link_peer` in `drivers/usb/core/port.c`). So a link between two root hubs is trusted unless the USB2 port leads to a hub of the host (then the USB2 side of that socket is not this root port, and the hubs behind the two ports are different hubs), and a link between two other hubs is trusted when the peer's hub is not SuperSpeed, both hubs have the same vendor ID, and the ports they hang from are trusted twins themselves. A link from or to a root hub on one side only is not. A device on the USB3 side of a socket with a trusted twin is in the slot of the USB2 port: `2-2.1.4` is in `1-2.1:4`. Without one it is ignored.
- A hub of the host is a USB2 hub in a port of a root hub that is `hardwired`, or that is the only port of its root hub and is not `hotplug`. This is the Raspberry Pi 4's VL805 (`2109:3431` at `1-1`, behind a one-port USB2 root hub, on a device tree that describes no ports). Its ports are sockets of the computer: not slots, and a device in one is ignored.
- A slot is a port of a USB2 hub that is neither a root hub nor a hub of the host, and does not lead to a hub (the device in it, or in its trusted USB3 twin, has `bDeviceClass` `09`). Its ID is `<hub path>:<port>`; `usb3Twin` is its peer when the peer names it as its trusted twin, and null otherwise.
- `hubs` lists those USB2 hubs, each with its slots (possibly none, when every port leads to a hub) and `usb3Twin`, the path of the hub its first trusted twin is on (`2-2` for `1-2`). `skippedHubs` lists the other hubs that are not root hubs, with a reason: `HOST_HUB_REASON` for a hub of the host, `UNPAIRED_USB3_REASON` for a SuperSpeed hub none of whose ports has a trusted twin. A SuperSpeed hub with trusted twins is in neither list: it is the other half of a hub in `hubs`.
- A port's status follows the tree: when the hub behind `1-1:1` is unplugged, `1-1:1` becomes a slot.

Root hub ports and the ports of a hub of the host are not slots ([the decision](../decisions/boards.md#the-hosts-own-sockets-are-not-slots)), and a USB3 port takes the name of its USB2 twin only through a trusted link ([the decision](../decisions/boards.md#a-usb3-port-takes-the-name-of-its-usb2-twin-only-through-a-trusted-link)).

On the UH720 of the spec's port map (in root port 2 of a host whose USB2 and USB3 root hubs have four paired ports) the result is the hubs `1-2` and `1-2.1` (`0bda:5411`, USB3 twins `2-2` and `2-2.1`, `0bda:0411`) and the seven slots `1-2:2`, `1-2:3`, `1-2:4`, `1-2.1:1` to `1-2.1:4`; `1-2:1` leads to `1-2.1`. On a Raspberry Pi 4 with the UH720 in socket 2 the slots are `1-1.2:2..4` and `1-1.2.1:1..4`, with no USB3 twins: `usb2-port2` has no peer (`usb1` has one port), so `2-2` and `2-2.1` have no links and are skipped. In socket 1 the kernel links `2-1` (the UH720's first chip, USB3) to `1-1` (the VL805) and `2-1.1` to `1-1.1` (the two chips crossed); neither link is trusted, because `usb1-port1` leads to the VL805, a hub of the host, so the chain of trust breaks at `usb2:1` whatever the vendors. This matters for hubs built on VIA chips (VL817 and others), which share the VL805's vendor ID `2109`. The slots are `1-1.1:2..4` and `1-1.1.1:1..4`, again without twins. The first case was checked on real hardware: a Linux laptop (Intel xHCI) with the UH720 in root port 2 has exactly the links above (`usb1-port2` ↔ `usb2-port2`, each port of `1-2` and `1-2.1` ↔ the same port of `2-2` and `2-2.1`), `connect_type` `hotplug` on the root port and `unknown` on the hub's ports, and the seven slots with their twins (`packages/server/test/fixtures/sysfs-uh720-captured/`). The socket 2 case was checked on a Raspberry Pi 4 (Debian 13, kernel 6.18): the only `peer` links are `usb1-port1` ↔ `usb2-port1`, `usb1-port1` has `connect_type` `unknown`, and the server logged the hubs `1-1.2` and `1-1.2.1` with the seven slots and `hub skipped` for `2-2` and `2-2.1`. The socket 1 case was checked there too: the kernel linked each port of `1-1` to the same port of `2-1` and each port of `1-1.1` to the same port of `2-1.1`, every `connect_type` was `unknown`, and the server logged the seven slots `1-1.1:2..4` and `1-1.1.1:1..4` without twins, and `hub skipped` for `2-1` and `2-1.1` (`packages/server/test/fixtures/sysfs-rpi4-uh720-socket1-captured/`).

`compareSlotIds` orders slots by hub (bus, then each port number, a hub before the hubs behind it), then port: `1-2:4` before `1-2.1:1`, `1-2.1:2` before `1-2.1:10`. `slots`, `hubs`, `skippedHubs` and `devices` are ordered this way; devices in one slot, and `ignored`, by tty with `compareTtys` (`ttyACM2` before `ttyACM10`).

### Serial devices

Each tty whose USB device is in the snapshot becomes a `SerialDevice` when its device is in a slot, and an `IgnoredDevice` otherwise. A tty whose USB device is missing from the snapshot (a device half enumerated or half removed) is neither; the next scan sees it whole. A device with several serial interfaces (a CP2105, `ttyUSB0` and `ttyUSB1`) gives one `SerialDevice` per tty, all in its slot. A device without a tty (a USB stick) gives nothing.

`interfaceTypeOf(vid, pid, ttyName)` sets `interfaceType`:

| Condition | Type |
|---|---|
| `303a:1001` (Espressif USB-Serial/JTAG) | `usb-serial-jtag` |
| a USB-UART bridge in `UART_BRIDGES` (CP210x `10c4:ea60`, `ea70`, `ea71`; CH340 `1a86:7523`, `7522`; CH343 `1a86:55d3`; CH9102 `1a86:55d4`; FTDI `0403:6001`, `6010`, `6011`, `6014`, `6015`; PL2303 `067b:2303`), or any tty named `ttyUSB*` (a usb-serial driver) | `uart` |
| anything else (CDC ACM devices such as TinyUSB firmware) | `usb-cdc` |

The CH343 and CH9102 enumerate as CDC ACM (`ttyACM*`) and are bridges all the same, so they are listed by ID.

### Events

`diffTopology(before, after)` compares devices by `key` and hubs by their path, VID/PID, USB3 twin and slots, and returns, in this order: `removed` for devices that are gone, `hub-removed` for hubs that are gone or changed, `hub-added` for new or changed hubs, `added` for new devices. A consumer therefore knows a device's hub before the device, and a slot is empty before a new device arrives in it.

A device's `key` is `<interface>/<tty>#<busnum>.<devnum>/<vid>:<pid>`, for example `1-2.1.3:1.0/ttyUSB0#1.6/10c4:ea60`. The kernel gives a device a new `devnum` every time it enumerates, so a native-USB board that resets and comes back on the same tty is `removed` and then `added`, even when both happened between two scans; a board that comes back with another VID/PID is too.

### The Linux source

`new LinuxDeviceSource(options)`; `start(listener)`:

1. Spawns `udevadm monitor --udev --property --subsystem-match=tty --subsystem-match=usb` (`UDEVADM_MONITOR_ARGS`, stdin ignored, stdout and stderr piped).
2. Scans sysfs (`scan()`) and delivers the events of the first scan; `start` resolves after them.
3. Arms the periodic scan, every `SYSFS_RESCAN_INTERVAL_MS` (30 s), for events that udevadm missed or never saw.

`UdevMonitorParser` splits udevadm's output into events: a header line, one `KEY=value` line per property, an empty line. The banner udevadm prints first has no properties and is skipped. Every complete event (any `ACTION`: `add`, `remove`, `bind`, `unbind`, `change`) asks for a scan `SETTLE_MS` (100 ms) later, so the several events of one plug-in (the USB device, its interfaces, the tty, the driver bind) cost one scan. The event's properties are not used: the scan reads sysfs, so a hotplug event and a missed one end in the same state ([the decision](../decisions/boards.md#hotplug-events-trigger-a-sysfs-scan)).

Scans never overlap: a scan asked for while one runs makes that one run again once it ends, even when its read failed. A read that throws is logged and the previous topology is kept.

When udevadm exits, it is restarted after `UDEVADM_RESTART_MIN_MS` (1 s), doubling up to `UDEVADM_RESTART_MAX_MS` (30 s) while it keeps exiting; the delay goes back to 1 s once it reports an event. After a restart a scan follows, for what happened while no monitor ran. When `udevadm` is not installed (`ENOENT`), it is not restarted and the periodic scan alone finds devices.

`stop()` clears every timer, kills udevadm (`SIGTERM`), and waits for a scan that is running; nothing reaches the listener afterwards. A stopped source can be started again: `start` first waits for a scan of the earlier run, then forgets the topology (`TopologyTracker.reset`) and the restart delay, so the new listener gets the whole first scan. `start` on a running source throws `LinuxDeviceSource: already started`.

### The fake source

`FakeDeviceSource` keeps a `UsbSnapshot` in memory. `addHub({ path, vid, pid, ports, speed?, product?, twin?, peers?, connectType? })` adds a hub (a root hub when the path is `usb<bus>`) whose port N is linked to port N of `twin`, except where `peers` (`{ 1: "usb1:1" }`, null for no link) says otherwise, and whose ports all have `connectType` (default null); `plug({ usbPath, vid, pid, serial?, product?, manufacturer?, speed?, deviceClass?, tty?, ttys?, driver? })` adds a device with a new device number, replacing what was at that path (a re-enumeration); `unplug(usbPath)` removes the device and everything behind it. Each change runs through the `TopologyTracker` and its events reach the listener before the method returns; `start` after `stop` reports everything present again. `FakeDeviceSource.uh720()` builds the root hubs `usb1` (480 Mbit/s) and `usb2` (5000 Mbit/s), four ports each, and the UH720 of the spec's port map: `0bda:5411` at `1-2` and `1-2.1`, `0bda:0411` at `2-2` and `2-2.1`. `snapshot()` returns the tree as it is.

### Hubs and slots in the database

`recordHub(repo, hub, now)` runs in one `Repository.transaction`:

- A hub path not in `hub` is inserted with its VID/PID and `first_seen_at` = `now`.
- A hub path recorded with another VID/PID is a different hub at the same place: the row gets the new VID/PID and `first_seen_at` = `now`, and every slot of that hub starts over as a new slot does: `power_backend` `none`, `power_verdict` `unverified`, `power_verdict_at` null, `power_state` `unknown`, because what was learnt about power holds for one hub ([the decision](../decisions/boards.md#a-different-hub-at-a-recorded-path-starts-its-slots-power-over)). The board registry then logs a warning (see Failure modes).
- Each slot is inserted (`first_seen_at` = `now`, the defaults of [the `slot` table](server-technical.md#topology)) unless its ID exists; an existing one gets the current `usb3_twin`. Slot rows are never deleted, since boards and their history refer to them, so a port that leads to a hub today may still have the row it got when it was a slot.

It returns `{ created, replaced, newSlots }`. The writes are synchronous and run on the event loop between the lease engine's commands, which are synchronous too, so they never interleave with one; the engine does not read `hub` or `slot` yet.

## Drivers

A driver handles one family of boards (plan R4). `Driver` (`src/drivers/contract.ts`):

| Member | What it does |
|---|---|
| `family` | The family of its boards, `esp` or `generic-serial`; a board names its driver by family. |
| `capabilities` | `DriverCapabilities`: `reset`, `bootloader`, `flash` (booleans) and `power_cycle` (`emulated` or `none`), which `GET /boards` reports ([the API technical document](api-technical.md#server-routes)). |
| `match(device)` | Whether the driver may handle the device, from its USB descriptors alone (VID/PID). |
| `fingerprintOf?(device)` | The fingerprint the descriptors prove without opening the port, or null. An Espressif USB-Serial/JTAG interface (`303a:1001`) reports the chip's MAC as its USB serial (plan KTD4). |
| `probe(target, call)` | Identifies the board: a `ProbeResult` with `family`, `chip`, `fingerprint` and `flashSize` (bytes, or null). It may reset the board, so the registry never probes a leased one. |
| `reset`, `enterBootloader`, `flash(target, image, call, options?)` | The board operations (see The esp driver); plan U13's flash and reset call them for leases ([the leases technical document](leases-technical.md#flash-and-reset-operations)). `FlashImage` is `{ parts: { offset, data }[] }`. `FlashOptions.reset` (true by default) resets the board into the new firmware after the write; false leaves it in the bootloader for a caller that resets it on the open port. |
| `resetLines?(type, kind)` | Optional. The DTR/RTS sequence (`LineStep[]`, each `{ dtr, rts, ms }`: set both lines, then wait `ms`) that resets a board behind an interface of `type` into `kind` (`ResetKind`: `run` or `bootloader`), for a server that keeps the port open and recording through the reset (`LogicalPort.pulse`); null when the lines reach no reset on that interface. |
| `erase?`, `eraseRegion?(target, offset, size, call)`, `readFlash?(target, offset, size, call)`, `readEfuse?` | Optional. `erase` erases the whole flash, `eraseRegion` a range of whole 4 KB sectors, `readFlash` reads a range; cleanup uses them (plan U15). `readEfuse` returns the eFuse dump that becomes the board's baseline on first sight. |

Every call gets a `DriverTarget`, `{ port, device }` (`port` is the tty, `/dev/ttyUSB0`, or an `rfc2217://` URL for a simulated board, plan KTD16), and a `DriverCall`, `{ deadline, signal }`: `deadline` is a time on the server's monotonic clock (`Clock.monotonic()`), and `signal` aborts at the deadline or when the caller gives up (plan R33). A driver that runs a subprocess kills it when `signal` aborts (plan KTD6).

`withDeadline(clock, operation, timeoutMs, run, abort?)` makes the call: it builds the `DriverCall` with `deadline` `timeoutMs` from now, arms a timeout on `clock`, and settles with the first of three things. The driver resolves: its value. The deadline passes: the signal aborts and the promise rejects with a `DriverError` of kind `timeout` and the message `<operation> did not finish within <s> s`, whether or not the driver listened to the signal, so a hung driver never holds a board. The caller's own `abort` signal fires: kind `aborted`, `<operation> was cancelled`. A driver that throws or rejects with anything but a `DriverError` gets a `failed` one with its message. The timeout is cleared on every outcome. A `failed` `DriverError` may say what it found in `failure` (`DriverFailure`): `verify`, written flash that reads back differently, or `connect`, a chip that does not answer in download mode; cleanup turns them into a deep test and `unreachable` ([the cleanup technical document](cleanup-technical.md#the-cleanup-pipeline)). `failure` is null otherwise.

`DriverRegistry` (`new DriverRegistry(drivers)`) holds the drivers most specific first, in the order given, with `genericSerialDriver` always appended last (and dropped from `drivers` if it is there); two drivers of one family throw `DriverRegistry: two drivers for family <family>`. `driversFor(device)` lists the drivers whose `match` holds, in that order, so it always ends with generic-serial; `byFamily(family)` finds a board's driver; `fallback` is generic-serial.

`genericSerialDriver` (docs/spec.md, "Drivers") matches every tty, never opens the port, and identifies nothing: `fingerprintOf` and `probe` both answer `descriptorFingerprint(device)` (see Identity), with `chip` null. Its capabilities are all false (`power_cycle` `none`), and `reset`, `enterBootloader` and `flash` reject with `capability_missing` (`A generic-serial board cannot be reset.`, `… cannot enter a bootloader.`, `… cannot be flashed.`).

`FakeDriver` stands in for the esp driver in the board registry's tests. It matches the esp driver's `ESP_USB_IDS` unless `match` says otherwise, has family `esp` and the capabilities `reset`, `bootloader`, `flash` and `power_cycle` `emulated` by default, and fingerprints a `303a:1001` device whose serial is a MAC by that MAC with the esp driver's `usbSerialJtagFingerprint`. `answer(usbPath, answer)` scripts how the device at a USB path answers probes: a `FakeChip` (`{ chip, mac, flashSize?, efuse?, efuseFails?, unreachable?, verifyFailures?, corruptReads? }`: every call failing with `failure` `connect`, the next N `flash` calls writing and then failing with `failure` `verify`, `readFlash` answering every byte inverted), `{ fail: message }`, `{ hang: true }` (until the call's signal aborts), or `{ hold: true }` (until the test calls `release(usbPath, answer)`; `held` lists the paths waiting). `readEfuse` (left out with `efuse: false`) answers `efuse`, or `{ mac }`, for the chip the path's last probe found, and fails with `efuseFails`. The chip at each USB path has a flash in memory (`flashOf(usbPath)`, `flashSize` or `FAKE_FLASH_SIZE` 4 MB, erased at first): `flash` writes the parts into it, `erase` and `eraseRegion` fill with `0xFF` (`eraseRegion` refuses a range that is not whole sectors), `readFlash` copies from it. Every call is recorded in `calls` (`{ op, usbPath, port, aborted, ranges? }`, `aborted` set once its signal aborts, `ranges` the offsets and sizes of `flash`, `eraseRegion` and `readFlash`, and for `flash` its `image` and `options`); `callsOf(op)` filters them. `failNext(op, message)` makes the next `reset`, `enterBootloader`, `flash` or `erase` fail with a `failed` `DriverError` of that message, and `holdNext(op)` makes the next one wait until the function it returns is called. It offers the esp driver's `resetLines` unless `lines: false`, which stands for an interface with no line sequence.

### The esp driver

`new EspDriver(options?)` (docs/spec.md, "Drivers"; plan U7). `EspDriverOptions`: `flashBaud` (the `write-flash` rate over a UART bridge, default `FLASH_BAUD`, 460800, esptool's documented safe fast rate, which the CP2102, CH340, CH9102 and CH343 all take), `esptool` (default `["esptool"]`) and `espefuse` (default `["espefuse"]`), each the executable, found on `PATH`, and any arguments before the tool's own; `killGraceMs` (default `KILL_GRACE_MS`, 2000). Its family is `esp` and its capabilities are `ESP_CAPABILITIES`: `reset`, `bootloader`, `flash`, and `power_cycle` `emulated`.

- `match(device)`: the device's `vid:pid` is in `ESP_USB_IDS`: `303a:*` (Espressif's own VID: USB-Serial/JTAG, the ROM's USB-OTG port, firmware with Espressif's USB stack), `10c4:ea60` (CP2102), `1a86:7523` (CH340), `1a86:55d4` (CH9102) and `1a86:55d3` (CH343; [the decision](../decisions/boards.md#the-esp-driver-takes-the-ch343-too)). `matchesUsbIds` reads `<vid>:*` as any product of the vendor. Other bridges (FTDI, PL2303) stay generic-serial.
- `fingerprintOf(device)`: `usbSerialJtagFingerprint`, the MAC in the USB serial of a `303a:1001` device (`normalizeMac`), else null.

Every other call runs one esptool or espefuse process on `target.port`, with `--before` and `--after` always given (`resetStrategy(device.interfaceType)`):

| Interface | `--before` (into the ROM bootloader) | Reset into the firmware (`--after`) |
|---|---|---|
| `uart` | `default-reset`: the DTR/RTS sequences of a DevKit's auto-reset circuit | `hard-reset`: an RTS pulse on EN |
| `usb-serial-jtag` | `usb-reset`: the USB-Serial/JTAG sequence, which esptool otherwise picks only when it recognises the port's USB ID (not over `rfc2217://`) | `hard-reset` |
| `usb-cdc` | `default-reset` | `watchdog-reset`: RTS reaches no reset line on the ROM's USB-OTG port or on firmware with its own USB stack |

| Call | esptool run (after `--port <port> --before <before> --after <after>`) | Result |
|---|---|---|
| `probe` | `flash-id`, then the reset into the firmware | `{ family: "esp", chip, fingerprint: { kind: "mac", value }, flashSize }` from `parseChipInfo`, for a chip that `isSupportedChip` takes: the ESP32 family (`esp32…`), whose eFuses espefuse reads ([the decision](../decisions/boards.md#the-esp-driver-takes-esp32-chips-only)). |
| `reset` | `--no-stub chip-id`, then the reset into the firmware (`resetInvocation("run", …)`) | The firmware restarts, about a second later. |
| `enterBootloader` | `--no-stub chip-id`, `--after no-reset` (`resetInvocation("bootloader", …)`) | The chip stays in its ROM bootloader. |
| `flash(target, image, call, options?)` | `--baud 460800` on a UART bridge (`FLASH_BAUD`, or the `flashBaud` option; native USB ignores the rate), `write-flash --no-progress <0x offset> <file> …`, then the reset into the firmware, or `--after no-reset` with `{ reset: false }` | Each part is first written to `part-<n>-0x<offset>.bin` in a directory `boardyard-esp-*` under the OS temporary directory, removed afterwards. esptool checks each part's MD5 after writing it (plan KTD24). |
| `erase` | `erase-flash`, then the reset into the firmware | The whole flash. |
| `eraseRegion(target, offset, size)` | `erase-region <0x offset> <0x size>`, then the reset into the firmware | The range, which must be whole 4 KB sectors. |
| `readFlash(target, offset, size)` | `read-flash <0x offset> <0x size> <temporary file>`, then the reset into the firmware | The bytes; a file of another length than `size` fails with `esptool read-flash returned <n> of <size> bytes`. |
| `readEfuse` | espefuse `summary --format json --file <temporary file>`, then the reset into the firmware | The dump of `parseEfuseSummary`. |

esptool has no command that only resets, so a reset goes through the ROM bootloader: esptool resets the chip into it, reads the chip ID without loading its flasher stub, and resets it again ([the decision](../decisions/boards.md#the-esp-driver-resets-boards-through-esptool)).

`resetLines(type, kind)` (`src/drivers/esp/reset.ts`, the driver's `resetLines`) gives esptool 5's own sequences (`esptool/reset.py`) for flash and reset through the API, which the server runs on the open port so the log records the board through the reset ([the decision](../decisions/boards.md#flash-and-reset-reset-the-board-with-the-lines-on-the-open-port)). Only a UART bridge has them; on native USB it answers null and the server resets through esptool:

| Interface | `run` | `bootloader` |
|---|---|---|
| `uart` | esptool's hard reset: RTS asserted (EN low) for 100 ms, then both released | esptool's classic reset: RTS asserted for 100 ms, then DTR asserted and RTS released (GPIO0 low while EN rises) for 50 ms, then both released |
| `usb-serial-jtag` | none (null): a chip reset can take the USB device away, and the tty with it, half way through the sequence | none (null) |
| `usb-cdc` | none (null): no line reaches a reset | none (null) |

`Esptool` runs the processes. Its first run checks `esptool version` and refuses an esptool older than 5 (`ESPTOOL_MIN_MAJOR`), whose commands and options have underscores instead of hyphens; a version that passed is remembered for the life of the driver, a failure is not, so installing esptool needs no restart ([the decision](../decisions/boards.md#the-esp-driver-needs-esptool-5)). espefuse comes with esptool and is not checked on its own.

A failed run's `DriverError` carries `failureKindOf(result)`: `verify` when the output says `MD5 of file does not match data in flash` (or `Verification failed`), `connect` for `Failed to connect to`, `No serial data received` or `Wrong boot mode detected`, else null. espefuse failures are read the same way.

`runTool(command, args, signal, killGraceMs)` spawns the process with stdin closed and keeps up to `OUTPUT_LIMIT_BYTES` of its stdout and of its stderr. When `signal` aborts (the call's deadline passed, or the caller gave up), the process gets `SIGTERM`, and `SIGKILL` `killGraceMs` later if it is still there; the run rejects with the signal's reason, the `timeout` or `aborted` `DriverError` of `withDeadline`, once the process is gone (plan KTD6, plan R33). `withDeadline` itself rejects at the deadline, so for up to 2 s an esptool that ignores `SIGTERM` may still hold the port.

`parseChipInfo(output)` reads, after removing ANSI escapes (`cleanOutput`):

- the chip from `Connected to ESP32-C6 on /dev/ttyACM0:` (esptool 5; esptool 4 printed `Detecting chip type... ESP32-C6`), as esptool's `--chip` names it: lowercase, without `-` (`chipIdOf`: `ESP32-C6` → `esp32c6`, `ESP32` → `esp32`);
- the description from `Chip type:` (esptool 4: `Chip is`), e.g. `ESP32-C6 (QFN40) (revision v0.1)`;
- the MAC from `BASE MAC:`, else `MAC:`, normalized; a chip with an IEEE 802.15.4 radio (ESP32-C6, -H2) prints its 8-byte EUI-64 as `MAC` and its 6-byte MAC as `BASE MAC`, and the 6-byte one is what its USB-Serial/JTAG reports as USB serial, so the fingerprints of both interfaces of one DevKit agree ([the decision](../decisions/boards.md#an-esp-boards-fingerprint-is-its-6-byte-base-mac));
- the flash size from `Detected flash size: 4MB` in bytes (`flashSizeBytes`; `KB` and `MB`), null for `Unknown`;
- `USB mode:` (`USB-Serial/JTAG` or `USB-OTG`), null over a UART bridge.

`parseEfuseSummary(json)` keeps each eFuse's `raw_value` (`0x…`, the bits as stored), or, for an entry without one, its `value` as JSON: `{ "WR_DIS": "0x00000000", "MAC": "0x…", … }`. That object is the board's `efuse_baseline` ([the decision](../decisions/boards.md#an-efuse-dump-is-each-efuses-raw-value)).

Errors, all `DriverError`s of kind `failed` with operation `probe`, `reset`, `enterBootloader`, `flash`, `erase` or `readEfuse`, which the board registry logs ([Failure modes](#failure-modes)):

| Message | Cause |
|---|---|
| `esptool <command> failed: <reason>`, e.g. `esptool flash-id failed: Failed to connect to Espressif device: No serial data received.` | esptool exited with another code than 0. `<reason>` (`failureOf`) is what follows the last `A fatal error occurred: ` or `A serial exception error occurred: ` (pySerial's error, e.g. when the port goes away during the run) that esptool printed on stderr after `ERROR: `, else the first `ERROR: …` line, else its last line on stderr, else `exit code <n>` or `killed by <signal>`. |
| `espefuse summary failed: <reason>` | The same for espefuse. |
| `espefuse summary wrote no file`; `espefuse printed no JSON summary: <error>`; `espefuse's JSON summary is not an object of eFuses`; `espefuse's JSON summary lists no eFuses` | espefuse exited 0 without a usable summary. |
| `esptool flash-id named no chip`; `esptool flash-id printed no MAC for <chip>` | The probe exited 0 without them in its output. A chip in Secure Download Mode does not get here: esptool refuses `flash-id` there and exits 2, which gives `esptool flash-id failed: The 'flash-id' command is not available in Secure Download Mode.` |
| `esptool flash-id found an <chip>; the esp driver takes ESP32 chips only, whose eFuses espefuse reads` | The probe found a chip outside the ESP32 family, an ESP8266. |
| `esptool <version> is too old; the esp driver needs esptool 5 or later` | `esptool version` printed a version below 5. |
| `esptool version failed: <reason>`; `esptool version printed no version` | `esptool version` exited with another code than 0, or exited 0 without a version. |
| `<command> is not installed: the esp driver needs esptool 5 or later on PATH` | The executable was not found (`ENOENT`). |
| `<command> did not start: <message>` | Spawning it failed otherwise. |
| `the image has no parts` | `flash` with an empty `FlashImage`. |

A probe that fails lets the board registry fall back to generic-serial, so with esptool missing every ESP board becomes an `unidentified` generic-serial board until esptool is installed and the board is plugged in again.

### Images

`src/drivers/esp/image.ts` checks what a lease asks to flash before it reaches a board (plan R13, plan R15). The flash route calls it with the upload described in [the API technical document](api-technical.md#board-operation-routes) (a single `.bin` in the part `image`, or the files of an ESP-IDF build directory in parts `files`, each named by its path inside the directory). File names in the upload and in `flasher_args.json` are only keys into the uploaded files: `buildPathProblem(path)` says why a normalised path cannot name one (`has no name`, `contains a NUL byte`, `is an absolute path`, `leaves the build directory with ..`), or null, and both the route and `parseFlasherArgs` refuse such a name before any lookup.

- `imageFromBin(data, offset, policy, name)`: one part at `offset`; `name`, the uploaded file's name, is what messages and `details.file` call it.
- `imageFromBuild(files, policy)`: `files` maps each uploaded file's path inside the build directory (`bootloader/bootloader.bin`; `./` and `\` are normalised away, `normalizePath`) to its bytes. Its `flasher_args.json` (`FLASHER_ARGS`) lists the parts: `parseFlasherArgs` reads `flash_files` (offset → file, offsets in hexadecimal like `"0x10000"` or decimal, read by the API's `FlashOffsetSchema` after trimming, so up to `MAX_FLASH_OFFSET` (`0xffffffff`), `parseOffset`), the per-image entries (`"app": { "offset", "file", "encrypted" }`) for their `encrypted` flag (`"true"` or `true`), `write_flash_args` for `--encrypt`, `--encrypt-files` or `--encrypt_files`, and `extra_esptool_args.chip`. esptool does not read this file itself (plan KTD6).

`ImagePolicy` is `{ flashSize, chip?, efuseWritable, maxBytes? }`: the board's flash size in bytes (null when unknown; the 32-bit address limit always applies), its chip (null or absent: not checked), whether it is `efuse_writable`, and the size limit (default `MAX_IMAGE_BYTES`, 16 MiB). Both functions return a `CheckedImage`, the `FlashImage` plus the chip a build names (null for a `.bin`), or throw a `BoardyardError`, checking in this order:

| Code | Message | When |
|---|---|---|
| `invalid_request` | `The offset <offset> is not a flash offset.` | A `.bin`'s offset is not a whole number from 0 to `0xffffffff`. |
| `invalid_request` | `The upload has no flasher_args.json.` | A build upload without it. |
| `invalid_request` | `flasher_args.json is not valid JSON: <error>`, `flasher_args.json is not a JSON object.`, `flasher_args.json has no flash_files object.`, `flasher_args.json lists no files in flash_files.`, `flasher_args.json lists a file at "<key>", which is not an offset.`, `flasher_args.json lists no file name at offset <key>.` | The file is not what ESP-IDF writes. |
| `invalid_request` | `flasher_args.json names "<file>" at <key>, which is an absolute path; files are named by their path inside the build directory.` (or `which leaves the build directory with ..`, `which has no name`, `which contains a NUL byte`; `details`: `file`, `offset`) | A listed file is absolute or climbs out of the directory, e.g. `/data/auth-secret` or `../../data/boardyard.db`. |
| `invalid_request` | `flasher_args.json names <file> at 0x<offset>, which the upload does not contain.` (`details`: `file`, `offset`) | A listed file is missing from the upload. |
| `invalid_request` | `<file> is empty.` | A part without bytes. |
| `invalid_request` | `The build is for <chip>, and the board is an <chip>.` (`details`: `buildChip`, `boardChip`) | `extra_esptool_args.chip` differs from the board's chip. |
| `payload_too_large` | `The image is <n> bytes, more than the <limit> bytes the server accepts.` (`details`: `limit`, `size`) | All parts together are over the limit. |
| `invalid_request` | `<file> starts with an Intel HEX record. Supply a raw binary.` | The first line starts with a colon followed by hex byte pairs with the declared record length, type 0 to 5 and a valid checksum. Only the first record is inspected. Applies even on eFuse-writable boards. |
| `invalid_request` | `<file> at 0x<offset> exceeds the 32-bit flash address space.` | A part contains bytes above address `0xffffffff`. |
| `invalid_request` | `<file> at 0x<offset> ends at 0x<end>, past the end of the board's <size> flash.` (`details`: `file`, `offset`, `end`, `flashSize`) | A part does not fit in the board's flash. |
| `invalid_request` | `<file> at 0x<offset> shares a flash erase sector with <file> at 0x<offset>.` | Both parts touch the same 4 KiB sector, even if their byte ranges are disjoint. |
| `image_rejected`, reason `flash_encryption` | `flasher_args.json marks <file> as encrypted: the build enables flash encryption, which burns eFuses.`, or `flasher_args.json asks esptool to encrypt: …` for `--encrypt` alone (`details`: `file`) | An entry marked `encrypted`, or `--encrypt` in `write_flash_args`. Not checked when `efuseWritable`. |
| `image_rejected`, reason `secure_boot` | `<file> ends in a Secure Boot v2 signature block: the build enables secure boot, which burns eFuses.` (`details`: `file`) | `hasSecureBootV2Signature` holds for a part. Not checked when `efuseWritable`. |

`hasSecureBootV2Signature(data)` makes espsecure's own checks (`validate_signature_block`): the length is at least 4096 (`SIGNATURE_SECTOR_BYTES`), and at least one of the three 1216-byte slots relative to the start of the final 4096 bytes (including unaligned files) contains a signature block whose first byte is the magic `0xE7`, whose second is the version, 2 (RSA-PSS) or 3 (ECDSA), and whose bytes 1196 to 1199 are the little-endian CRC32 of its first 1196. A signed bootloader and a signed app both end in one. A single `.bin` without those signs cannot be classified and is accepted: a build in release-mode flash encryption encrypts on the board at first boot and leaves no mark in its files, and the eFuse comparison after the lease is the safety net (plan U15, plan R15). `image_rejected` is not retryable (`retryable: false`).

## Identity

A board is its fingerprint (plan KTD4); `src/boards/identity.ts` holds the rules as pure functions.

- Fingerprints are `{ kind, value }`. `mac` (`7c:df:a1:e0:12:34`, lowercase with colons, `normalizeMac`) and `usb-serial` are strong: they follow the board to any slot. `slot` is weak and bound to its slot (`isStrong`).
- `descriptorFingerprint(device)`, the fingerprint of a board only its USB descriptors identify (generic-serial): `usb-serial` `<vid>:<pid>:<serial>` when the serial is unique, else `slot` `<slot>:<vid>:<pid>`, so two such boards in two slots are two boards and one moved to another slot is a new board. A serial interface other than interface 0 of its USB device (the second port of a CP2105) appends `:<interface number>`, so it is a board of its own.
- `isUniqueSerial(serial)` is false for a missing serial, one shorter than 4 characters, one character repeated (`0000`, `FFFFFFFF`), and the serials in `JUNK_SERIALS` (`0001`, `0123456789`, `1234`, `123456`, `12345678`, `123456789`, `1234567890`), compared trimmed and case-insensitively ([the decision](../decisions/boards.md#a-usb-serial-identifies-a-board-only-when-it-is-unique)).
- `boardIdFor(family, chip, fingerprint, attempt = 0)` is `<short chip>-<the first 6 hex digits of the SHA-256 of "<kind>:<value>">`, `c6-a1b2c3`; `attempt` > 0 hashes `<kind>:<value>#<attempt>`, which the registry uses when another fingerprint already has the ID. `shortChip(family, chip)`: `esp32` stays `esp32`, any other `esp32<x>` becomes `<x>` (`s3`, `c3`, `c6`, `h2`), generic-serial is `serial`, and a board without a chip uses its family without characters other than letters and digits.
- `removalWaits({ interfaceType, leased, operation })`: a removed interface waits `REENUMERATION_GRACE_MS` (10 s) before it counts while a driver operation runs on its board, and while the board has an active lease and the interface is native USB (`NATIVE_INTERFACES`: `usb-serial-jtag`, `usb-cdc`), which can go away when the chip resets: firmware with its own USB stack does, while an ESP32-C3 or -C6 on its USB-Serial/JTAG kept its port through esptool's resets on a Raspberry Pi 4.
- `returningStatus({ status, family, leased })`, the status of a board that comes back: `tainted` stays `tainted`, a board with an active lease is `leased`, a generic-serial board `unidentified`, any other `free`. The lease engine turns `free` and `unidentified` into `cleaning` for a board with `needs_cleanup` ([the leases technical document](leases-technical.md)).

## The board registry

`new BoardRegistry({ repo, engine, drivers, clock?, logger?, probeTimeoutMs?, efuseTimeoutMs?, graceMs? })` (defaults `systemClock`, `consoleLogger`, `PROBE_TIMEOUT_MS` 30 s, `EFUSE_TIMEOUT_MS` 30 s, `REENUMERATION_GRACE_MS` 10 s). It writes board rows through the lease engine's scheduler, so each change is one transaction whose events reach subscribers after the commit (plan KTD2); statuses change through `engine.setBoardStatus` and leases end through `engine.endLease`, so the queue and cleanup react as for any other change. In memory it keeps the devices it follows by key, the present interfaces of each board (one device per interface type), the probe queue, the open re-enumeration windows, and the driver operations running per board.

`handle(event)` is the device source's listener and never throws: a failure is logged as `board registry: <event type> failed:` with the error. `hub-added` calls `recordHub`; `hub-removed` changes nothing; `added` and `removed` follow the rules below.

### A device appears

The first rule that applies decides, for a device whose key the registry does not follow yet:

1. A re-enumeration window is open in the device's slot (see A device goes away). For a device that was being probed, the probe goes on with the new appearance. For a board, the device is that board's interface, even with another VID/PID or interface type (docs/spec.md, "Firmware that takes over native USB"), unless the first matching driver's `fingerprintOf` proves a strong fingerprint other than the board's: the board then counts as gone from the slot (its lease ends `board_replaced`) and the device goes on to the next rules.
2. A board with an active lease and no interface present had an interface of the device's type, VID/PID and USB serial last seen in this slot, and the descriptors prove no other strong fingerprint: the device is that board's interface, without a probe, and the board gets `returningStatus` (`leased`, or `tainted` for a tainted one). This is a manual hold whose board was unplugged, or a lease that restart recovery keeps (plan U10 matches leased boards by slot and USB serial only).
3. The first driver in `driversFor(device)` proves a fingerprint with `fingerprintOf` and a board has it: the device is linked to that board without a probe. A board that was absent gets `returningStatus`; one that is present gets another interface (the native interface of a DevKit whose UART was probed). A board that has no eFuse baseline yet, is absent and has no active lease, and whose driver reads eFuses, goes through the probe queue instead, so its baseline is read first.
4. The first driver is generic-serial (no other matches): a new generic-serial board with `descriptorFingerprint(device)`, `probing`, then `unidentified`, without a probe. (A known one was linked by rule 3.)
5. Otherwise the device joins the probe queue, with the drivers that match it other than generic-serial.

After rules 2, 3 and 4, and after a probe, the slot is checked for a replaced board (see Replaced boards).

### The probe queue

One queue for the whole farm, probed one at a time, because only a probe tells that two unknown devices are the same chip (plan KTD4). The queue starts on a microtask after the event that filled it, so the whole first scan is queued before the first probe. The next entry is one whose probe already ended while its device was away (below), else the oldest whose descriptors prove no fingerprint, else the oldest: on a DevKit plugged in through UART and native USB, the UART is probed first and the native interface, whose serial is the MAC the probe found, is then linked without a second probe.

For each entry:

1. If its descriptors prove a fingerprint that a board now has, it is linked as in rule 3 (the eFuse baseline read first if the board needs one).
2. The candidate, a board with no interface present and no active lease, not `tainted`, whose interface of this type and VID/PID was last seen in this slot (of several, a `cleaning` one first, then the one whose interface was seen last), is set `probing` (`offline` → `probing`). A `cleaning` candidate (a cleanup a restart left, see Startup) stays `cleaning`.
3. Each matching driver's `probe` runs through `withDeadline` with `probeTimeoutMs`, on the device's tty, until one succeeds. A failure is logged and the next driver is tried; generic-serial is the fallback when none succeeds (docs/spec.md, "Flow after plug-in", step 6): the board gets `descriptorFingerprint(device)` and becomes `unidentified`. A probe past its deadline is aborted and counts as a failure, so the device never stays in `probing`.
4. The board with the probed fingerprint gets the device as an interface, its `chip` and `flash_size` updated when the probe reports others, or a new board is added in `probing`. The candidate, if it was another board and is still `probing` or `cleaning`, goes (back) to `offline`. A failed probe (generic-serial) is another board too: a `cleaning` candidate whose probe failed goes `offline`, and the device becomes a new `unidentified` generic-serial board.
5. A board that was absent or is new then settles: when it has no active lease, is not `tainted`, has no `efuse_baseline` and its driver has `readEfuse`, and is not `cleaning` (a cleanup a restart left takes the baseline in its eFuse step, and `probing` would void it), the eFuse dump is read with `operate` (`efuseTimeoutMs`) and stored in `efuse_baseline` and `efuse_baseline_at`; a failure makes it `error` with detail `efuse_baseline_failed`. Then it gets `returningStatus`: a new ESP board goes `probing` → `free`.

A device removed while queued leaves the queue; a `cleaning` candidate that no other probe may find becomes `offline`. One removed while it is probed gets a 10 s window like a known board (plan KTD4); a device back in its slot within it continues the probe. A probe that ends while its device is away (esptool's reset at the end of a probe re-enumerates native USB) keeps its result in the entry, and nothing is written until the device comes back: within the window, the entry goes first in the queue and steps 4 and 5 apply to the new appearance. When the window ends without the device, the probe is aborted (if it still runs) and its result dropped, and the candidate returns to `offline` (from `probing` or `cleaning`). When the registry stops during a probe, nothing is written.

### New boards

A new board gets its ID from `boardIdFor` (the next `attempt` while another board has the ID), and is written in one command with status `probing`, `recoverable` true when its first interface is `uart`, `flash_size`, `last_slot_id`, `first_seen_at` and `last_seen_at`; a `board_settings` row with the defaults (no tags); a `board_health` row with `scope` `fingerprint`, or `slot` for a slot fingerprint, and `since` now; and its `board_interface` row. It emits `board.added`.

### Board interfaces

Each board has one `board_interface` row per interface type (`board_interface_board_type`), written on every attach with the device's slot, VID/PID, USB serial and `last_seen_at`; the row of an interface type the board no longer shows stays, with `present: false` in `GET /boards`. Attaching also sets the board's `last_slot_id` to the slot of its preferred present interface, `last_seen_at`, and `recoverable` true once the board has a `uart` interface. A device of an interface type for which the board already has another device present is ignored with a warning (two boards cannot share a strong fingerprint, so this means two devices report the same serial).

`preferredInterface(boardId)` is the first present interface in `TUNNEL_ORDER` (`uart`, `usb-serial-jtag`, `usb-cdc`). `BoardPresence`, which `GET /boards` reads ([the API technical document](api-technical.md#server-routes)): `isPresent(boardId)` (an interface present, or a re-enumeration window open), `interfaceOf(boardId, type)` (the device while present, with its tty), and `capabilities(family)` (the family's driver's `DriverCapabilities`).

### A device goes away

A device the registry does not follow is ignored. For an interface of a board, the interface is no longer present, and:

- When `removalWaits` holds (a driver operation runs on the board, or the board has an active lease and the interface is native USB), a window of `graceMs` opens in the slot. The window records the lease holding that board when its interface disappeared. Each open leased-board window contributes `reenumerating` to the lease state, including windows opened during another board’s power cycle. Closing a window releases its own contribution. No event is emitted while the window is open, and the board still counts as present. A device back in the slot within the window is the same board (rule 1): there is no `board.removed`, and `board.interface_changed` only when the interface's type, slot, VID/PID or tty differ from before. When the window ends, the interface counts as gone.
- Otherwise the interface is gone at once.

An interface that is gone leaves a board with another interface present with `board.interface_changed`. A board with none left becomes `offline` (a `tainted` one stays `tainted`, [the decision](../decisions/boards.md#a-tainted-board-stays-tainted-while-it-is-unplugged)), its `last_seen_at` is set and `board.removed` is emitted; then its active lease ends `board_removed` (`board_replaced` when rule 1 found another board), unless it is a manual hold, which outlives the board's absence (plan R9). The status changes before the lease ends, so the engine marks the board `needs_cleanup` without starting a cleanup on an absent board; the cleanup runs when it comes back.

### Replaced boards

After a device in a slot turned out to be a board (rules 3 and 4, a probe), every other board with an active lease that is not a hold, no interface present, and an interface last seen in that slot was replaced: its lease ends `board_replaced` (docs/spec.md, "Flow after plug-in", step 5), with a warning in the log. Rule 1 covers the same case inside a window.

### Startup

`reconcile()`, called once the first scan has been handled, sets every board that is not present and not `offline` or `tainted` to `offline`, except a board whose active lease is not a hold: restart recovery (plan U10) decides about those. A board whose device waits in the probe queue is set `offline` too, and `probing` when its probe starts, except a `cleaning` board (a cleanup a restart left) that is the candidate of a queued or running probe: it stays `cleaning`, and its cleanup waits until the probe has linked it (a CH340 without a USB serial number is linked only by the MAC its probe reads) or made it `offline`. `awaitsProbe(boardId)` tells whether a queued or running probe, or one whose device is away in its window, has the board as its candidate; it is false once the registry has stopped (`isStopped()`).

### Driver operations

`operate(boardId, operation, timeoutMs, run, signal?)` runs `run(driver, target, call)` through `withDeadline` on the board's preferred present interface with the board's driver (generic-serial for a family without one), and rejects with a `failed` `DriverError` `board <id> has no interface present` without one. While it runs, any removed interface of the board waits 10 s, because the operation may reset the board. The registry uses it for the eFuse baseline, the server's reset and power routes for theirs, and cleanup for its steps.

`busy(boardId)` marks an operation as running on the board until the returned function is called, so removed interfaces wait 10 s meanwhile; cleanup holds it across its steps, between which the board resets ([the cleanup technical document](cleanup-technical.md#server)). `replaceBoard(boardId)`, which cleanup calls when step zero finds another fingerprint behind the board's interfaces (plan KTD20), closes the board's windows, forgets its interfaces, makes it `offline` with `board.removed` like an unplug, and hands each of its devices to the registry again as a new appearance, which probes it and adds the board it finds.

`settled()` resolves once the probe queue is empty and no probe or eFuse read runs. `stop()` stops handling events, clears every window, and aborts queued and running probes (including one whose device is away in its window) and the eFuse read of the baseline; an aborted probe writes nothing. `startServer`'s `close` calls `stop()` and waits for `settled()` before it stops the engine and closes the database.

### Events of boards

| Event | Emitted when | `board_id` / `lease_id` columns |
|---|---|---|
| `board.added` (the full board) | A new board is written (status `probing`), and a board that was absent gets an interface again. | the board / none |
| `board.removed` | A board's last interface is gone (no window open). | the board / none |
| `board.interface_changed` | A present board gets another interface, loses one while another stays, or gets one back from a window with another type, slot, VID/PID or tty. `leaseId` is its active lease or null, `interfaces` as `GET /boards` shows them, `interface` the preferred present one. | the board / its active lease, so only the lease's owner sees the event ([the decision](../decisions/api.md#an-agent-sees-the-events-of-its-own-leases-and-tickets-and-of-boards)) |
| `board.status` | Every status change, emitted by the lease engine. | the board / none |

## Interfaces

```ts
interface DeviceSource {
  start(listener: (event: SourceEvent) => void): Promise<void>;
  stop(): Promise<void>;
  readonly topology: Topology;
}

type SourceEvent =
  | { type: "added" | "removed"; device: SerialDevice }
  | { type: "hub-added" | "hub-removed"; hub: HubInfo };
```

| `SerialDevice` field | Meaning |
|---|---|
| `key` | This appearance of the device (see Events). |
| `slot`, `hubPath`, `port` | The slot, `1-2.1:3`, and its hub and port; for a device on the USB3 side, the USB2 names. |
| `usbPath` | The device's own USB path, `1-2.1.3` (on the USB3 side `2-2.1.3`). |
| `interfaceNumber` | `bInterfaceNumber` of the tty's interface. |
| `interfaceType` | `uart`, `usb-serial-jtag` or `usb-cdc` (see Serial devices). |
| `vid`, `pid` | Four lowercase hex digits. |
| `serial`, `product`, `manufacturer` | The USB strings, null when the device has none. |
| `driver` | Kernel driver of the interface, e.g. `cp210x`, `cdc_acm`, `ftdi_sio`; null when unbound. |
| `tty` | `/dev/<name>`, e.g. `/dev/ttyUSB0`. |
| `busnum`, `devnum` | The kernel's bus and device numbers. |

`HubInfo` is `{ path, vid, pid, product, usb3Twin, slots }`; `SlotInfo` is `{ id, hubPath, port, usb3Twin }`, where `usb3Twin` is written `<hub path>:<port>` (`2-2.1:3`), the form uhubctl needs as `-l <hub> -p <port>`. `IgnoredDevice` is `{ tty, usbPath, vid, pid, reason }` and `SkippedHub` is `{ path, vid, pid, reason }`. `Topology` is `{ hubs, slots, devices, ignored, skippedHubs }`.

```ts
interface Driver {
  readonly family: string;
  readonly capabilities: DriverCapabilities;
  match(device: SerialDevice): boolean;
  fingerprintOf?(device: SerialDevice): Fingerprint | null;
  probe(target: DriverTarget, call: DriverCall): Promise<ProbeResult>;
  reset(target: DriverTarget, call: DriverCall): Promise<void>;
  enterBootloader(target: DriverTarget, call: DriverCall): Promise<void>;
  flash(target: DriverTarget, image: FlashImage, call: DriverCall): Promise<void>;
  erase?(target: DriverTarget, call: DriverCall): Promise<void>;
  readEfuse?(target: DriverTarget, call: DriverCall): Promise<unknown>;
}

type DriverCall = { deadline: number; signal: AbortSignal };
```

`LinuxDeviceSourceOptions`: `sysRoot` (default `/sys`), `logger` (default `consoleLogger`), `clock` (default `systemClock`; timers are unref'd), `spawnMonitor` (default spawns `udevadm`), `rescanIntervalMs` (default 30000), `settleMs` (default 100), `read` (default `readSysfs`). `LinuxDeviceSource.scan()` is public so tests can run a scan and wait for it.

## Configuration

No environment variable. The Linux source needs, inside the container: `/sys` (Docker mounts it read-only, which is enough), `udevadm` on `PATH` with `/run/udev` mounted read-only, and the host network namespace, since udev's events reach `udevadm monitor` over netlink (plan KTD5). The ttys need `/dev` and the device cgroup rules of the reference compose file ([the install guide](../guides/install.md#the-compose-file)).

The esp driver needs esptool 5 or later, whose `esptool` and `espefuse` commands must be on the server's `PATH` (`pip install esptool`; the container image has esptool 5.7.0 in a Python virtual environment, plan KTD6, see [the install guide](../guides/install.md#the-image)). esptool also reads its own `ESPTOOL_*` environment variables and `esptool.cfg` files; the driver passes `--before` and `--after` on every run, so those two cannot be changed there, and a configured `custom_reset_sequence` or `custom_hard_reset_sequence` replaces esptool's resets.

## Failure modes

Log lines, verbatim (`<…>` is filled in):

| Level | Message | Cause |
|---|---|---|
| info | `hub added: <path>, <vid>:<pid>, USB3 twin <path>, slots <id>, <id>, …` (`no slots` when it has none; no `USB3 twin` part without one) | A hub of the farm (any hub but a root hub, a hub of the host or a USB3 half) appeared, or one changed (after `hub removed`). |
| info | `hub removed: <path>, <vid>:<pid>, …` | The hub went away or changed. |
| info | `device added: slot <slot>, <tty>, <vid>:<pid>, serial <serial>, <type> (USB <path>, interface <n>, driver <driver>)` (no `serial` or `driver` part when there is none) | A serial interface appeared in a slot. |
| info | `device removed: …`, the same fields | It went away, or re-enumerated (an `added` follows). |
| info | `device ignored: <tty>, <vid>:<pid> at USB path <path>, because <reason>` | A serial device in no slot, logged once while it stays with the same reason: `it is not in a hub port` (a root port of the host), `it is in a socket of the host` (a port of a hub of the host), `it is on the USB3 side of a hub whose USB2 half could not be matched`, or `its port is not a slot` (any other case). |
| info | `hub skipped: <path>, <vid>:<pid>, because it is a hub of the host, whose sockets are not slots` | A hub of the host (see Slots); logged once while it stays. |
| info | `hub skipped: <path>, <vid>:<pid>, because it is the USB3 half of a hub whose USB2 half could not be matched, and a USB3 port alone is not a slot` | A SuperSpeed hub without a trusted twin, for example the UH720's USB3 halves on a Raspberry Pi 4. Its USB2 half is still a hub with slots, without `usb3Twin`. |
| warn | `hub at <path> changed from <vid>:<pid> to <vid>:<pid>; the power settings of its slots start over` | `recordHub` found another hub at a recorded path. |
| warn | `udevadm not found: hotplug events are off, and devices are found by the sysfs scan every 30 s instead` | No `udevadm` on `PATH`. |
| warn | `udevadm monitor exited with code <n>; restarting it in <s> s`, `udevadm monitor exited on <signal>; restarting it in <s> s` | udevadm exited. |
| warn | `udevadm monitor failed: <message>; restarting it in <s> s` | Spawning it failed for another reason. |
| warn | `udevadm: <line>` | A line udevadm wrote to stderr. |
| error | `sysfs scan of <sysRoot> failed:` with the error | A read threw; the previous topology stays, and a scan asked for meanwhile still runs. |
| error | `device event listener failed:` with the error | The listener threw; the other events are still delivered. The server's listener does not throw: the board registry logs its own failures (below). |
| info | `board added: <id>, <family>[ <chip>], <kind> <value>, <type> in slot <slot> on <tty>`, e.g. `board added: c6-1a2b3c, esp esp32c6, mac 7c:df:a1:00:00:01, uart in slot 1-2.1:3 on /dev/ttyUSB0` | A new board was written. |
| info | `board <id>: <type> interface in slot <slot> on <tty>` | A known board came back, got another interface, or shows a re-enumerated one differently. |
| info | `board removed: <id> from slot <slot>` | A board's last interface is gone. |
| warn | `probe of <tty> in slot <slot> by the <family> driver failed: <message>`, e.g. `… failed: probe did not finish within 30 s`, or from the esp driver `… by the esp driver failed: esptool flash-id failed: Failed to connect to Espressif device: No serial data received.` and `… failed: esptool is not installed: the esp driver needs esptool 5 or later on PATH` (the esp driver's messages are in [The esp driver](#the-esp-driver)) | A probe failed or passed its deadline; the next driver, or generic-serial, follows. |
| warn | `eFuse baseline of board <id> failed: <message>` | The eFuse read of a board without a baseline failed; the board is `error`, detail `efuse_baseline_failed`. |
| warn | `board <id> in slot <slot> was replaced by board <id>; lease <lease> ends` | Another board turned up in the slot of a leased board that is away (see Replaced boards). |
| warn | `device ignored: <tty> in slot <slot>, because board <id> already has a <type> interface on <tty> in slot <slot>` | Two devices report the same strong fingerprint. |
| error | `board registry: <event type> failed:`, `board registry: probe of <tty> in slot <slot> failed:`, `board registry: re-enumeration window failed:`, `board registry:`, each with the error | A failure inside the registry (a database error, a call the lease engine refused); the next event is handled. |

On a platform other than Linux, `boardyard serve` starts no source and logs `device detection is off: it reads Linux sysfs and udev, and this is <platform>` ([the server technical document](server-technical.md#the-boardyard-command)).

## Tests

| Test file | What it covers |
|---|---|
| `packages/server/test/devices/topology.test.ts` | `readSysfs` on the fixture (devices, hub ports with their peers, only USB ttys, the interface number and driver; an empty snapshot without sysfs). `buildTopology` on it: the seven UH720 slots `1-2:2..4` and `1-2.1:1..4` and no `1-2:1`; the hubs' identity and USB3 twins, the USB3 halves not listed; the CP2102 at `1-2.1.3` in slot `1-2.1:3` with every field; an ESP32-S3 on UART (CH343) and native USB as two devices in `1-2:2` and `1-2:3` with their interface types; the FTDI adapter in a root port ignored and the USB stick absent; a device on the USB3 side (`2-2.1.4`) in slot `1-2.1:4`; a tty whose device is missing neither a device nor ignored. Two Raspberry Pi 4 trees on `FakeDeviceSource`, plus a two-chip VIA hub (`2109:2817`/`2109:0817`) in socket 1, which gets no twins although it shares the VL805's vendor: the UH720 in socket 2 without peer links (seven slots without twins, the VL805 and both USB3 halves skipped, a device on the USB3 side and one in a socket of the Pi ignored) and in socket 1 with the peers the kernel inherits from `usb1-port1` (no link trusted, seven slots). A peer of another vendor or on another SuperSpeed hub not trusted; a hub in a `hardwired` root port taken for the host's, one in a `hotplug` one-port root hub for the farm's. The capture from a Linux laptop: the seven slots with their twins, the hubs' identity, the CH340 board in `1-2.1:3`, nothing ignored or skipped, the `connect_type` values; its `udevadm monitor` log, parsed with `UdevMonitorParser`, has one tty `add` and `remove` per socket from left to right, each in a slot. The capture from a Raspberry Pi 4: the seven slots without twins, `1-1` (`2109:3431`) skipped as a hub of the host and `2-2`, `2-2.1` as USB3 halves without a trusted twin, nothing ignored, the CH340 board in `1-1.2.1:1`, the USB-Serial/JTAG board in `1-1.2.1:3` and the Arduino's `usb-cdc` in `1-1.2:4`, and `usb1-port1` ↔ `usb2-port1` as the only `peer` link, with `connect_type` `unknown` everywhere; its hotplug log, with an `add` and a `remove` of a tty in each of the seven sockets, each in a slot. The capture with the UH720 in the Pi's socket 1: the seven slots `1-1.1:2..4` and `1-1.1.1:1..4` without twins although every port of `1-1` and `1-1.1` has a `peer` (on `2-1` and `2-1.1`), `2-1` and `2-1.1` skipped, and the four boards in their slots. `parentPort`, `compareSlotIds`, `compareTtys`, `interfaceTypeOf`. |
| `packages/server/test/devices/fake-source.test.ts` | The events of `FakeDeviceSource`: hubs and slots at start, devices present at start after their hubs, `added` for a CP2102 at `1-2.1.3` with its log line, `removed` on unplug, the ESP32-S3 case, the USB3 side, a root-port device ignored and logged once, a re-enumeration with another VID/PID as `removed` then `added`, two ttys of one device, unplugging the UH720 (devices first, then both hubs), a port that becomes a slot when the hub behind it goes, a listener that throws, everything reported again on a start after `stop`, a skipped hub and a device in a socket of the host logged, nothing after `stop`. |
| `packages/server/test/devices/linux-source.test.ts` | `UdevMonitorParser` on the recorded log, split across chunks. `LinuxDeviceSource` on a copy of the fixture with a fake udevadm and `FakeClock`: the first scan before `start` resolves (and the ignored device logged); a udev event followed by a scan after `SETTLE_MS`, for an unplug and a plug into another port; a change without an event found by the periodic scan; restarts after an exit with 1 s then 2 s; no udevadm (`ENOENT`) with the periodic scan still working; udevadm's stderr logged; the whole first scan again on a start after `stop`; a scan asked for during one whose read failed still run; nothing after `stop`. |
| `packages/server/test/boards/identity.test.ts` | Board IDs of the form `<short chip>-<6 hex>`, the same for the same fingerprint and parsed by `BoardIdSchema`, another for a later attempt; the short chips; junk, short and repeated serials; `normalizeMac`; slot-bound fingerprints for devices without a unique serial (two slots, two fingerprints), roaming ones with a unique serial, a second interface of one device; `removalWaits`; `returningStatus`. |
| `packages/server/test/drivers/contract.test.ts` | `withDeadline`: the deadline passed to the driver and the result; the signal aborted and a `timeout` error at the deadline though the driver ignores it; `aborted` when the caller's signal fires; a driver's own error and a synchronous throw as `failed`; no timeout left behind. |
| `packages/server/test/drivers/esp/esptool.test.ts` | `parseChipInfo` on the esptool 5 `flash-id` outputs of an ESP32-C6 (chip `esp32c6`, its base MAC rather than its EUI-64, 4 MB, USB-Serial/JTAG), an ESP32, an ESP32-S3 and an ESP32-C3, on an esptool 4 banner, and on output without a chip; the board ID `c6-<6 hex>` from the probed MAC; ANSI escapes; flash sizes; versions; `failureOf`; `parseEfuseSummary` on the ESP32-C6 summary. `resetStrategy` and `resetInvocation` per interface type. `EspDriver` on a stand-in esptool: matching (the CH343 included, an FTDI adapter not) and the USB-Serial/JTAG fingerprint; a probe of the ESP32-C6 with its command line and one version check for two probes; a failed probe with esptool's error, a chip in Secure Download Mode, and one whose output names no chip; an ESP8266 refused; `esptool version` failing or printing no version, esptool 4 refused, esptool missing; the command lines of `reset`, `enterBootloader` and `erase`; `eraseRegion` and `readFlash` with their command lines and a short read refused; `failure` `verify` and `connect` told apart from other failures, for esptool and espefuse; `flash` with each part in a temporary file at its offset, the directory removed afterwards, the resets of `flash` over USB-Serial/JTAG and `usb-cdc`, `--baud 460800` and `--after no-reset` with `reset: false`, an empty image refused; `resetLines` on a UART bridge, read by the auto-reset model of plan KTD9 as the reset they are, and none on native USB; `readEfuse` and its command line, espefuse failing with its error, and espefuse writing no file; a `303a:1001` serial that is not a MAC; the MAC of a chip without an EUI-64; an esptool that hangs past the timeout killed with a `timeout` error, and one that ignores `SIGTERM` killed with `SIGKILL`. |
| `packages/server/test/api/flash.test.ts` | The flash and reset of plan U13 on `FakeDriver`: `flash` with `reset: false` and the line sequence on the open port, the classic sequence for a bootloader reset, `reset` through the driver when `lines: false`, a failed write, `flasher_args.json` paths outside the build directory refused before the driver runs ([the API technical document](api-technical.md#tests)). |
| `packages/server/test/drivers/esp/image.test.ts` | `parseFlasherArgs` and `imageFromBuild` on an ESP-IDF build directory (offsets and files, ordered by offset; paths with `./` and backslashes); a file missing from the upload, no `flasher_args.json`, files that are not ESP-IDF's; a build for another chip. `image_rejected` for an entry marked `encrypted`, for `--encrypt`, and for images signed for Secure Boot v2 with RSA and with ECDSA, alone and inside a build, all allowed with `efuseWritable`; a tampered block and a plain `.bin` accepted. `payload_too_large` over the limit, a part past the end of the flash, overlapping and empty parts, offsets up to `0xffffffff`. |
| `packages/server/test/boards/registry.test.ts` | `BoardRegistry` on `FakeDeviceSource.uh720()`, `FakeDriver`, the lease engine and `FakeClock`: a board never seen gets `c6-<6 hex>`, `board.added` in `probing`, then `free`, its eFuse baseline and log line; a tty no driver matches as an unidentified generic-serial board without a probe; a failed probe and a probe past its deadline (aborted) as generic-serial `unidentified`; a known board `probing` during its probe after a replug and `offline` again when the probe finds another; a failed eFuse baseline as `error`, and read again when a native board comes back; a board replugged into another slot keeping its ID and tags, with `board.removed` and a second `board.added`; two CH340 boards without a serial with two IDs and a new ID after a move; a strong generic-serial fingerprint found again in another slot; a free native board taken out at once and linked back without a probe; `reconcile` marking an absent board `offline`; a restart in the middle of a CH340 board's cleanup keeping the board `cleaning` until its probe links it (no `offline` or `probing` in between, the cleanup not started twice), and making it `offline` when the probe finds another board or the device leaves the queue or stays away; the `cleaning` board chosen as the candidate over an older board of the same slot; no eFuse baseline read (and no `probing`) for a `cleaning` board without one; `awaitsProbe` false after `stop`; a DevKit on UART and native USB at startup as one board with two interfaces and one probe; the board kept on its UART when the native interface goes. During a lease: a native board back within 10 s without `board.removed` (`reenumerating` meanwhile), nothing emitted when it comes back on the same tty, another VID/PID as the same board with `board.interface_changed` and its `lease_id` column (AE1), `board_removed` after 10 s without a cleanup started, a UART board's lease ended at once, `board_replaced` for another MAC in the window and for another board in the slot of a leased board that is away, a held board back in its hold without a probe. A queued probe dropped on removal, a probe that continues after a re-enumeration and one discarded after 10 s, a probe that ends while its device is away (dropped when the device stays away, with the candidate `offline` and not present; applied to the new tty when it comes back, with `board.removed` on the next unplug), nothing written or logged as an error when the registry stops during a probe, and a probe whose device is away aborted at stop without waiting for its deadline, the window of a driver operation. Cleanup's hooks: `replaceBoard` taking the board `offline` and adding the board a new probe finds on its device, and `busy` keeping a removed interface waiting. `GET /boards` through `startServer`: the plugged boards with their tty, capabilities from the driver, and an unplugged board `offline` with no tty. |
| `packages/server/test/devices/hubs.test.ts` | `recordHub`: a new hub and its slots once, with the slot defaults; another hub at the same path replacing the identity and starting its slots' backend, verdict and state over. `startServer` with `FakeDeviceSource.uh720()`: hubs and slots in the database with their USB3 twins, the log lines of hubs and devices (the first scan before the `listening on` line), the warning for a replaced hub across a restart, nothing after `close`. |

There are four fixtures, each a `sys/` tree (attribute files and relative symlinks, laid out like the kernel's) with a `README.md` that lists what it holds, and all but the Raspberry Pi's socket 1 capture with a `udevadm-monitor.txt`. `packages/server/test/fixtures/sysfs-uh720-captured/` was captured on a Linux laptop with the UH720 and one ESP32 (CH340) board. `packages/server/test/fixtures/sysfs-rpi4-uh720-captured/` was captured on the Raspberry Pi 4 with the UH720 in its socket 2 and three boards (CH340, USB-Serial/JTAG, an Arduino's `usb-cdc`), with made-up USB serials; its `udevadm-monitor.txt` has a board's tty in each of the seven sockets. `packages/server/test/fixtures/sysfs-rpi4-uh720-socket1-captured/` was captured there with the UH720 in socket 1 and four boards, for the `peer` links the kernel draws across the hub's chips. `packages/server/test/fixtures/sysfs-uh720/` is written by hand after the spec's port map, for what one board on that laptop cannot show (an ESP32-S3 on two connectors, an adapter in a root port, a USB3-side device); its hub tree matches the laptop's capture ([the decision](../decisions/boards.md#the-uh720-fixture-is-written-by-hand-until-it-is-captured-on-the-rpi)). `packages/server/test/fixtures/capture-sysfs.sh` copies the same files from a real host, and puts a `.keep` in every directory it leaves empty, because git keeps no empty directory.

The esp driver's fixtures each have a `README.md` that says where every file comes from. `packages/server/test/fixtures/esptool/` holds `flash-id` outputs of an ESP32, -S3, -C3 and -C6 recorded on the Raspberry Pi with esptool 5.7.0 (MACs made up), and of an ESP8266 written after its format strings, since none was recorded while one was on the farm ([the decision](../decisions/boards.md#the-esptool-outputs-are-written-from-esptools-source-until-recorded-on-the-rpi)), the stdout and stderr of an esptool connection failure, of `flash-id` on an ESP32-C3 in Secure Download Mode and of a port that goes away during a run (written the same way), and of a port that does not exist (recorded from esptool 5.7.0), an ESP32-C6 eFuse summary that `espefuse --chip esp32c6 --virt summary --format json` 5.7.0 wrote, and `fake-esptool.ts`, the stand-in for esptool and espefuse: `node fake-esptool.ts <log> <answer> …` logs its arguments (and the size of each that is a file) as a JSON line, then prints a version, a fixture (and its `.stderr.txt` on stderr) with an exit code, writes an eFuse summary to the file after `--file`, or hangs. `packages/server/test/fixtures/images/` holds an ESP-IDF build directory for an ESP32-C6 (`flasher_args.json` with small stand-in images), a `flasher_args.json` with every entry `encrypted`, and an app signed by `espsecure sign-data --version 2` 5.7.0 with throw-away RSA-3072 and ECDSA-P256 keys, next to the unsigned app.

Not covered by the tests: the esp driver with a real esptool on real hardware, and the board registry against real re-enumeration timing. On a Raspberry Pi 4 with esptool 5.7.0, `GET /boards` showed the right chip, MAC and a `flashSize` of 4194304 for an esp32 on a CH340 (`recoverable: true`) and an esp32c3 and esp32c6 on USB-Serial/JTAG only (`recoverable: false`), and resets and bootloader entries through the lease routes and cleanup worked on both kinds of interface ([the checklist](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7315537498)). esptool through the tunnel could not connect to a USB-Serial/JTAG board right after a bootloader reset until #60. The cause was not re-enumeration: the port was open when the reset answered, and the server flushed the chip's SYNC answers each time pySerial sent the unchanged baud rate again ([the decision](../decisions/server.md#a-baud-change-keeps-the-bindings-flush-the-port-skips-a-rate-it-already-has-and-the-transport-reads-first)). With that fixed, esptool on the Pi connected to the esp32c3 on the first SYNC right after `POST /leases/:id/reset {"mode":"bootloader"}` and wrote an image through the tunnel without waiting. Two esp32s3 boards with 16 MB of flash showed `esp32s3`, their MAC and a `flashSize` of 16777216: one on a CH343 (`recoverable: true`), through which esptool with its own reset wrote an image through the tunnel, and one plugged in through a CH340 and its native USB, which became one board with both interfaces. The probe through the CH340 reset that chip with EN, and its native USB port went away and came back, which esptool's `usb-reset` never caused on the esp32c3 and esp32c6 ([part 5](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7355350594)). TODO(owner): the bootloader reset through `POST /leases/:id/reset` followed by esptool through the tunnel on the first SYNC, as on the esp32c3 above, on an esp32s3's USB-Serial/JTAG (tracked in #47). TODO(owner): that board's CH340 holds EN low while RTS is asserted, whatever DTR is, and a port the server opens keeps the RTS the kernel asserts on open (`LogicalPort` sets no lines until something asks), so the healthcheck heard no heartbeat through the CH340, its cleanup ended `no idle firmware heartbeat within 15 s` and the board went `error`; it stayed `free` on its native USB alone (#86). On an esp32s3 whose app put its console on the USB-OTG peripheral (`303a:0009`, the MAC as USB serial), the board was found again as `usb-cdc` by that serial after a probe that reset it twice; the driver's `normal` reset through a lease made the device leave the bus for about 0.4 s and come back as another `ttyACM`, with the lease going on and the app's output back, and `bootloader` left the device on the bus with the app stopped ([part 6](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7355688784)). TODO(owner): a cleanup on that `usb-cdc` board ended `error` at the eFuse step, once with `espefuse summary failed: serial.serialutil.PortNotOpenError: …` as espefuse's own reset re-enumerated the port, and once with `board <id> has no interface present` right after the probe's reset (#88). An Arduino sketch on an esp32s3 with USB-OTG (TinyUSB) enumerated as `303a:1001` (product `ESP32S3_DEV`, the MAC without colons as serial), so `interfaceTypeOf` made it `usb-serial-jtag` and the driver's `usb-reset` never reached it: the healthcheck's probe and the idle flash failed with `No serial data received` and the board went `unreachable`; a 1200 baud touch by hand restarted it into the ROM's download mode ([part 7](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7356977463)). TODO(owner): tell such a device from USB-Serial/JTAG and recover it with a 1200 baud touch (#89). Also not covered: a real `udevadm` and a real kernel. They were checked once by hand on that laptop: `LinuxDeviceSource` with the real `udevadm`, and `boardyard serve` in a `node:24` container with `--network host` and `/run/udev` mounted read-only, logged one `device added` and one `device removed` per socket, found the board again after a restart, and wrote the two hubs and seven slots; the same held on a Raspberry Pi 4 with the image of the reference `docker-compose.yml` on an empty volume: it logged `hub skipped: 1-1, …` and the UH720's USB3 halves `2-2` and `2-2.1` as `hub skipped`, `hub added` for `1-1.2` and `1-1.2.1` with their seven slots, a `device added` and a `board added` for each of seven boards, and the `hub` and `slot` tables held those two hubs and seven slots ([part 5](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7355350594)); on a Raspberry Pi 4 the server ran with the real `udevadm` and kernel through physical replugs: each logged `device removed` and `device added`, a native-USB board came back on another `ttyACM` number in the same slot, an ESP32 on a CH340 was found again by its MAC, a board in a socket of the Pi was `device ignored`, and the UH720's USB3 halves were `hub skipped` ([the checklist](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7315537498)); in a later run, with the ESP32 moved from the first socket to the fourth, fifth and sixth and back and the boards in the second, third and seventh replugged, the server logged each device added under its slot's name ([part 4](https://github.com/mateuszsikora/boardyard/issues/47#issuecomment-7347592161)). The tests also leave out the default `spawnMonitor` and `boardyard serve` choosing the Linux source (they call `startServer`), both of which these runs used, and a failing `readSysfs` (it catches its own read errors; the test injects a failing `read`).

## See also

- [Boards and slots](boards-user.md), the user document.
- [Board and device decisions](../decisions/boards.md).
- [The server technical document](server-technical.md#topology): the `hub` and `slot` tables.
- `docs/spec.md`, "Hardware and environment" (the UH720 port map) and "Board detection and identity".

A board cycling under a lease, or unplugged from a slot the server switched off, follows the [power return rules](power-technical.md). Losing the interface alone leaves the lease in place. The registry checks a returning device through discovery and the power operation verifies the fingerprint in the original slot before resuming the lease.


During a power return, the registry keeps a returning CDC interface in the pinned slot separate from identified boards until the ESP driver reads the chip fingerprint. This also applies when the firmware supplies a unique USB serial string, since the stored ESP fingerprint is a MAC. The lease item’s pinned slot determines which board to verify. When the fingerprint matches, the registry reports the changed interface to the existing serial recording. When discovery identifies another board in the pinned slot, the original lease ends even if another interface of the original board is present.


A successful CDC MAC read remains valid through the final `flash-id` reset for the re-enumeration grace period (10 s by default). In the same slot and USB path, the CDC interface can return directly or through a USB-Serial/JTAG ROM interface that reports the probed MAC. Returning firmware must match the verified interface type and number, VID/PID and USB serial. The tty name and enumeration number may change. A different CDC descriptor during the power operation requires fresh identification. A conflicting ROM MAC cannot establish continuity.

The lease retains the verified CDC descriptor and its expiry after the power response. When both USB events arrive after HTTP success, the ordinary lease re-enumeration window uses that descriptor to reconnect the existing tunnel. Intermediate ROM appearances do not extend the expiry. Ending the lease clears the association.


A successful MAC read on USB-Serial/JTAG also starts the final re-enumeration grace period. If the ROM tty disappears after HTTP success and a new CDC tty appears on the same USB path during that period, the server pins the original slot again and reads the MAC through CDC. The firmware’s USB serial and the chip MAC identify different things. The CDC tty joins the existing tunnel only after the MAC matches. A confirmed mismatch ends the lease as `board_replaced`.

## Simulated boards

Physical-device reconciliation skips the sim family. The virtual board fingerprint kind is `sim-mac`, keeping its ID and history independent of a physical board with the same MAC. See [simulated boards](sim-boards-technical.md).
