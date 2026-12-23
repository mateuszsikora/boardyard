# boardyard — specification

26 Nov 2026 · @ms

> English translation of the original (Polish) specification. Decisions made while planning that refine or settle items in this spec are recorded in the implementation plan, `docs/plan.md`; where the two disagree, the plan is newer.

## Goal and scope

boardyard is a hands-off farm of development boards on a Raspberry Pi: you plug a board into the hub, and agents on the local network can reserve it, flash firmware, and talk to it as if it were connected locally. The primary audience is AI agents and test scripts (e.g. comparing an ESP32 simulator against real silicon); the secondary audience is a human using the UI.

### In scope for v1

- Automatic board detection (hotplug) without editing configuration.
- A board list with status, type, tags, and queue.
- Reservation (lease) with a FIFO queue, renewal, and release on inactivity.
- "Native-like" serial access through an RFC2217 tunnel, plus server-side flashing.
- Per-port power control (uhubctl) without losing the session.
- A single user, API tokens for agents, a web UI.
- A CLI and an MCP server for agents.

### Out of scope for v1

- Multiple users, roles, per-board permissions.
- Access from outside the local network.
- JTAG/OpenOCD (designed as an extension, see section Board access).
- USB/IP.
- Multiple hosts (several RPis in one farm).
- Webhooks (stage 2) and MQTT (not planned).

**Design principle: zero hardware modifications.** Installation is: start the container, create an account, generate a token, plug in boards. Anything that requires soldering or wires to board pins (e.g. reset via GPIO) is out of scope.

**Publication:** the project starts as a private GitHub repository and will eventually be public, so installation and updates must work for strangers who don't know this setup. MIT license. esptool (GPLv2) and other GPL tools are invoked as separate processes, not imported as libraries, so they do not affect the project's license.

## Existing solutions

We build our own: the core (lease, queue, remote serial, and power) exists in labgrid and Jumpstarter, but none of them offers zero configuration, native ESP USB support, or a UI with tokens at the weight of a single RPi.

| | labgrid | Jumpstarter | PlatformIO Remote | boardyard |
|---|---|---|---|---|
| Lease / queue / timeout | reservations by tags, expire without refresh | lease with states Pending/Ready/Unsatisfiable | none | yes |
| Board configuration | manual (YAML) | manual (YAML) | none, just plug in | none, chip auto-detection |
| Native USB S3/C3/C6 (re-enumeration) | no | no | no | yes |
| Web UI + tokens | no | no (auth via Kubernetes) | PlatformIO account | yes |
| Infrastructure | coordinator + exporter | sharing requires Kubernetes | PlatformIO cloud | one process on the RPi |
| ESP32 | via generic serial resources | ready-made driver (esptool as a library) | via PlatformIO | esp driver |
| MCP for agents | community labgrid-mcp | none | none | built in |

- MCP servers for local boards (e.g. ESP-IDF Tools MCP, platformio-mcp, nff) assume the board is attached to the agent's machine. They can run client-side on top of the RFC2217 tunnel.
- Patterns we adopt: lease states from Jumpstarter (Unsatisfiable = `no_matching_board`), tag selectors from labgrid.

## Hardware and environment

The host is a Raspberry Pi 4 with a TP-Link UH720. Cubieboard2 is ruled out: 32-bit ARMv7, 1 GB RAM, USB 2.0 only, and fading Armbian support.

| Item | Choice | Notes |
|---|---|---|
| Host | Raspberry Pi 4 | Raspberry Pi OS Lite 64-bit |
| Hub | TP-Link UH720 (2× Realtek 0bda:5411/0411 cascaded, 7 data ports) | 12V/4A power supply; all ports report ppps |
| Per-port power | uhubctl | The UH720 does not cut VBUS at all (test 2026-11-26: both controllers, a single port and the whole controller; the ESP keeps running). It only disconnects data |
| Power fallback | A second hub from the uhubctl compatibility list (e.g. Rosonway RSH-518C or RSH-A37S, UUGear MEGA4) for boards that need power control | The UH720 stays for the remaining boards with backend `none` |
| Data | Docker volume on a writable partition, `/data` | SQLite, serial logs |

UH720 port map:

- 1-2 ports 2–4 and 1-2.1 ports 1–4 are the 7 physical sockets.
- 1-2 port 1 leads to the second controller. Turning it off cuts 4 sockets at once, so it is not exposed as a board port.
- The USB 3.0 side (2-...) is a twin of the USB 2.0 side; uhubctl switches both automatically.

## System

The farm runs as a Docker container; the host is only Docker, Avahi, and a watchdog.

### Container

- `restart: unless-stopped` and an HTTP healthcheck; persistent data in the `/data` volume (SQLite, logs, configuration).
- `network_mode: host`: needed for mDNS, udev events (netlink), the WiFi access point, and Bluetooth.
- USB access with hotplug: bind `/dev` and `/run/udev` (read-only) plus `device_cgroup_rules` for ttyUSB, ttyACM, and USB devices (uhubctl), instead of `privileged: true`. The exact set to be confirmed during implementation.
- WiFi AP and Bluetooth: `NET_ADMIN` and access to the host's BlueZ over D-Bus; details in section Network resources.

### Host (my setup, not a project requirement)

- Raspberry Pi OS Lite 64-bit, optionally a read-only root, with `/var/lib/docker` and the volume on a writable partition.
- Hardware watchdog via systemd (`RuntimeWatchdogSec=`).
- mDNS via the host's Avahi: `boardyard.local`.

### Releases and updates

- Semver, Conventional Commits, CHANGELOG and GitHub Releases generated automatically (e.g. release-please).
- GitHub Actions builds a multi-arch image (linux/arm64, linux/amd64) on tag `vX.Y.Z` and publishes it to GHCR with tags `X.Y.Z`, `X.Y`, `X`, and `latest`.
- A reference `docker-compose.yml` in the repo; updating is `docker compose pull && docker compose up -d`. Automatic updates (e.g. Watchtower) are the user's choice, not part of the project.
- The UI shows "new version available" based on GitHub Releases; the check can be disabled.
- Database migrations run at startup, preceded by a copy of the SQLite file.
- An update does not end leases: they are restored from the database after the new version starts (see Server restart). The UI shows how many leases are running before you start the update.

## Concepts

| Concept | Meaning |
|---|---|
| Slot | A physical hub socket, e.g. `1-2.1:3`. Stable, assigned at startup from the USB topology. |
| Board | A device in a slot, with a hardware fingerprint (MAC, USB serial) and a driver. ID: `<family>-<fingerprint hash>`, e.g. `c6-a1b2c3`. |
| Driver | A module handling a board family: detection, identification, reset, flash. |
| Capabilities | What the board can do: `serial`, `reset`, `bootloader`, `flash`, `power`, `jtag`. |
| Tags | Labels assigned in the UI, e.g. `psram`, `bme280@i2c`. Used in selectors. |
| Selector | A description of the requested board: `boardId` or `{family, chip, tags}`. |
| Lease | Exclusive, time-limited access of one token to one board. Single-use ID; it cannot be revived. |
| Ticket | A place in the queue for a selector. Requires a heartbeat. Turns into a lease when granted. |
| Tunnel | An authenticated WebSocket connection between the CLI and the server, carrying RFC2217 for one lease. |
| Token | An API key generated in the UI, assigned to a named client (e.g. `laptop-claude`). |

## Board detection and identity

A board's identity is a pair: slot (where it is) and fingerprint (what it is). CH340 has no serial number, and cheap CP2102s often report `0001`, so the USB serial alone is not enough.

### Flow after plug-in

1. A udev `add` event for a tty or USB device; the server derives the slot from the USB path.
2. Drivers try to match the device by VID/PID, in order from the most unambiguous.
3. The matching driver performs identification (probe) and returns: family, chip, fingerprint, capabilities.
4. The slot already has a board with the same fingerprint: it is the same board (it returns to its lease if one was active).
5. A fingerprint different from before: a new board; the old one disappears from the slot, and its lease is revoked with reason `board_replaced`.
6. Probe failed: the board is added as `generic-serial` with status `unidentified`.

### Drivers

| Driver | Match | Identification | Capabilities |
|---|---|---|---|
| esp | Espressif `303a:*`, CP210x `10c4:ea60`, CH340 `1a86:7523`, CH9102 `1a86:55d4`, CH343 `1a86:55d3` | esptool `chip_id` / `read_mac` | serial, reset, bootloader, flash, power, (jtag) |
| avr | Arduino `2341:*`, `2a03:*`, CH340 after a failed esp probe | avrdude signature read | serial, reset (DTR), flash, power |
| rp2040 | `2e8a:*` | USB serial (unique), BOOTSEL mode | serial, bootloader, flash (picotool), power |
| generic-serial | any other tty | none | serial, power |

- The driver contract is shared: `match`, `probe`, `reset`, `enterBootloader`, `flash`, optionally `erase`. A new family is a new module, with no changes elsewhere.
- `sim` is the one family without a driver of its own: its boards are simulated ESP chips, which the esp driver drives through the esp32sim transport instead of a tty (section Virtual boards), and only selectors that name the family get them.
- Probe resets the board. We run it only on plug-in and in the healthcheck of free boards, never under an active lease.
- For native USB (S3, C3, C6) the fingerprint is the MAC, and the device disappears and comes back on reset. A `remove` event during a driver operation does not remove the board; we wait up to 10 s for it to return in the same slot. TODO(owner): on a Raspberry Pi 4 an ESP32-C3 and -C6 kept their USB-Serial/JTAG port through esptool's resets (#47); only firmware with its own USB stack is known to re-enumerate.
- Physically moving a board to another slot gives it a new slot identity, but UI tags are bound to the fingerprint, so they follow the board.

### Firmware that takes over native USB

On S3, C3, and C6, flashed firmware can disable USB-Serial/JTAG, repurpose its pins as GPIO, or expose its own USB device (TinyUSB CDC, HID) with a different VID/PID. A board without a UART port is then unreachable remotely: a power cycle boots the same firmware, and download mode requires pressing BOOT.

- `/boards` and the UI show each board's interfaces (`uart`, `usb-serial-jtag`) and the flag `recoverable: true` when the board has a UART port with a bridge.
- A new USB device in the same slot during a lease is treated as the same board, even with a different VID/PID. The agent receives a `board.interface_changed` event, and the tunnel switches to the new serial port if there is one.
- A board that disappeared after flashing or does not enter download mode: status `unreachable`, a UI notification with instructions that fit the board's interface, and the board leaves the pool until a successful probe. On native USB only, the instruction is to hold BOOT and press reset: esptool cannot reach firmware that turns USB off or crashes at boot. A `recoverable` board enters download mode through esptool's auto-reset (DTR and RTS), so the instruction is to release EN and GPIO0 (a button or a circuit holding them) and retry the board; only a board without an auto-reset circuit needs BOOT held while it resets.
- By default, selectors choose `recoverable` boards when available; the agent can force native USB with a parameter.
- The agent instructions warn against firmware that changes the USB configuration on boards without `recoverable`.

## Lease, queue, and session lifecycle

A lease is the only way to access a board. Every operation and every tunnel requires an active lease, and a lease is dead forever once it ends.

From every active state you can reach the end; there is no way back from the end; the agent can only submit a new request.

### Rules

- A lease request specifies a selector. A free matching board: lease immediately. No free one: a ticket in the queue.
- The queue is FIFO per selector. When a board becomes free, it goes to the oldest ticket whose selector matches it.
- A selector that matches no known board (not even a busy one) is rejected immediately (`no_matching_board`) instead of waiting forever.
- A ticket requires a heartbeat. No heartbeat for `ticketTtl` removes it from the queue.
- Activity extends the lease: every API call on the lease, traffic through the tunnel in either direction, an explicit renew.
- No activity for `idleTimeout` ends the lease (`expired_idle`).
- A lease has a hard limit `maxDuration`. After it, the lease expires (`expired_max`) despite activity. The agent can immediately request a new one, queueing like everyone else.
- A broken tunnel does not end the lease. The agent can reconnect as long as the lease has not expired.
- A lease can be ended by: the agent (`released`), the server on timeout (`expired_idle`, `expired_max`), the user in the UI (`revoked_by_user`), the server on a board problem (`board_removed`, `board_replaced`, `board_error`).
- After the end: close all tunnels of the lease, reject every request with this ID (`lease_ended` + reason), clean up the board, and only then grant from the queue.

### Lease on several resources at once

- `POST /leases` accepts a list of selectors (`items`), e.g. two esp32c6 boards and a WiFi access point. Allocation is atomic: all or nothing; the server never holds a partially allocated set.
- A multi-item ticket waits until all selectors can be satisfied at once. After `starvationTimeout` (default 5 min), matching resources that become free are held for it, so single leases do not overtake it forever.
- A lease has one ID, one idle counter, and ends as a whole. Each resource has its own tunnel or access data, and activity on any of them extends the whole lease.
- Power cycle and reset apply to a single board within the lease. A failure of one board ends the whole lease (`board_error` with the board ID).

### Manual hold from the UI

- A lease owned by the user, not a token, with an optional note (e.g. "on my desk"). No `idleTimeout` and no `maxDuration`.
- The board can be unplugged from the hub: its disappearance neither ends the hold nor raises an alarm. When plugged back in with the same fingerprint (into any slot), it returns under the hold.
- Release only from the UI. A ticket for that specific board waits; generic selectors get other boards.
- A held board is not powered off by `idlePowerOff`.

### Long lease (long-running tests)

An agent can lease a board for a long test (e.g. an overnight soak test) and disconnect; the board stays with it, and the log keeps recording.

- A request with `mode: long` and `until` (end date). No `idleTimeout` and no `maxDuration`; the maximum length is set in the UI (default 7 days). `until` can be extended up to that limit.
- The server records serial all the time, regardless of whether any tunnel is open. The agent returns to the lease with the same token and ID, e.g. from another session.
- A limit on long leases in the UI: by default at most half of the boards of each chip family at once, so short tests always have boards. A request over the limit gets the error `long_lease_limit` instead of waiting.
- A long lease's log has its own limit (default 1 GB): written in segments; when exceeded, the oldest segments are deleted except the first one (test start).
- The UI highlights long leases and allows ending them. A UI notification when a long lease is ending or its board stopped responding.
- It expires at `until` with reason `expired_until`.

### Server restart

A restart (update, crash, RPi reboot) should disturb agents as little as possible: leases and the queue are persistent and restored from the database.

- Leases, tickets with their order, and slot power state are written to SQLite on every change.
- After startup: restore leases and the queue. Idle counters and ticket heartbeats get a grace period (default 2 min) so the downtime does not end leases.
- Boards under an active lease are not probed (that would reset them). Matching by slot and USB serial; full fingerprint verification at the end of the lease.
- A leased board missing after the restart: the lease ends with `server_restart`. The others continue.
- The CLI and MCP resume the tunnel on their own with increasing backoff. The local RFC2217 port on the agent side stays open, so tools see only a short gap in data.
- An operation in progress (flash, capture) ends with error `interrupted`; the lease stays.
- The serial log has a gap for the restart, marked in the log file.

### Cleanup after a lease

By default, after every lease the board is wiped and gets idle firmware; it returns to the pool only when the idle firmware reports that it is alive. Board status meanwhile: `cleaning`.

1. Compare the eFuse dump with the baseline (protection against permanent damage).
2. `erase_flash` of the whole memory: removes firmware, NVS, and WiFi data left by the agent.
3. Flash the idle firmware for the chip.
4. Healthcheck: read the idle firmware heartbeat (15 s limit).
5. Success: the board returns to the pool. Failure at any step: status `error`, a UI notification, the board is not allocated.

- A per-board setting in the UI can change this to a reset only (faster, but the board keeps the previous agent's firmware).
- Families without idle firmware (avr, rp2040, generic-serial in v1): reset, and the healthcheck is a successful probe or simply the port appearing.

### Idle firmware

- A small ESP-IDF firmware in the repo, built in CI for every supported chip (esp32, esp32s3, esp32c3, esp32c6, and later ones) and bundled into the Docker image.
- Every 1 s it prints a heartbeat line, e.g. `BOARDYARD-IDLE v1 chip=esp32c6 mac=… uptime=… flash=ok psram=8MB`, and replies `OK` to the `ping` command.
- At startup it runs a short self-test (read and write of a test flash sector, PSRAM detection) and reports the result in the heartbeat; `psram` tags can be filled in automatically from it.
- On boards with native USB it does not change the USB-Serial/JTAG configuration, so the board stays reachable.
- The healthcheck of free boards is reading the heartbeat, without a reset. It replaces the periodic esptool probe.
- No heartbeat from a free board: attempt to re-flash idle, then `error`.

### Default parameters (to be confirmed)

| Parameter | Default | Set by |
|---|---|---|
| `idleTimeout` | 5 min | the agent in the request, max 30 min |
| `maxDuration` | 2 h | globally in the UI |
| `ticketTtl` | 60 s without heartbeat | globally |
| Queue wait on the CLI side | 10 min | `--wait` flag |
| Board return after reset | 10 s (reset), 30 s (power cycle) | globally |

## Power and power cycle

A power cycle does not end the lease: the board returns to the same session if it reappears in the same slot with the same fingerprint.

1. The agent calls power with action `off`, `on`, or `cycle`.
2. The lease enters `power_cycling`; the idle counter stops, the tunnel stays open, data toward the board is buffered or dropped (to be decided).
3. The server turns the port off via uhubctl, waits 2 s, turns it on.
4. The board returns within the limit: the server checks the fingerprint and reopens the port; the lease returns to `active`, and the agent receives the `power_restored` event.
5. The board does not return or the fingerprint differs: the lease ends with `board_error` or `board_replaced`.

- An `off` action without `on` leaves the lease active, with the idle counter running normally. Lease expiry turns the port back on.
- Checking the fingerprint after a power cycle requires a probe, which resets the board. For esp it doesn't matter (it just booted anyway); for other drivers the USB serial suffices where it is unique.
- A hub that doesn't cut VBUS: the `power` capability is disabled for the slot, and `cycle` is emulated with an RTS reset. That's how the UH720 behaves (test 2026-11-26).
- The power backend is an abstraction: `uhubctl`, `none`. Each slot has a backend assigned.
- `on` and `cycle` take the capture options of a flash or reset, except a baud switch timed after the start (the action's length varies): the capture starts before the action and its duration counts from it, so the boot after the power returns is in it without a monitor beside the request. `off` takes none.

### Automatic power verification

The uhubctl status is not enough: the UH720 reports ppps and shows `off`, yet VBUS keeps flowing. A slot gets the `power` capability only after a test, not from the hub's declaration. This way swapping the hub requires no configuration.

1. A new hub (hub VID/PID pair + USB path) or a new slot: backend `none`, power status `unverified`.
2. When a free ESP board that runs the idle firmware is in a slot of a hub without a verdict, the server reads the board's uptime from its heartbeat, turns the port off for 2 s, and turns it back on.
3. The first heartbeat after that: an uptime that kept counting means power was not cut, and the slot gets `none`; an uptime that started over means VBUS was cut, and the slot gets `uhubctl` (`per-port`).
4. One slot per hub is tested, preferably under a board with native USB, and the hub's other slots take its result. The result is remembered per hub and slot. A different hub at this place in the USB tree reruns the test, and the owner can run it again for a slot ("Check again" in the settings).
5. During the test we also check whether turning off one port disconnects boards on other ports (ganged ports). Such a slot gets power only for the whole group.
6. On a hub that keeps VBUS on, a board that does not reconnect after its port comes back on stays away until it is plugged in again. On the UH720 an ESP32 on a CH340 did so on a faulty USB cable, and on a good one reconnected within half a second ([the hardware checklist](guides/hardware-checklist.md#check-10-and-a-ch340-boards-port-switch-2026-12-07)). The server then tests no other board of that hub on its own.
7. A board without the idle firmware is never tested: its slot takes the verdict of another slot of its hub, or stays `unverified`. A manual check ("did the LED go off?") for such boards is not built.

The UI shows the power state per slot: `unverified`, `not available` (`none`), `per port` (`per-port`), `ganged`.

### Powering off unused boards

A board with no lease and nobody in the queue is powered off after `idlePowerOff` (default 15 min after the end of the last lease) and powered on only when allocated.

- Board status `powered_off`. It counts as free: a selector can choose it, and the board list shows it normally, with tags and the fingerprint from the last probe.
- Allocating a powered-off board: turn on the port, wait for enumeration, probe to check the fingerprint, and only then does the lease become `active`. The agent gets the lease a few seconds later than for a powered-on board.
- With several matching free boards, the server prefers a powered-on one to avoid waiting for boot.
- The board does not come up after power-on: status `error`, and the lease goes to the next matching board or the ticket returns to the queue.
- The healthcheck skips powered-off boards; the probe on wake-up plays its role.
- A per-board exception in the UI: "don't power off" (e.g. the board powers attached peripherals or the test requires long operation).
- Works only for slots with a power backend that cuts VBUS. With `none`, the feature is disabled for the slot.
- A server restart does not turn on all ports: the power state is read from the hub, and unknown boards in powered-off slots are powered on for a single probe.

## Board access

The agent sees the board as `rfc2217://localhost:<port>`. Tools that understand RFC2217 (esptool, pyserial, `idf.py monitor`, PlatformIO) work unchanged, including DTR/RTS and baud rate changes.

### Tunnel

- `by attach <lease>` opens a local TCP port on the agent's machine (127.0.0.1 only) and connects it to the server via WebSocket with the token.
- This guarantees auth, which bare RFC2217 lacks, and that the server closes the tunnel the moment the lease ends.
- Several parallel local connections per lease: only one writes, the rest read (e.g. monitor + script). To be decided whether in v1.

### Logical port on the server side

- The server keeps a logical connection open and itself reopens the physical `/dev/tty*` after native USB re-enumeration.
- DTR/RTS sequences recognized as a reset or ESP bootloader entry are executed locally with correct timing, like `esp_rfc2217_server` from esptool.
- All traffic also goes to the session log and the UI preview.

### Server-side flash

- `by flash <lease> <file|build dir>` uploads the image, and the server flashes it locally with the board's driver. Faster and more reliable than esptool over the network.
- The option `--capture <time>` returns the UART log after flashing: ready to diff against the simulator output.
- For ESP it accepts a single `.bin` with an offset or `flasher_args.json` from an ESP-IDF build directory.

### Extension: JTAG

- The `jtag` capability for S3/C3/C6 via the built-in USB-JTAG: the server runs OpenOCD per lease, and the tunnel exposes a local GDB port.
- The conflict with serial on the same USB to be investigated before implementation.

### Capture for simulator comparisons

- Every byte from the board is recorded with a timestamp from the RPi (monotonic clock, µs resolution), in a binary format, without interpretation. Export to text with a timestamp at the start of each line.
- `--capture` starts recording before the reset, so the log contains the ROM bootloader output.
- Separate baud rates for the bootloader phase and the application, switched after a time or on a pattern in the log; both default to 115200.
- Native USB (S3, C3, C6): the beginning of the log may be lost during re-enumeration after reset. For comparisons, a UART port is better (e.g. the second socket of a DevKitC); the UI and `/boards` show which interface the board has.
- `GET /leases/:id/log?format=raw|lines&since=` returns the log from any point in the session, and `tail=` its last lines.

### Protection against permanent damage

A per-board checkbox in the UI, enabled by default. Disabled means the board is "expendable".

- Server-side flash rejects eFuse operations and images with secure boot or flash encryption enabled, where this can be detected from the image.
- Tunnel: the server parses the ESP bootloader protocol frames and blocks writes to the eFuse controller (what espefuse does). Best-effort; feasibility to be investigated.
- Detection: before the first lease the server records the board's eFuse dump, and during cleanup after every lease it compares. A change: status `tainted`, the board leaves the pool, a UI notification. This also catches firmware that burns eFuses itself while running.
- Boards without protection have the `efuse_writable` capability; an agent asks for them with a selector and never gets one by accident.
- The agent instructions say it plainly: eFuse, secure boot, and flash encryption only on a board with `efuse_writable`.

## Network resources: WiFi and Bluetooth

The RPi's WiFi access point and Bluetooth adapter are resources with the same model as boards: lease, queue, timeouts, cleanup. An agent can take them separately or together with boards in one lease.

### WiFi AP (`wifi-ap`)

- The server creates an isolated test network: random SSID and password (or provided by the agent), WPA2, DHCP, by default without access to the LAN or the internet.
- The network data comes back in the lease response; the agent flashes it into the test firmware. Home network passwords never reach the boards.
- The API returns the list of clients (MAC, DHCP IP) mapped to farm boards by the MAC from the fingerprint.
- The agent reaches devices in this network through the tunnel: `by net forward <lease> <ip>:<port>` or a SOCKS5 proxy.
- End of lease: the network disappears, DHCP leases are cleared.
- The RPi must be on the LAN via Ethernet. The RPi 4's built-in WiFi is one AP at a time; each additional USB WiFi adapter with AP mode is detected automatically as another resource.
- Regulatory domain from the settings (default PL).

### Bluetooth (`ble`)

- Exclusive access to the RPi's BT adapter (built-in or USB, each as a separate resource).
- Interface through the API, CLI, and MCP: scanning, connecting, GATT reads, writes and notifications, and advertising when the RPi should act as a peripheral. There is no RFC2217 equivalent here, so access is not "native" on the agent's machine.
- End of lease: disconnect, remove pairings, stop advertising.

## Virtual boards (simulator)

An ESP32 simulator exposed through the same API and tunnel as silicon: `by run --chip esp32c6` hits a real board once and the simulator once (`--family sim`), and the difference shows in the log diff. In v1 the farm runs the simulators itself, as esp32sim processes on the RPi, and the owner defines virtual boards through an owner operation of the API, used by `boardyard admin` and by a form in the UI. A provider on another machine (below) is an extension after v1.

- The owner defines the virtual boards in the UI (chip, MAC, initial flash image), on any farm, the production one included; the server has no switch that turns simulation on. A board's simulator starts when a lease needs it, not when the server starts.
- A virtual board has the family `sim`, set by the farm. A selector gets one only when it asks for it, with `family: sim` (`--family sim`) or the board's ID, so `--chip esp32c6` alone always means silicon, and an agent always sees which kind it got. A virtual board is also where code that may hang a board can be tried first: a hung simulator needs no one to cut its power.
- The farm treats them like any other board, driven by the esp driver over the simulated transport: lease, queue, timestamped log, flash, cleanup.
- Virtual boards also provide an environment for testing the farm itself in CI, without hardware: the end-to-end suite defines its virtual boards through the same owner operation as the UI.
- After v1, a provider: the simulator does not have to run on the RPi. On any machine (e.g. a more powerful PC) a "provider" process runs, connects to the farm with a provider-type token, and runs the simulators of virtual boards.
  - With a provider, the tunnel is forwarded to it; the RPi only relays traffic.
  - When a provider disconnects, its boards get status `offline`, and active leases end with `board_removed`.
  - The provider contract (registration, capabilities, serial stream) is designed together with the tunnel so it doesn't need reworking later.

## Auth

Better Auth with email + password login, a single user. Agents use API tokens, never browser sessions.

### First run

- The users table is empty: the UI shows an account creation screen.
- After the first user is created, registration is blocked on the server side (a hook before user creation checks the number of accounts), not just hidden in the UI.
- Password reset without email: a CLI command on the RPi, e.g. `boardyard admin reset-password`.

### API tokens

- The Better Auth API keys plugin; only the hash in the database.
- In the UI: client name (e.g. `laptop-claude`), optional expiry date, the token shown once with a ready command to save it in the home directory.
- Token list: name, created, last used, from which IP, active leases. Revoking a token ends its leases (`revoked_by_user`) and tickets.
- Signing in through the browser (the device authorization flow of RFC 8628): a client asks the farm for a sign-in and shows a short code, the owner types it on the UI's Authorize page, sees who asks, and approves; the client then receives its token without anyone copying it. A sign-in from a machine whose token is still valid replaces that token's key and keeps its name and leases. `by login` does this and saves the token; `by logout` revokes the token it uses (`DELETE /api/v1/token`), refused while the token holds leases or queued tickets unless forced.
- One permission scope in v1: full agent access (list, lease, flash, power). No access to token management.

### Client

- Lookup order: `--token`, the `BOARDYARD_TOKEN` variable, the file `~/.config/boardyard/config.toml` (server address + token, permissions 0600), which `by login` writes with the farm's ID. The file's token goes to no other server than its farm: the file's address, or another address that proves the farm's ID by signing a challenge.
- Server address defaults to `boardyard.local`.

## API

REST + JSON under `/api/v1`, header `Authorization: Bearer <token>`. Events over WebSocket, same token.

| Method | Path | Action |
|---|---|---|
| GET | `/boards` | Board list: ID, slot, family, chip, tags, capabilities, status, holder, queue length |
| GET | `/boards/:id` | Board details and recent lease history |
| POST | `/leases` | Body: selector, idleTimeout. 201 + lease or 202 + ticket |
| GET | `/tickets/:id` | Ticket state, queue position |
| POST | `/tickets/:id/heartbeat` | Keep the ticket alive |
| DELETE | `/tickets/:id` | Leave the queue |
| GET | `/leases/:id` | Lease state, time to expiry |
| POST | `/leases/:id/renew` | Explicit renewal |
| POST | `/leases/:id/reset` | Reset via driver (normal / bootloader) |
| POST | `/leases/:id/power` | off / on / cycle, optionally capture (on, cycle) |
| POST | `/leases/:id/flash` | Multipart with the image, optionally capture |
| GET | `/leases/:id/log` | Session serial log (with a range) |
| DELETE | `/leases/:id` | Release |
| WS | `/leases/:id/tunnel` | RFC2217 stream |
| WS | `/events` | Events: `ticket.granted`, `lease.renewed`, `lease.power`, `lease.ended`, `board.added`, `board.removed`, `board.status` |

### Errors

Format `{"error": {"code": "...", "message": "...", "reason": "..."}}`. Codes: `unauthorized`, `no_matching_board`, `lease_ended` (with reason), `lease_not_owned`, `capability_missing`, `board_busy_operation`, `flash_failed`, `token_in_use` (a token signing itself out while it holds leases), `sign_in_failed` (a sign-in through the browser that ended without a token, with reason).

- A lease belongs to a token: another token gets `lease_not_owned`, even knowing the ID.
- On `POST /leases` the CLI can wait for `ticket.granted` over WebSocket instead of polling.

### Versioning

- The OpenAPI spec is generated from the backend, published at `/api/v1/openapi.json` and in the repo.
- `GET /api/version` returns the server version, the range of supported client versions, and the farm's ID, the hash of a key the farm made for itself; given a challenge, it signs it with the host it was reached by. The CLI and MCP check it at startup and exit with a clear error (`client_outdated`, exit code 7) instead of misbehaving.
- Breaking API changes only with a new path (`/api/v2`); the old one keeps working for at least one major release.
- Network resource endpoints (`/leases/:id/net/...`, `/leases/:id/ble/...`) follow the same schema.

## Stack

Node.js + TypeScript on the server, React on the frontend, TypeScript in the CLI and MCP, in one pnpm monorepo (`server`, `web`, `cli`, `shared`). Chosen because of Better Auth and shared types from server to CLI; resource usage on the RPi 4 doesn't matter.

| Layer | Choice | Notes |
|---|---|---|
| Server runtime | Node.js 26 LTS | Not Bun: native modules (serialport, udev) |
| HTTP and WebSocket | Hono + zod-openapi | Validation and OpenAPI from the same schemas |
| Database | SQLite + Drizzle ORM | Better Auth adapter, migrations from Drizzle |
| Auth | Better Auth | Email + password, API keys |
| Serial ports | serialport | Prebuilt arm64 binaries |
| Hardware tools | esptool, uhubctl, avrdude; later hostapd, dnsmasq | Separate processes; Python in the image only for esptool |
| UI | React + Vite (SPA served by the backend) | TanStack Query and Router, shadcn/ui, Tailwind |
| Serial preview | xterm.js | |
| CLI and MCP | TypeScript, official MCP SDK | One binary per OS (`bun build --compile`) in GitHub Releases; the npm package `boardyard` |

- Risk: BLE via BlueZ in Node is less mature than bleak in Python. Decision in M4; if needed, a small Python helper in the same container.
- Considered and rejected: Go (lightest, but no Better Auth and no shared types) and Python/FastAPI (best hardware libraries, but no Better Auth).

## Data model

SQLite in `/data` (WAL mode), migrations at startup. Everything that must survive a restart is persistent, including active leases and the queue; only open connections and buffers live in memory.

| Table | Key fields | Notes |
|---|---|---|
| user, session, account | per Better Auth | One user |
| api_key | name, hash, type (agent / provider), created, expires, last used, IP | Provider type for virtual boards |
| hub | VID/PID, USB path, first seen | Hub identity for the power test |
| slot | hub, port, power backend, test result (unverified / none / per-port / ganged), test date | |
| board | ID, family, chip, fingerprint (MAC / USB serial), interfaces, recoverable, last slot, baseline eFuse dump | Tags and settings follow the fingerprint |
| board_settings | tags, note, eFuse protection, "don't power off", post-lease cleanup, excluded from pool | Edited in the UI |
| sim_board | chip, MAC, initial flash image | Virtual boards the owner defines; each one is a board of family `sim` |
| resource | type (wifi-ap / ble), interface, settings | Network resources |
| lease | ID, owner (token or user), resources, start, end, end reason | History; active and long leases restored after restart; mode (normal / long / hold), until |
| event | type, level, board/lease, content, read | UI notifications and (stage 2) webhook |
| setting | key, value | Lease parameters, log limits, regulatory domain, version check |

- Serial logs are segment files in `/data/logs/<lease>/<board>/`, not in the database; the database only indexes the segments (plan KTD7).

## Client: CLI and MCP

The `by` CLI is designed for AI agents: `--json` on every command, predictable exit codes, no interactive prompts. The one exception is `by login`, which a person runs: in a terminal and without `--json` it asks for the server's address when nothing gives one, and offers Enter to open the browser.

| Command | Action |
|---|---|
| `by boards` | List boards and their state |
| `by acquire --chip esp32c6 [--tag psram] [--wait 10m]` | Lease or wait in the queue; prints the lease ID |
| `by attach <lease>` | Tunnel; prints `rfc2217://localhost:<port>` and holds the connection |
| `by flash <lease> <image> [--capture 10s]` | Server-side flash + log |
| `by monitor <lease>` | Serial on the terminal |
| `by log <lease> [--tail <n> \| --since <cursor> [--until <pattern>]]` | The last lines of the session log, or the log from a cursor, optionally until a pattern appears |
| `by reset <lease> [--bootloader]` | Reset |
| `by power <lease> off\|on\|cycle [--capture 15s]` | Power, with the boot captured after on or cycle |
| `by release <lease>` | Release |
| `by run --chip <chip> <image> --capture <time>` | Shortcut: acquire, flash, capture, release in one |
| `by exec --chip <chip> -- <command>` | Acquire + tunnel, runs the command with `$BY_PORT`, then release |
| `by login [server]` | Sign in through the browser; saves the server and token in the config file |
| `by logout [--force]` | Revoke the token in use and remove it from the config file |

Exit codes: 0 ok, 2 usage error, 3 no matching board, 4 queue timeout, 5 lease ended, 6 board error.

- `by exec` and `by run` always release the lease on exit, also after Ctrl+C. This is the main protection against forgotten leases.
- Distribution: a single package (e.g. `pipx install` or a single binary). Client language to be decided. (Resolved in Stack: TypeScript, Bun binary.)

### MCP server

- Tools: `list_boards`, `acquire`, `release`, `flash`, `read_serial`, `write_serial`, `reset`, `power`.
- `read_serial` returns the buffer since the last read, with a limit, so the agent does not flood its context.
- Runs locally on the agent's machine (stdio) and uses the same config as the CLI.

### Agent instructions

- A short file to paste into CLAUDE.md or use as a skill: how to check boards, that leases must be released, preferring `by run` / `by exec`.

## UI

One web application served by the backend, available at `boardyard.local`, updated live over WebSocket.

| View | Content | Actions |
|---|---|---|
| Boards | Grid of hub slots: board, chip, tags, status, holder, time to expiry, queue length | Identify (LED blink via power cycle), edit tags and note, exclude from pool, force release, power |
| Board | Details, live serial preview (read-only), lease history | Post-lease cleanup (power cycle / erase / idle firmware) |
| Queue | Tickets per selector, position, token, waiting time | Remove ticket |
| Sessions | Active and ended leases with end reason | Download serial log |
| Tokens | Name, last use, IP, active leases | New token, revoke |
| Settings | Default lease parameters, power backend per slot | Edit |

- The serial preview in the UI sends nothing to the board and does not extend the lease.
- Board statuses: `free`, `leased`, `power_cycling`, `cleaning`, `probing`, `unidentified`, `error`, `disabled`, `powered_off`, `tainted`, `unreachable`, `offline`.

Per-board settings: "protection against permanent damage" (enabled by default), "don't power off", post-lease cleanup, tags, and note. The "hold for me" action creates a manual hold.

### Notifications

- Stage 1: in the UI. An icon with a counter and a list of events: board in `error` or `tainted`, board did not come up after power-on, lease ended due to a board error, host problems (disk, RPi temperature), new version.
- Events stored in the database, with marking as read.
- Stage 2: webhook (URL + secret for an HMAC signature), sending the same events as JSON. MQTT is not planned.

## Non-functional requirements

### Reliability

- Leases, the queue, and slot state are persistent in SQLite and restored after a restart (see Server restart); only open connections and buffers live in memory.
- Healthcheck of free boards via the idle firmware heartbeat (no reset), and for families without idle firmware a probe every 10 min; an unresponsive board: power cycle, then `error`.
- A hung driver operation (flash, probe) has a hard timeout and ends with an error instead of blocking the board.
- A power loss at any moment must not damage the system (read-only root, SQLite in WAL mode on a separate partition).

### Security

- All endpoints except login and first run require a session or a token.
- The tunnel listens only on 127.0.0.1 on the agent side.
- TLS: Caddy with an internal CA, or deliberately HTTP on the home network (decision in open questions).
- A limit on the flash image size (e.g. 16 MB) and on the number of concurrent leases per token.
- A login attempt limit (e.g. 5 per minute per IP) and a delay after failed attempts.
- Session cookies HttpOnly, SameSite=Lax, Secure with TLS; CSRF protection for UI actions.
- Agent tokens work only on the API and WebSocket, not on UI endpoints (login, token management, settings).
- Security headers (CSP, X-Content-Type-Options, frame-ancestors) set by default.

### Backup

- Export from the UI to a single JSON file: settings, tags and board settings, power test results, tokens (hashes only, so they keep working after import), the user account.
- Import at first run (instead of creating an account) or later from the UI, with a preview of changes before saving.
- Serial logs and lease history are not part of the export; a full backup is copying the `/data` volume.
- The export file contains the schema version; importing from a newer version than the server is rejected.

### Logs

- The serial log of every session as a file with a timestamp, with limits set in the UI: age (default 30 days) and total size (default 2 GB). When exceeded or when disk space runs out, the oldest logs are deleted first; logs of active leases never. The UI shows usage and free disk space.
- The farm event log: who, when, which board, lease end reason.

### Performance

- Up to 7 boards on an RPi 4 at full 921600 baud on each simultaneously, without losing data in the log.

## Release plan

M1 ends when `by run --chip <chip> fw.bin --capture 10s` works from a laptop on all four chips; each subsequent stage adds convenience or resources on a working farm.

- M1 without UI: the token is generated with `boardyard admin create-token` in the container, so the core is usable right away.
- M2 closes the v1 scope for the human; M3 for AI agents. Release 1.0 after M3, when the owner chooses; M3 does not wait for it ([the decision](decisions/tooling.md#m3-closes-on-its-checks-not-on-a-10-release)).
- M4 and "later" may change order depending on the simulator's needs.
- Idle firmware and cleanup (erase + idle + heartbeat) are part of M1, together with persistent leases and restart recovery; long leases in M2.

## Open questions

- [ ] Which hub with power control to buy? The UH720 does not cut VBUS (test 2026-11-26, and the automatic power verification on 2026-12-06). A new hub is checked by the automatic power verification.
- [x] Resolved (section Stack): Node.js + TypeScript. Original question: server stack entirely in TypeScript (serialport, own RFC2217 implementation) or TS for API/auth/UI + a Python helper for drivers and esptool?
- [x] Resolved (section Stack): TypeScript, Bun binary. Original question: CLI/MCP client language: Python (pipx) or a single binary (Go/Bun)?
- [ ] Data toward the board during `power_cycling`: buffer or drop?
- [ ] Multiple local connections to one tunnel (one writes, the rest read) in v1 or later?
- [ ] TLS via Caddy or HTTP on the home network?
- [x] Resolved: the default cleanup is erase + idle firmware with a healthcheck (section Lease).
- [x] Resolved: a restart restores leases and the queue from the database (section Lease, Server restart).
- [ ] Are the avr and rp2040 drivers in v1, or is v1 only esp + generic-serial?
- [ ] Is filtering eFuse writes in the tunnel feasible for all chips, or do we stay with detection after the lease?
- [ ] WiFi test network: an internet access option (NAT) in v1?
- [ ] Bluetooth Classic alongside BLE, or BLE only?
- [ ] Minimal set of container permissions (cgroup rules, capabilities, D-Bus) for USB, AP, and BT without `privileged: true`.
- [ ] Virtual board provider contract: does the simulator implement RFC2217, or does the farm translate its own protocol?
