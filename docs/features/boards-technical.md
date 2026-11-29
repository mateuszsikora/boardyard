# Boards and slots: technical

How `packages/server/src/devices/` turns the kernel's USB devices and ttys into slot-addressed device events: the snapshot of the USB tree read from sysfs, the topology that names slots (`1-2.1:3`) and applies the UH720 rules (a port that leads to a hub is not a slot, a USB3 port is never a slot of its own and is named after its USB2 twin when the kernel's link between them can be trusted, the host's own sockets are not slots), the sources that produce events (the Linux one with `udevadm monitor`, and a fake for tests), and the hub and slot rows recorded on first sight (plan U5, plan R1, plan KTD5). What a user sees is in [the boards user document](boards-user.md).

The events reach the server log and the `hub` and `slot` tables. Nothing turns a device into a board yet: there is no driver or board registry, and `GET /boards` is still built from the `board` table alone ([the decision](../decisions/api.md#the-board-list-is-built-from-the-database-until-drivers-report-boards)).

## Data flow

| Module | What it holds |
|---|---|
| `src/devices/topology.ts` | The snapshot types (`UsbSnapshot`, `UsbDeviceNode`, `UsbPortNode`, `TtyNode`), the topology types (`Topology`, `HubInfo`, `SlotInfo`, `SerialDevice`, `IgnoredDevice`, `SkippedHub`), `buildTopology(snapshot)`, `interfaceTypeOf`, `UART_BRIDGES`, `HUB_CLASS`, `HOST_HUB_REASON`, `UNPAIRED_USB3_REASON`, `EMPTY_SNAPSHOT`, `EMPTY_TOPOLOGY`, and the helpers `parentPort`, `childPath`, `interfaceDevice`, `isRootHub`, `portRef`, `splitPortRef`, `compareSlotIds`, `compareTtys`. Pure. |
| `src/devices/sysfs.ts` | `readSysfs(sysRoot = "/sys")`, which reads a `UsbSnapshot`, and `SYSFS_ROOT`. |
| `src/devices/source.ts` | The `DeviceSource` interface, the events (`DeviceEvent`, `HubEvent`, `SourceEvent`, `SourceListener`), `diffTopology`, `TopologyTracker`, `deliver`, and the log lines `describeEvent`, `describeIgnored` and `describeSkipped`. |
| `src/devices/linux-source.ts` | `LinuxDeviceSource`, `UdevMonitorParser`, `UDEVADM_MONITOR_ARGS`, `SYSFS_RESCAN_INTERVAL_MS`, `SETTLE_MS`, `UDEVADM_RESTART_MIN_MS`, `UDEVADM_RESTART_MAX_MS`, and the types `MonitorProcess`, `LinuxDeviceSourceOptions`, `UdevEvent`. |
| `src/devices/fake-source.ts` | `FakeDeviceSource` and its `FakePlug` and `FakeHub` inputs. |
| `src/devices/hubs.ts` | `recordHub(repo, hub, now)` and its result `HubRecord`. |

Both sources hold a `TopologyTracker`. Every time they have a new `UsbSnapshot` (a sysfs scan, or a change a test makes), `tracker.apply(snapshot)` builds its `Topology`, logs every newly ignored device with `describeIgnored` and every newly skipped hub with `describeSkipped`, and returns `diffTopology(previous, next)`; the source hands those events to its listener with `deliver`, which logs a listener that throws as `device event listener failed:` with the error and goes on with the next event. A scan at startup, a hotplug event and a periodic scan therefore produce the same events.

`startServer` starts the source it is given in `StartOptions.devices` after the lease engine, logs every event with `describeEvent` at `info`, and calls `recordHub` for every `hub-added` ([the server technical document](server-technical.md#startup-and-shutdown)). `boardyard serve` gives it a `LinuxDeviceSource` on Linux and none elsewhere.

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

On the UH720 of the spec's port map (in root port 2 of a host whose USB2 and USB3 root hubs have four paired ports) the result is the hubs `1-2` and `1-2.1` (`0bda:5411`, USB3 twins `2-2` and `2-2.1`, `0bda:0411`) and the seven slots `1-2:2`, `1-2:3`, `1-2:4`, `1-2.1:1` to `1-2.1:4`; `1-2:1` leads to `1-2.1`. On a Raspberry Pi 4 with the UH720 in socket 2 the slots are `1-1.2:2..4` and `1-1.2.1:1..4`, with no USB3 twins: `usb2-port2` has no peer (`usb1` has one port), so `2-2` and `2-2.1` have no links and are skipped. In socket 1 the kernel links `2-1` (the UH720's first chip, USB3) to `1-1` (the VL805) and `2-1.1` to `1-1.1` (the two chips crossed); neither link is trusted, because `usb1-port1` leads to the VL805, a hub of the host, so the chain of trust breaks at `usb2:1` whatever the vendors. This matters for hubs built on VIA chips (VL817 and others), which share the VL805's vendor ID `2109`. The slots are `1-1.1:2..4` and `1-1.1.1:1..4`, again without twins. The first case was checked on real hardware: a Linux laptop (Intel xHCI) with the UH720 in root port 2 has exactly the links above (`usb1-port2` ↔ `usb2-port2`, each port of `1-2` and `1-2.1` ↔ the same port of `2-2` and `2-2.1`), `connect_type` `hotplug` on the root port and `unknown` on the hub's ports, and the seven slots with their twins (`packages/server/test/fixtures/sysfs-uh720-captured/`). The Raspberry Pi 4 cases are not checked yet. TODO(owner): confirm both on the RPi (`ls -l /sys/bus/usb/devices/*/*-port*/peer` and `cat /sys/bus/usb/devices/usb1/1-0:1.0/usb1-port1/connect_type`). Tracked in #47.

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
- A hub path recorded with another VID/PID is a different hub at the same place: the row gets the new VID/PID and `first_seen_at` = `now`, and every slot of that hub starts over as a new slot does: `power_backend` `none`, `power_verdict` `unverified`, `power_verdict_at` null, `power_state` `unknown`, because what was learnt about power holds for one hub ([the decision](../decisions/boards.md#a-different-hub-at-a-recorded-path-starts-its-slots-power-over)). `startServer` then logs a warning (see Failure modes).
- Each slot is inserted (`first_seen_at` = `now`, the defaults of [the `slot` table](server-technical.md#topology)) unless its ID exists; an existing one gets the current `usb3_twin`. Slot rows are never deleted, since boards and their history refer to them, so a port that leads to a hub today may still have the row it got when it was a slot.

It returns `{ created, replaced, newSlots }`. The writes are synchronous and run on the event loop between the lease engine's commands, which are synchronous too, so they never interleave with one; the engine does not read `hub` or `slot` yet.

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

`LinuxDeviceSourceOptions`: `sysRoot` (default `/sys`), `logger` (default `consoleLogger`), `clock` (default `systemClock`; timers are unref'd), `spawnMonitor` (default spawns `udevadm`), `rescanIntervalMs` (default 30000), `settleMs` (default 100), `read` (default `readSysfs`). `LinuxDeviceSource.scan()` is public so tests can run a scan and wait for it.

## Configuration

No environment variable. The Linux source needs, inside the container: `/sys` (Docker mounts it read-only, which is enough), `udevadm` on `PATH` with `/run/udev` mounted read-only, and the host network namespace, since udev's events reach `udevadm monitor` over netlink (plan KTD5). The ttys themselves are opened by later units and need `/dev` and the device cgroup rules of plan U20.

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
| error | `device event listener failed:` with the error | The listener threw (in the server: `recordHub` failed); the other events are still delivered. |

On a platform other than Linux, `boardyard serve` starts no source and logs `device detection is off: it reads Linux sysfs and udev, and this is <platform>` ([the server technical document](server-technical.md#the-boardyard-command)).

## Tests

| Test file | What it covers |
|---|---|
| `packages/server/test/devices/topology.test.ts` | `readSysfs` on the fixture (devices, hub ports with their peers, only USB ttys, the interface number and driver; an empty snapshot without sysfs). `buildTopology` on it: the seven UH720 slots `1-2:2..4` and `1-2.1:1..4` and no `1-2:1`; the hubs' identity and USB3 twins, the USB3 halves not listed; the CP2102 at `1-2.1.3` in slot `1-2.1:3` with every field; an ESP32-S3 on UART (CH343) and native USB as two devices in `1-2:2` and `1-2:3` with their interface types; the FTDI adapter in a root port ignored and the USB stick absent; a device on the USB3 side (`2-2.1.4`) in slot `1-2.1:4`; a tty whose device is missing neither a device nor ignored. Two Raspberry Pi 4 trees on `FakeDeviceSource`, plus a two-chip VIA hub (`2109:2817`/`2109:0817`) in socket 1, which gets no twins although it shares the VL805's vendor: the UH720 in socket 2 without peer links (seven slots without twins, the VL805 and both USB3 halves skipped, a device on the USB3 side and one in a socket of the Pi ignored) and in socket 1 with the peers the kernel inherits from `usb1-port1` (no link trusted, seven slots). A peer of another vendor or on another SuperSpeed hub not trusted; a hub in a `hardwired` root port taken for the host's, one in a `hotplug` one-port root hub for the farm's. The capture from a Linux laptop: the seven slots with their twins, the hubs' identity, the CH340 board in `1-2.1:3`, nothing ignored or skipped, the `connect_type` values; its `udevadm monitor` log, parsed with `UdevMonitorParser`, has one tty `add` and `remove` per socket from left to right, each in a slot. `parentPort`, `compareSlotIds`, `compareTtys`, `interfaceTypeOf`. |
| `packages/server/test/devices/fake-source.test.ts` | The events of `FakeDeviceSource`: hubs and slots at start, devices present at start after their hubs, `added` for a CP2102 at `1-2.1.3` with its log line, `removed` on unplug, the ESP32-S3 case, the USB3 side, a root-port device ignored and logged once, a re-enumeration with another VID/PID as `removed` then `added`, two ttys of one device, unplugging the UH720 (devices first, then both hubs), a port that becomes a slot when the hub behind it goes, a listener that throws, everything reported again on a start after `stop`, a skipped hub and a device in a socket of the host logged, nothing after `stop`. |
| `packages/server/test/devices/linux-source.test.ts` | `UdevMonitorParser` on the recorded log, split across chunks. `LinuxDeviceSource` on a copy of the fixture with a fake udevadm and `FakeClock`: the first scan before `start` resolves (and the ignored device logged); a udev event followed by a scan after `SETTLE_MS`, for an unplug and a plug into another port; a change without an event found by the periodic scan; restarts after an exit with 1 s then 2 s; no udevadm (`ENOENT`) with the periodic scan still working; udevadm's stderr logged; the whole first scan again on a start after `stop`; a scan asked for during one whose read failed still run; nothing after `stop`. |
| `packages/server/test/devices/hubs.test.ts` | `recordHub`: a new hub and its slots once, with the slot defaults; another hub at the same path replacing the identity and starting its slots' backend, verdict and state over. `startServer` with `FakeDeviceSource.uh720()`: hubs and slots in the database with their USB3 twins, the log lines of hubs and devices (the first scan before the `listening on` line), the warning for a replaced hub across a restart, nothing after `close`. |

There are two fixtures, each a `sys/` tree (attribute files and relative symlinks, laid out like the kernel's) with a `udevadm-monitor.txt` and a `README.md` that lists what it holds. `packages/server/test/fixtures/sysfs-uh720-captured/` was captured on a Linux laptop with the UH720 and one ESP32 (CH340) board. `packages/server/test/fixtures/sysfs-uh720/` is written by hand after the spec's port map, for what one board on that laptop cannot show (an ESP32-S3 on two connectors, an adapter in a root port, a USB3-side device); its hub tree matches the capture ([the decision](../decisions/boards.md#the-uh720-fixture-is-written-by-hand-until-it-is-captured-on-the-rpi)). `packages/server/test/fixtures/capture-sysfs.sh` copies the same files from a real host, and puts a `.keep` in every directory it leaves empty, because git keeps no empty directory.

Not covered by the tests: a real `udevadm` and a real kernel. They were checked once by hand on that laptop: `LinuxDeviceSource` with the real `udevadm`, and `boardyard serve` in a `node:24` container with `--network host` and `/run/udev` mounted read-only, logged one `device added` and one `device removed` per socket, found the board again after a restart, and wrote the two hubs and seven slots; the Raspberry Pi 4 is left to plan U21's hardware checklist. The tests also leave out the default `spawnMonitor` and `boardyard serve` choosing the Linux source (they call `startServer`), both of which that run used, and a failing `readSysfs` (it catches its own read errors; the test injects a failing `read`).

## See also

- [Boards and slots](boards-user.md), the user document.
- [Board and device decisions](../decisions/boards.md).
- [The server technical document](server-technical.md#topology): the `hub` and `slot` tables.
- `docs/spec.md`, "Hardware and environment" (the UH720 port map) and "Board detection and identity".
