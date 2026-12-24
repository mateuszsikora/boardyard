---
title: boardyard v1 - Plan
type: feat
date: 2026-11-26
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-plan-bootstrap
execution: code
---

# boardyard v1 - Plan

## Goal Capsule

- **Objective:** An agent on the LAN can lease an ESP board plugged into the Raspberry Pi farm, flash firmware, capture its UART output, and talk to it through `rfc2217://localhost:<port>` as if it were attached locally, and a human can manage the farm from a web UI, with nothing to configure beyond starting a container, creating an account, and generating a token.
- **Means:** One Node.js/TypeScript server in a Docker container on the RPi, with a serialized lease engine persisted in SQLite (KTD2), an RFC2217-over-WebSocket tunnel (KTD8), and a `by` CLI plus MCP server for agents (KTD1, KTD19).
- **Authority:** `docs/spec.md` is the product source. This plan's Requirements cite it by section and record where planning narrowed or settled it; where they differ, the plan's R wins. On product behavior the R wins; on mechanism the KTD wins; a unit overrides neither.
- **Execution profile:** Greenfield pnpm monorepo, delivered in three milestones (M1 core, M2 human v1, M3 agents, then 1.0). Each milestone ends with green CI (unit + esp32sim end-to-end) and a passed hardware checklist on the RPi with the TP-Link UH720.
- **Stop conditions:** Stop and ask the user before filing anything upstream (issues or PRs in esp32sim or any other project), before buying-hardware-dependent work is assumed done, and whenever a unit would need to change a session-settled decision (Key Decisions, KTD14, KTD15).
- **Tail ownership:** Each unit lands as its own PR against `main`. The user owns GitHub issue creation from this plan, releases, and the hardware checklist runs.

---

## Product Contract

### Summary

This plan builds boardyard v1 through release 1.0 (superseded in part: it ends with M3, and which release becomes 1.0 is the owner's choice; see [the decision](decisions/tooling.md#m3-closes-on-its-checks-not-on-a-10-release)): hotplug detection and identification of ESP and generic serial boards, leases with a persistent FIFO queue, a native-like RFC2217 tunnel, server-side flash and capture, post-lease cleanup with idle firmware, power actions that keep the lease (an RTS-emulated cycle in v1, real per-port power after 1.0), a single-user web UI with API tokens, and a `by` CLI and MCP server for agents. WiFi AP, Bluetooth, JTAG, virtual boards, and webhooks are roadmap only.

### Problem Frame

Firmware work by AI agents and test scripts needs real silicon, and the most valuable comparison (an ESP32 simulator such as esp32sim against a real chip) needs many runs on several chip variants. Today each board has to be physically attached to the machine that runs the agent, which ties agents to one desk, serializes work, and leaves boards in unknown states between runs.

Existing farms (labgrid, Jumpstarter, PlatformIO Remote) cover leasing and remote serial, but require manual YAML board configuration or Kubernetes, do not handle ESP native-USB re-enumeration, and have no token-based UI that fits one Raspberry Pi (see `docs/spec.md`, Existing solutions). The farm has to work for strangers once the repository becomes public, so installation and updates must need no knowledge of the author's setup.

### Actors

- A1. Agent: an AI agent or test script using the `by` CLI, the MCP server, or the REST/WS API with an API token. Primary user.
- A2. Owner: the single human user, using the web UI and `boardyard admin` commands on the RPi.
- A3. Board: a physical dev board plugged into the hub, observed through udev, serial ports, and esptool.

### Requirements

**Detection and identity**

- R1. Boards are detected on hotplug and identified without any configuration (`docs/spec.md`, Board detection and identity, Flow after plug-in).
- R2. A board's identity is its fingerprint plus the slot(s) it occupies, following the same / replaced / unidentified rules, the 10 s re-enumeration grace, and tags following the fingerprint (spec, Board detection and identity).
- R3. Boards whose firmware takes over native USB are handled as specified: interfaces and `recoverable` exposed, `board.interface_changed`, `unreachable` status, selectors preferring recoverable boards (spec, Firmware that takes over native USB).
- R4. v1 ships the `esp` and `generic-serial` drivers behind the shared driver contract; new families are new modules only.

**Leases and queue**

- R5. Leases and tickets follow the spec's Rules: FIFO queue, immediate `no_matching_board`, ticket heartbeat and `ticketTtl`, activity-based idle expiry, `maxDuration`, the listed end reasons, and the post-end order (close tunnels, reject the ID, clean, then grant) (spec, Lease, queue, and session lifecycle, Rules). Planning narrows the spec's "known board" for `no_matching_board` to the matchable set in KTD12: boards in `error`, `tainted`, `disabled`, `offline`, or `unreachable` do not keep a request waiting, except a board under a manual hold.
- R6. A lease can cover several resources, allocated atomically, with starvation protection after `starvationTimeout` (spec, Lease on several resources at once).
- R7. Leases, tickets with their order, and slot power state survive a server restart as specified, including the 2 min grace, no probe of leased boards, `server_restart`, `interrupted`, and the log gap marker (spec, Server restart).
- R8. After every lease the board is cleaned (eFuse diff, erase, idle firmware, heartbeat) before it returns to the pool, with the reset-only per-board option (spec, Cleanup after a lease; Idle firmware). The erase covers only the flash in use, not the whole chip (Key Decision on partial erase).
- R9. The owner can place a manual hold on a board from the UI, with the hold semantics in the spec (spec, Manual hold from the UI).
- R10. An agent can take a long lease with `mode: long` and `until` whenever a matching board is available, queueing like any request otherwise, with the segmented log cap and `expired_until` (spec, Long lease). The spec's default cap of half the boards per chip family is not applied; an optional per-chip cap can be set in the UI.

**Board access**

- R11. `by attach` exposes the leased board as `rfc2217://localhost:<port>` (127.0.0.1 only) over an authenticated WebSocket that the server closes when the lease ends, and survives tunnel drops and server restarts with client-side reconnect (spec, Board access, Tunnel; Server restart).
- R12. The server keeps a logical port per board that reopens the tty after re-enumeration, executes recognized ESP reset and bootloader DTR/RTS sequences locally with correct timing, and feeds all traffic to the session log and the UI preview (spec, Logical port on the server side).
- R13. `by flash` uploads an image (a `.bin` with offset or an ESP-IDF `flasher_args.json` build directory) that the server flashes locally, optionally returning a capture that starts before the reset (spec, Server-side flash; Capture for simulator comparisons).
- R14. Every byte is recorded with a µs monotonic RPi timestamp in a binary log, exportable as timestamped lines, and readable from any point with `GET /leases/:id/log?format=raw|lines&since=` (spec, Capture for simulator comparisons).
- R15. Boards are protected against permanent damage by rejecting detectable eFuse, secure boot, and flash encryption images, by eFuse dump comparison after every lease (`tainted`), and by the `efuse_writable` capability that agents must request explicitly (spec, Protection against permanent damage).

**Power**

- R16. An agent can power a leased board `off`, `on`, or `cycle` without losing the lease; on slots that cannot cut VBUS, `cycle` is an RTS reset and `off`/`on` are unavailable (spec, Power and power cycle).
- R17. (After 1.0.) A slot gets the `power` capability only after the automatic power verification test, remembered per hub and slot, with ganged-port detection and a manual check for non-ESP boards (spec, Automatic power verification).
- R18. (After 1.0.) Unused boards are powered off after `idlePowerOff` only on slots verified to cut VBUS (spec, Powering off unused boards). v1 keeps every slot powered.

**Auth and tokens**

- R19. M1 runs without authentication as a development-only build; from M2 the owner creates the single account at first run (empty users table), after which registration is blocked on the server, and can reset the password with `boardyard admin reset-password` (spec, Auth; Release plan).
- R20. The owner manages named API tokens (optional expiry, shown once, list with last use, IP, and active leases, revocation ending leases and tickets); agent tokens have one full-agent scope and cannot reach UI-only endpoints (spec, API tokens; Security).

**API and agent surfaces**

- R21. The REST API under `/api/v1` and the WebSocket events implement the spec's API table, error format, lease ownership, generated OpenAPI, and `GET /api/version` with `client_outdated` (spec, API).
- R22. Every agent-facing response carries enough context to act without guessing: why a board is unavailable, absolute expiry times, queue position, whether a power action was emulated, a log cursor after every operation, and near-miss suggestions on `no_matching_board`; an agent can list its own active leases to resume after losing an ID.
- R23. The `by` CLI implements the spec's command table with `--json` everywhere, the exit codes, no interactive prompts, the token lookup order, and `by run` / `by exec` always releasing their lease, including after Ctrl+C (spec, Client: CLI and MCP; Client).
- R24. A local stdio MCP server, using the CLI's config, gives agents the spec's tools plus tunnel access and bounded, cursor-based serial reads (spec, MCP server).
- R25. The repo ships a short agent instruction file for CLAUDE.md or a skill (spec, Agent instructions).

**Web UI (M2)**

- R26. The owner uses one web app at `boardyard.local`, updated live over WebSocket, with the spec's views, actions, board statuses, and a read-only serial preview that never extends a lease (spec, UI).
- R27. The UI shows stored notifications with a counter and read state, covering board errors, taint, `unreachable` boards (with an instruction that fits the board's interface: "hold BOOT and reset" on native USB, release EN and GPIO0 on a UART bridge), failed wake-up, board-caused lease ends, host disk and temperature, and new versions (spec, Notifications, stage 1; Firmware that takes over native USB).

**Operations**

- R28. The farm installs and updates as a multi-arch Docker image from GHCR with a reference `docker-compose.yml`, without `privileged: true`, with migrations at startup preceded by a database copy, and releases cut by Conventional Commits automation (spec, System; Releases and updates).
- R29. The owner can export and import settings, board settings and odometers, power test results, token hashes, and the account as one JSON file with a schema version (spec, Backup).
- R30. Serial logs obey age and total-size limits, never deleting logs of active leases, and the UI shows disk usage (spec, Logs).
- R31. The server enforces the spec's security NFRs: authentication everywhere except login and first run, login rate limiting, cookie flags, CSRF protection, security headers, image size limit, and a per-token concurrent lease limit (spec, Security).
- R32. Seven boards at 921600 baud each are recorded simultaneously without data loss on an RPi 4 (spec, Performance).
- R33. Every driver operation has a hard timeout and fails instead of blocking the board (spec, Reliability).
- R34. The farm tracks each board's flash health (estimated wear, write-verify failures, self-test results) and takes a board out of the pool with a notification when its flash looks worn out, so a dying board does not fail agents' tests silently. It also keeps a lifetime odometer per board: leases, leased hours, powered hours, flash writes and erase cycles, cleanups, resets and power cycles, and failures by kind, keyed by the fingerprint so it follows the board across slots.
- R35. The owner can make a free board blink on request, and stop it, so one board among several identical ones can be found physically and replaced. This replaces the spec's "identify by power cycle", which the UH720 cannot do.

### Key Decisions

- **Drivers in v1 are esp and generic-serial only; avr and rp2040 come after 1.0.** Keeps M1 focused on the four ESP chips the M1 exit criterion names. Governs R4. (session-settled: user-approved — chosen over shipping avr and rp2040 drivers in v1: the spec left it open and the M1 goal is ESP-only)
- **v1 has the power backend abstraction with `none` (plus `fake` for tests) only; the uhubctl backend, automatic power verification, and `idlePowerOff` come after 1.0.** The UH720 development hub cannot cut VBUS, so per-port power has no v1 consumer; the slot model and backend interface keep room for it so adding it later changes no contract. Governs R16, R17, R18. (session-settled: user-directed — chosen over building uhubctl power control in M1/M2: nothing in v1 uses it, but the design must keep it in mind)
- **v1 serves plain HTTP on the home network; Caddy with an internal CA is documented as an option.** Governs R31. (session-settled: user-approved — chosen over built-in TLS via Caddy: LAN-only scope, fewer moving parts)
- **Data sent toward a board during a power cycle or a server-side operation is dropped, not buffered.** Governs R16, R12. (session-settled: user-approved — chosen over buffering: buffered bytes would hit a freshly booted chip out of context)
- **One local connection per tunnel in v1; multi-reader tunnels come later.** Governs R11. (session-settled: user-approved — chosen over one-writer-many-readers in v1: the server-side log already serves readers)
- **eFuse protection in v1 is detection by dump comparison plus image checks; filtering eFuse writes inside the tunnel is not built.** Governs R15. (session-settled: user-approved — chosen over best-effort tunnel frame filtering: feasibility across chips is unproven)
- **The UI serial preview is a read-only log view, not a terminal emulator.** It keeps timestamps, search, and copy, and avoids xterm.js's focus trap; a terminal can replace it later if a real need shows up. Governs R26. (session-settled: user-directed — chosen over xterm.js from the spec's stack: the preview never sends input)
- **M1 has no authentication at all; accounts and tokens arrive together in M2.** Nobody deploys M1, so the open API on the development network is acceptable, and there is no M1 token or placeholder account to carry into M2. Open mode starts only with an explicit `BOARDYARD_INSECURE_OPEN=1`, and M1 releases are prerelease images only, so nobody gets an open farm by accident; for the same reason M2's first run follows the spec without a one-time setup code. Governs R19, R20. (session-settled: user-directed — chosen over M1 tokens from `boardyard admin create-token` as the spec's release plan suggests: M1 is not deployed)
- **Cleanup erases only the flash in use, not the whole chip.** A full `erase-flash` of 16 MB after every short `by run` can take longer than the test and wears NOR flash (about 100k cycles per sector) for no benefit. A lease in which the agent wrote or erased flash with esptool through the tunnel still gets a full `erase-flash`, because the server cannot see what was written that way; read-only esptool use (`chip-id`, `read-mac`, `read-flash`) does not. Governs R8. (session-settled: user-directed — chosen over the spec's full `erase-flash` after every lease: cleanup time and flash wear)
- **The farm tracks flash health and a per-board odometer, and boards can be identified physically on request.** Flash has a limited life and seven identical boards are hard to tell apart, so a worn board must be detected and found. Verify, self-test, and counters are cheap and live in M1 (U14, U15); the UI views come in M2. Governs R34, R35. (session-settled: user-directed — the user asked for wear detection, the odometer, and an on-demand blink; not in the spec)
- **Long leases are not capped by default.** boardyard serves development, so an agent that needs a long lease gets one whenever the resources allow, and two agents get two. An optional per-chip cap stays available in settings. Governs R10. (session-settled: user-directed — chosen over the spec's default of at most half the boards per chip family: with one board per chip that default would forbid long leases entirely)
- **Milestones: M1 core without UI, M2 human v1, M3 agent v1, then 1.0.** M1 ends with `by run --chip <chip> fw.bin --capture 10s` working from a laptop on esp32, esp32s3, esp32c3, and esp32c6. Governs R19, R26. (session-settled: user-approved — the user left the M2/M3 split to the plan)

### Acceptance Examples

- AE1. **Covers R2, R3.** Given a leased ESP32-C6 on native USB, when its firmware reboots and the device re-enumerates with a different VID/PID in the same slot within 10 s, then the lease stays active, the agent receives `board.interface_changed`, and the tunnel continues on the new port.
- AE2. **Covers R5.** Given two waiting tickets for `{chip: esp32c6}` and `{chip: esp32c6, tags: [psram]}` submitted in that order, when a C6 with the `psram` tag finishes cleaning, then the older ticket gets it.
- AE3. **Covers R5.** Given no known board with chip `esp32h2`, when an agent requests `{chip: esp32h2}`, then the request fails immediately with `no_matching_board` (exit code 3 in the CLI) and the error lists the chips that do exist.
- AE4. **Covers R7.** Given an active lease with an attached tunnel, when the container restarts, then the CLI keeps its local port open, reconnects with backoff, the lease is still active with a refreshed idle deadline, and the log contains a gap marker.
- AE5. **Covers R16, R22.** Given a leased board in a UH720 slot, when the agent calls `power cycle`, then the board is reset through RTS, the lease stays active, and the response says the cycle was emulated.
- AE6. **Covers R15.** Given a protected board, when a lease ends and the eFuse dump differs from the baseline, then the board becomes `tainted`, leaves the pool, and a notification is stored.
- AE7. **Covers R23.** Given `by exec --chip esp32 -- pytest` running, when the user presses Ctrl+C, then the lease is released before the CLI exits.

### Success Criteria

- M1: `by run --chip <chip> fw.bin --capture 10s` works from a laptop against the RPi for esp32, esp32s3, esp32c3, and esp32c6, and the CI end-to-end suite passes against esp32sim.
- M2: a stranger can follow the install guide (linked from the README) to install the container, create the account, generate a token, and lease a board without editing any file.
- M3: an agent driven only through the MCP server can acquire, flash, read serial, open a tunnel for esptool, and release, and the 7-board 921600 baud recording test passes on the RPi. (superseded in part: this criterion was "M3 / 1.0"; M3 no longer waits for the 1.0 release, see [the decision](decisions/tooling.md#m3-closes-on-its-checks-not-on-a-10-release))

### Scope Boundaries

- Out of v1, per spec: multiple users and roles, access from outside the LAN, USB/IP, multiple hosts, MQTT.
- Host setup (read-only root, watchdog, Avahi) is documented as the author's optional setup, not built or required.
- No buffering of writes during power cycles, no multi-reader tunnels, no TLS termination in the container (Key Decisions).

#### Deferred to Follow-Up Work

- M4: WiFi AP (`wifi-ap`) and Bluetooth (`ble`) resources, `by net forward`, SOCKS5 proxy, BLE helper language decision (spec, Network resources).
- After 1.0: the uhubctl power backend, automatic power verification, and `idlePowerOff` (R17, R18, U29), on a VBUS-cutting hub. (superseded in part: the uhubctl backend and the power verification run in v1; `idlePowerOff` stays after 1.0; see [the decision](decisions/boards.md#power-verification-runs-in-v1-reads-the-heartbeats-uptime-and-tests-one-slot-per-hub))
- Later: JTAG via OpenOCD, virtual boards through a provider process (the `sim` driver), webhooks with HMAC signatures, avr and rp2040 drivers, multi-reader tunnels, eFuse write filtering in the tunnel.

### Open Questions

- Q1 (deferred, user decision). esp32sim gaps found during U36 or U19 (e.g. `read-flash`, `erase-region`, and `erase-flash` through the stub, `--before no-reset`, espefuse summaries) are reported to the user; whether to raise them upstream is the user's call. Nothing is filed without consent.
- Q2 (deferred, after 1.0). Which VBUS-cutting hub to buy, which decides when U29 is scheduled. Does not block v1.
- Q3 (deferred, implementation). The exact container permission set (cgroup rules, capabilities) is confirmed on the RPi during U20.
- Q4 (deferred). Whether a silent board with only a monitor attached should eventually expire is answered by KTD10 for v1; revisit after real use.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **pnpm monorepo with four packages plus firmware and tests.** `packages/shared` (zod schemas, error and exit codes, event and operation registries), `packages/server`, `packages/web`, `packages/cli` (the `by` binary with `by mcp` as a subcommand, so one binary per OS), `firmware/idle`, and `test/e2e`. Shared schemas are the single source for server validation, OpenAPI, the CLI client, and MCP output schemas.
- KTD2. **One serialized domain core with write-through persistence.** All lease, ticket, board, and slot state transitions go through one in-process scheduler that applies one transition at a time, writes it in a single SQLite transaction, and only then emits events. The in-memory view is rebuilt from SQLite at startup. One process and one event loop make locks unnecessary; grant, expiry, and release can never interleave (closes the grant-versus-heartbeat race). Activity and ticket heartbeats only move in-memory deadlines and are written to SQLite at most once per 30 s per lease or ticket; the restart grace (R7) covers the gap, so tunnel traffic never turns into per-chunk transactions on the SD card. Scheduler transactions run with `synchronous=FULL`, so a lease ID handed to an agent survives a power loss.
- KTD3. **Injectable clock; monotonic timers; UTC deadlines evaluated after clock sync.** The RPi has no RTC, so after a power loss wall time is wrong until NTP syncs. Idle and heartbeat timers run on the monotonic clock, and so does `maxDuration` within one server run, counted from the grant; wall time only matters after a restart, to add the downtime. `until` deadlines and the post-restart remainder are persisted in UTC and enforced once the system clock is synchronized, waiting at most 15 min; after that the server trusts the fake-hwclock time (which can only lag, so deadlines move the safe way) and stores a "clock not synchronized" notification. The container learns about sync from the host's `/run/systemd/timesync/` directory, bind-mounted read-only, by checking whether its `synchronized` file exists; the directory is mounted rather than the file because systemd-timesyncd creates the file only after the first sync, and a file bind mount of a missing path breaks at boot. When the directory is absent (another NTP client or distribution), the 2 min fallback applies. Only that directory is mounted, never all of `/run/systemd`, which would expose systemd sockets to a root container. Raspberry Pi OS restores a slightly old time from fake-hwclock, so the NTP step is forward and can expire several deadlines at once; the scheduler processes them one by one with their normal end reasons. Log segments store a boot ID plus wall and monotonic anchors.
- KTD4. **A board is its fingerprint; it owns one or more interfaces, each in a slot.** ESP fingerprints are the MAC. A DevKitC plugged in through both UART and native USB is one board with two interfaces, not two boards, and the tunnel prefers `uart`. Espressif USB-Serial/JTAG interfaces report the chip MAC as their USB serial number, so they are fingerprinted without an esptool probe and linked to a UART interface with the same MAC. First-sight esptool probes run through one global probe queue, because only the probe reveals that two unknown devices are the same chip, and a not-yet-identified device that disappears during an in-flight probe gets the same 10 s grace as a known board. Strong fingerprints (MAC, unique USB serial) roam across slots with their tags and holds. Weak fingerprints (no serial, or known junk serials such as `0001`) are bound to their slot. Board IDs are `<short chip>-<6 hex of a hash of the fingerprint>`, matching the spec's `c6-a1b2c3`: `esp32`, `s3`, `c3`, `c6` for ESP chips and `serial` for generic-serial boards.
- KTD5. **Device events come from a pluggable source; topology comes from sysfs.** Production runs `udevadm monitor --udev --property` for the `tty` and `usb` subsystems as a supervised child process, plus a sysfs scan at startup and periodically to catch missed events; tests use a fake source. The `udev` npm package is unmaintained and the `usb` package does not see tty nodes, so neither is used. This needs `network_mode: host` and `/run/udev` mounted read-only. The USB path of a device maps to a hub and port; ports that lead to downstream hubs are not exposed as slots, and USB3 twin ports are merged with their USB2 side (spec, UH720 port map).
- KTD6. **Hardware tools run as supervised subprocesses with hard timeouts.** esptool and espefuse (pinned v5.x in a Python venv inside the image) and uhubctl are spawned per operation with a timeout, kill on expiry, and structured result parsing. Nothing GPL is imported (spec, Publication). esptool v5 names commands and options with hyphens (`chip-id`, `read-mac`, `erase-flash`, `--before no-reset`); the hyphenated forms are used so logs stay free of deprecation noise. esptool does not read `flasher_args.json`, so the server parses it into `write-flash` arguments. eFuse dumps use `espefuse summary --format json`. uhubctl runs with `-S` (sysfs is read-only in the container) and needs `/dev/bus/usb`. The serial port handle is closed before esptool starts, because both take an exclusive lock.
- KTD7. **Session logs are segmented binary record files with opaque cursors.** Each record holds a monotonic µs timestamp, a direction (board-to-agent or agent-to-board), and bytes, plus marker records for gaps, resets, baud changes, interface changes, and restarts. Files live under `/data/logs/<lease>/<board>/` in segments indexed in SQLite. Cursors are opaque strings (segment plus offset). A free-disk floor stops recording with a gap marker before SQLite can be starved.
- KTD8. **The server terminates RFC2217; the CLI is a byte pipe while connected.** WS binary frames carry the raw RFC2217/telnet stream between the CLI's local TCP listener and the server; WS text frames carry control messages (lease ended, interface changed, power events). The server answers every setting and control request immediately, sends modem-state notifications, and escapes IAC bytes in both directions, because pyserial raises after 3 s without a reply; plain `rfc2217://` then works without `?ign_set_control`. The server's tunnel talks to a `SerialEndpoint` abstraction, implemented now by the logical port and later by a provider-backed virtual board, so the provider contract the spec asks for fits without reworking the tunnel. WebSockets use `upgradeWebSocket` from `@hono/node-server` 2.x (`@hono/node-ws` is deprecated), with the token checked before the upgrade and backpressure taken from the underlying socket's buffered amount. Resuming after a drop or a server restart departs from the pure pipe on purpose:
  - The server persists each tunnel's RFC2217 session state (negotiated telnet options, baud, line state) and a resumed WebSocket starts in the already-negotiated state instead of renegotiating.
  - During the gap the CLI parses just enough RFC2217 to cut the client's stream at IAC boundaries. It answers baud, control, and purge requests locally (pyserial would raise after 3 s otherwise), drops data bytes, and replays the latest requested control state when the WebSocket is back.
- KTD9. **ESP reset sequences are recognized on the logical port and executed by the driver, per interface type.** DTR/RTS changes arriving over RFC2217 are fed through a model of the standard DevKit auto-reset circuit, which derives EN and IO0 from the two lines; DTR and RTS both asserted leaves EN high, exactly like a real board. An EN rising edge with IO0 low is bootloader entry, and an EN rising edge with IO0 high is a normal reset. This deliberately differs from esptool's `esp_rfc2217_server`, which treats any DTR-on as bootloader entry and would push a board into download mode whenever a plain pyserial or PlatformIO client opens the port (pyserial asserts DTR and RTS on open). Outside a recognized sequence, the policy depends on the interface: on a UART bridge, changes are applied to the line as a local port would; on USB-Serial/JTAG, line changes never reach the device raw, because the peripheral itself treats RTS/DTR states as reset and download requests, so only the driver's sequence is executed physically. A third interface class, `usb-cdc` (any USB serial device that is not Espressif USB-Serial/JTAG, e.g. TinyUSB CDC exposed by the agent's firmware after `board.interface_changed`), passes line changes and baud changes straight through without sequence recognition, because such firmware relies on them (Arduino waits for DTR, a 1200 baud touch enters the bootloader). All ports are opened with `hupcl: false`, so the server closing and reopening a port (healthcheck, esptool handover, re-enumeration, restart) does not drop DTR/RTS and reset a board under a lease. The driver then runs the sequence that fits the board's interface: the classic or tight reset for UART bridges, and the USB-Serial/JTAG reset for native-USB boards. Over `rfc2217://`, esptool cannot see the device's VID/PID and always sends the classic sequence, and Espressif lists USB-Serial/JTAG as unsupported over RFC2217, so this translation is what makes native-USB boards work through the tunnel. Every serial control call passes both DTR and RTS, because `serialport` fills missing ones with defaults. While a server-side operation or power cycle runs, agent bytes and control changes are dropped (Key Decision on dropping writes).
- KTD10. **Activity that extends a lease.** Any owner API or WS call that names the lease (including an explicit `renew`), plus tunnel bytes in either direction while a tunnel client is connected. Server-side recording without a tunnel, the UI preview, and an idle open tunnel do not count. Clients that own a bounded lifetime may renew on their own: `by exec` renews while its child process runs (it always releases on exit), so a long build inside it does not lose the board. This follows the spec's "traffic in either direction" while keeping forgotten leases from living forever on a board that only records.
- KTD11. **Lease requests are idempotent and grants cannot be lost.** `POST /leases` accepts an `Idempotency-Key` (the CLI always sends one) remembered per token for 10 min. A granted ticket answers `GET` and heartbeat with its `leaseId`. A CLI that gives up waiting deletes its ticket and releases the lease if the answer says it was already granted. A granted lease must be claimed within its requested `idleTimeout`. Until it is claimed (the first call that names the lease), a heartbeat on the granted ticket counts as touching the lease, so a client that keeps heartbeating (the CLI, the MCP server while its agent is active, KTD19) keeps it, while a dead client loses it after `idleTimeout`. After the claim, ticket heartbeats have no effect on the lease, so they can never keep an abandoned lease alive (KTD19). The idempotency keys are persisted, so a CLI retrying `POST /leases` after a server restart still gets the same lease or ticket.
- KTD12. **Matchable boards and unsatisfiable tickets.** `no_matching_board` is decided against boards that are present and in `free`, `leased`, `cleaning`, `probing`, `power_cycling`, or `powered_off`, plus `unidentified` boards for `generic-serial` selectors only, plus boards under a manual hold (present or unplugged) for selectors that name them by `boardId`; such a ticket waits for the hold to end. A waiting ticket whose selector has had no matchable board for 60 s ends as unsatisfiable with a `ticket.ended` event. The queue grants each freed board to the globally oldest ticket whose selector matches; "prefer recoverable" and "prefer powered-on" only choose among free boards and never make a ticket wait. There are no priority tickets: an owner who wants to hold a leased board either force-releases it first or queues an ordinary ticket. Owner tickets need no heartbeat (there is one owner, and the UI can remove them), so closing the browser tab does not drop them.
- KTD13. **Auth is a principal seam in M1 and Better Auth from M2.** Every request resolves to a principal (owner session, agent token, or the admin socket) through one resolver, and lease ownership, per-token limits, and scope checks use that principal. In M1 the resolver is an open-mode stub that returns one implicit development principal and logs a warning at startup; tests inject several principals to exercise ownership. U22 replaces it with Better Auth and removes open mode. First run follows the spec: the users table is empty, the first account is created, and a before-create hook guarded by a transaction blocks any further users. Every route declares its operation scope in the shared registry from M1: `agent` (token or session) or `owner` (session or admin socket); from M2 agent tokens are rejected on owner routes. Better Auth settings that matter:
  - The plugin's per-key rate limit (10 requests per day by default, copied into each key row) is disabled from the first migration.
  - `Authorization: Bearer` is read by our own middleware, which calls the plugin's verification, because the plugin reads `x-api-key` by default.
  - API keys never become sessions, so Better Auth's own routes stay closed to agent tokens.
  - Last-used IP is recorded in our own column, because the plugin does not track it.
  - The auth secret is generated on first start and kept in `/data`. Allowed hosts are built from the hostname, `boardyard.local`, the RPi's interface addresses, and an optional `BOARDYARD_EXTRA_HOSTS` setting (e.g. `boardyard.lan`), and rebuilt when interface addresses change. A rejected `Host` gets an error naming the setting to extend. Any HTTP request or WS upgrade with a `Host` outside that list is rejected (DNS-rebinding guard). An allowed `Origin` is required on every cookie-authenticated mutation and WS upgrade (`/events`, serial preview, tunnel) and on the unauthenticated login, first-run, and first-run import posts.
  - The client IP (rate limiting, last-used IP) is the socket's remote address. `X-Forwarded-For` is trusted only from proxies listed in a `trustedProxy` setting (the documented Caddy option), and Better Auth's IP header setting matches it.
  - Every open WebSocket (`/events`, serial preview, tunnels) is tracked by the API key or session that opened it and is closed with an auth-ended frame when that key is revoked or expires or the session is invalidated, so revocation takes effect immediately and not only through lease ends.
  - The scope middleware fails closed: an `/api` route with no registry entry is denied, apart from an explicit public list (login, first run, `/healthz`, `/api/version`).
  - The Drizzle schema for auth tables comes from Better Auth's generator and is migrated with drizzle-kit (Drizzle 0.45 with better-sqlite3).
- KTD14. **Power is a per-slot backend behind one interface; v1 ships `none` and `fake`.** `none` reports no `power` capability but advertises `power_cycle: emulated` in the board's capabilities, and implements `cycle` as an RTS reset with `emulated: true`; `off` and `on` return `capability_missing`. An agent that checks capabilities first therefore still sees that `cycle` is available. The slot record already carries backend, power verdict (`unverified`, `none`, `per-port`, `ganged`), and the USB3 twin port, and the API reports power state per slot, so the post-1.0 `uhubctl` backend and the automatic verification (U29) plug in without schema or API changes. `fake` exercises the per-port path (off, wait, on, fingerprint check, `power_restored`) in CI so the lease state machine for real power cycles is already proven. (session-settled: user-directed — chosen over building the uhubctl backend in v1: the UH720 cannot cut VBUS; cites R16, R17, R18) (partly superseded: the `uhubctl` backend and the automatic power verification of U29 run in v1, so the UI can say that a slot cannot cut power; `idlePowerOff` stays after 1.0; see [the decision](decisions/boards.md#power-verification-runs-in-v1-reads-the-heartbeats-uptime-and-tests-one-slot-per-hub))
- KTD15. **Three test layers: fakes, esp32sim, hardware checklist.** Unit tests run the domain core against a fake clock, fake device source, fake driver, and fake power backend. CI end-to-end tests run the real server, esp driver, esptool, tunnel, and CLI against esp32sim (KTD16). Each milestone ends with a written hardware checklist on the RPi with the UH720. (session-settled: user-directed — chosen over fake-driver-only CI: the user pointed to esp32sim)
- KTD16. **esp32sim is attached through a virtual serial transport, not a PTY.** PTYs do not carry DTR/RTS, and esp32sim exposes only a WebSocket JSON protocol (`bytes`, `strap`, `reset`, `serial`). The server's serial layer talks to boards through a `SerialTransport` interface: `serialport` for real ttys and an esp32sim transport that maps DTR/RTS edges to `strap` plus `reset` the way a DevKit auto-reset circuit does. For esptool, the esp driver gets a port string; for a simulated board it is `rfc2217://127.0.0.1:<ephemeral>` served in-process by the same RFC2217 code as the tunnel. Simulated boards are enabled only by an explicit dev/CI setting (superseded: simulated boards are boards of the `sim` family that the owner defines, with no setting, and their simulators start on demand; see [the decision](decisions/api.md#simulated-boards-are-boards-of-the-sim-family-that-the-owner-defines)). CI pins esp32sim v0.4.0 or later, where esptool works through the ROM's UART download mode on esp32, esp32s3, esp32c3, and esp32c6, so probe, flash, capture, and cleanup run over UART0 on all four M1 chips. Native USB stays out of the simulator (its USB-Serial/JTAG is a byte FIFO with no re-enumeration) and is covered by the hardware checklist. This transport is the seed of the post-v1 `sim` provider.
- KTD17. **Complete, shared error and exit-code contract.** `packages/shared` owns every error code with `retryable`, `hint`, and `reason`, and its CLI exit code. It adds codes the spec implies but does not list: `long_lease_limit`, `interrupted`, `lease_limit`, `client_outdated` (exit 7), `ticket_expired`, `board_busy_operation` (409), and `image_rejected` (a policy rejection such as secure boot, `retryable: false`, distinct from `flash_failed`). An unsatisfiable ticket ends with `no_matching_board` (exit 3). Events add `ticket.expired`, `ticket.cancelled`, `ticket.ended`, `board.interface_changed`, `lease.power_restored`, and `lease.operation.started` / `.finished`.
- KTD18. **The CLI has no native dependencies and ships as `bun build --compile` binaries plus npm.** It only needs HTTP, WebSocket, and TCP listeners, so one binary per OS is practical (spec, Stack). Binaries are built with config autoloading off (no `.env` or `bunfig.toml` pickup from the working directory). The WebSocket client must send the Bearer header on both Bun and Node, so the CLI uses the `ws` package rather than the runtime's built-in client, and CI runs the tunnel tests on both runtimes. The MCP server uses the v2 TypeScript SDK (`@modelcontextprotocol/server`, zod 4) and never writes to stdout outside the protocol.
- KTD19. **The MCP server exposes primitive tools and owns no hidden lease lifetime.** Tools: `list_boards`, `get_board`, `acquire` (bounded wait, returns a lease or a ticket), `wait_ticket`, `get_lease`, `list_my_leases`, `renew`, `release`, `flash` (optional capture), `reset`, `power`, `read_serial` (explicit server-side cursor, byte limit, optional `until_pattern` and timeout), `write_serial`, `open_tunnel` / `close_tunnel` (returning an `rfc2217://127.0.0.1:<port>` URL for esptool or idf.py), and `get_events`. It heartbeats only tickets it created, and only while the agent has called some tool within the request's `idleTimeout`, so a ticket or granted-but-unclaimed lease that the agent abandoned expires after `idleTimeout` even though the MCP process stays alive. It never renews leases in the background. On exit it cancels its tickets and closes its tunnels; leases fall to `idleTimeout`, so an MCP restart mid-task does not lose the board. `by run` and `by exec` stay CLI workflows.
- KTD20. **Persisted line state and dirty flags make restarts boring.** The server persists the last baud rate and DTR/RTS state per lease and re-applies them after a tunnel resume or restart. A `needs_cleanup` flag per board is set when a lease ends and cleared only by a finished cleanup, so a restart or unplug in the middle of cleanup reruns it from the start. Cleanup's first step re-reads the fingerprint, so a board swapped during downtime is treated as replaced instead of diffed against the wrong eFuse baseline.
- KTD21. **One version for the whole repo, released by release-please; images built on native runners.** release-please runs with a single root component and updates each package's `package.json` as an extra file (its pnpm workspace support is undocumented, so the workspace and linked-version plugins are avoided). The multi-arch image is built on native amd64 and arm64 runners and merged into one manifest, because every native dependency (serialport, better-sqlite3) ships prebuilt binaries and QEMU only slows installs down.
- KTD22. **Per-board lease operations address a lease item.** Tunnel, flash, reset, power, and log take a `board` parameter that is optional when the lease holds one board and required otherwise, and the one-local-connection rule applies per lease item. Multi-item leases (R6) exist in the M1 data model and the API contract is public from M1, so addressing has to be in place before M3 adds the CLI surface.
- KTD23. **`boardyard admin` talks to the running server, not to the database.** The server listens on a Unix socket under `/data` (mode 0600) for owner-scope operations from the registry, and admin board and lease commands go through it into the scheduler (KTD2). Writing rows directly would be invisible to the in-memory state until a restart and could be overwritten. Only `reset-password` (M2), which touches auth tables alone, may work while the server is down.
- KTD24. **Flash health comes from signals the farm already produces, plus a deep test only on suspicion.** Every write through esptool (cleanup and server-side flash) is verified by esptool's MD5 check; the idle firmware self-test runs on every cleanup; and the server counts erase cycles per board region from its own erase and flash operations to estimate wear against about 100k cycles. The estimate is a lower bound: writes made through the tunnel or by the agent's firmware at runtime (NVS, logs, wear-levelled filesystems) are invisible to the farm, so the UI and API label it "wear caused by the farm (lower bound)", and verify and self-test failures remain the real alarms. A deep test (write a pattern over the used region, read it back with `read-flash`, compare, erase) wears flash itself, so it runs only after a failure signal or when the owner asks, never on a schedule. The same counters form the board's odometer: they are keyed by fingerprint, so a board keeps its history when moved to another slot; boards with weak, slot-bound fingerprints (KTD4) keep it per slot, and the UI says so. The odometer is part of the backup export (R29), because it cannot be rebuilt from logs.

### High-Level Technical Design

**Components**

```mermaid
flowchart TB
  subgraph Agent machine
    Tool[esptool / idf.py / pyserial]
    CLI[by CLI]
    MCP[by mcp]
    Tool -->|rfc2217://127.0.0.1| CLI
    Tool -->|rfc2217://127.0.0.1| MCP
  end
  subgraph RPi container
    API[HTTP + WS API]
    Core[Lease engine and scheduler]
    DB[(SQLite WAL)]
    Boards[Board registry and drivers]
    Ports[Logical ports and session logs]
    Tunnel[RFC2217 terminator]
    Power[Power backends]
    Clean[Cleanup and healthcheck]
    Dev[Device event source]
    Web[Web UI SPA]
  end
  CLI -->|REST + WS, Bearer token| API
  MCP -->|REST + WS, Bearer token| API
  Web -->|REST + WS, session| API
  API --> Core
  API --> Tunnel
  Core --> DB
  Core --> Boards
  Core --> Clean
  Core --> Power
  Tunnel --> Ports
  Dev --> Boards
  Boards --> Ports
  Clean --> Boards
  Ports -->|serialport or esp32sim transport| HW[Boards on UH720]
  Boards -->|esptool subprocess| HW
  Power -->|RTS reset; uhubctl after 1.0| HW
```

**Lease lifecycle**

```mermaid
stateDiagram-v2
  [*] --> active: granted (201 or ticket.granted)
  active --> busy: server-side flash, capture, reset
  busy --> active: operation finished or failed
  active --> power_cycling: power cycle, idle timer frozen
  power_cycling --> active: same fingerprint back in time, power_restored
  active --> reenumerating: native-USB board removed
  busy --> reenumerating: removed during driver operation
  reenumerating --> active: back in the same slot within 10 s
  active --> recovering: server stops
  busy --> recovering: server stops, operation ends interrupted
  power_cycling --> recovering: server stops
  reenumerating --> recovering: server stops
  recovering --> active: board found after restart, grace applied
  active --> ended
  busy --> ended
  power_cycling --> ended
  reenumerating --> ended
  recovering --> ended
  ended --> [*]
```

End reasons: `released`, `expired_idle`, `expired_max`, `expired_until`, `revoked_by_user`, `board_removed`, `board_replaced`, `board_error`, `server_restart`. Ending closes tunnels, rejects the ID with `lease_ended`, sets `needs_cleanup`, runs cleanup, and only then grants from the queue (R5). Hold leases never expire and survive the board being absent (R9).

**Ticket lifecycle**

```mermaid
stateDiagram-v2
  [*] --> waiting: POST /leases returns 202
  waiting --> waiting: heartbeat
  waiting --> starving: multi-item ticket older than starvationTimeout
  waiting --> allocating: all items matchable and free
  starving --> allocating: reserved items complete
  allocating --> granted: boards woken and verified
  allocating --> waiting: wake or verification failed, position kept
  waiting --> expired: no heartbeat for ticketTtl
  starving --> expired: no heartbeat for ticketTtl
  waiting --> cancelled: DELETE, UI removal, token revoked
  starving --> cancelled: DELETE, UI removal, token revoked
  waiting --> unsatisfiable: no matchable board for 60 s
  granted --> [*]
  expired --> [*]
  cancelled --> [*]
  unsatisfiable --> [*]
```

Only the oldest starving ticket reserves freed resources, which prevents two starving tickets from deadlocking each other (U32).

**Board status lifecycle**

```mermaid
stateDiagram-v2
  [*] --> probing: device added
  probing --> free: probe ok, eFuse baseline on first sight
  probing --> leased: fingerprint belongs to a recovering lease or a hold
  probing --> unidentified: probe failed, generic-serial
  free --> leased: granted
  unidentified --> leased: generic-serial selector
  free --> powered_off: idlePowerOff on a verified slot (after 1.0)
  powered_off --> probing: woken for a grant
  leased --> power_cycling: power cycle
  power_cycling --> leased: back with same fingerprint
  power_cycling --> error: did not return
  leased --> cleaning: lease ended
  free --> cleaning: idle heartbeat missing
  cleaning --> free: heartbeat within 15 s
  cleaning --> tainted: eFuse dump changed
  cleaning --> unreachable: no download mode, or gone after flash
  cleaning --> error: other step failed
  leased --> unreachable: gone after flash on a non-recoverable board
  free --> offline: unplugged
  leased --> offline: held board unplugged, hold kept
  offline --> probing: plugged back
  unreachable --> probing: admin retry, or re-enumerates after BOOT and reset
  error --> probing: admin retry or replug
  tainted --> probing: admin rebaseline
  free --> disabled: excluded from pool
  disabled --> probing: re-enabled
```

**Tunnel and reset path**

```mermaid
sequenceDiagram
  participant T as esptool (agent)
  participant C as by attach
  participant S as Server tunnel
  participant P as Logical port
  participant D as esp driver
  T->>C: TCP connect 127.0.0.1:port
  C->>S: WS /leases/:id/tunnel (Bearer)
  S->>S: check lease owner and state
  T->>C: RFC2217 SET-BAUDRATE, SET-CONTROL DTR/RTS
  C->>S: raw bytes (binary frames)
  S->>P: baud change, control line edges
  P->>D: recognized bootloader sequence
  D->>P: executes reset with local timing
  P-->>S: board bytes (also to session log)
  S-->>C: RFC2217 data
  C-->>T: data
  Note over S,C: on lease end, S sends a text frame and closes. On a drop, C keeps the local port open and reconnects with backoff.
```

**esp32sim in CI**

```mermaid
flowchart TB
  E2E[e2e test runner] -->|by CLI| Srv[boardyard server, sim boards enabled]
  Srv --> ST[esp32sim transport]
  ST -->|WebSocket JSON: bytes, strap, reset| Sim[esp32sim --web, one process per board]
  Srv -->|esptool --port rfc2217://127.0.0.1:N| Loop[in-process RFC2217 endpoint]
  Loop --> ST
```

### Output Structure

```text
.
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── docker/
│   └── Dockerfile
├── docker-compose.yml
├── .github/workflows/        # ci.yml, nightly.yml, release.yml
├── docs/
│   ├── spec.md
│   ├── plan.md
│   ├── features/             # user and technical document per feature, ownership map
│   ├── decisions/
│   └── guides/               # install, host-setup, hardware-checklist, agent-instructions, ...
├── firmware/idle/            # ESP-IDF project, one build per chip
├── packages/
│   ├── shared/src/           # schemas, errors, events, operations, version
│   ├── server/src/
│   │   ├── api/  auth/  admin/  backup/  db/  events/
│   │   ├── devices/          # event sources, topology, sim transport
│   │   ├── drivers/          # contract, esp, generic-serial, fake
│   │   ├── boards/  serial/  leases/  power/  tunnel/  cleanup/
│   │   └── main.ts
│   ├── web/src/
│   └── cli/src/              # by commands, mcp, tunnel client, config
└── test/e2e/                 # esp32sim end-to-end suite
```

### Sequencing

```mermaid
flowchart TB
  U1 --> U2 --> U3 --> U4
  U4 --> U5 --> U6 --> U7
  U3 --> U9
  U9 --> U6
  U6 --> U8
  U9 --> U11
  U7 --> U12
  U8 --> U12
  U11 --> U12
  U12 --> U36
  U14 --> U36
  U36 --> U13
  U7 --> U13
  U11 --> U13
  U1 --> U14
  U14 --> U15
  U36 --> U15
  U9 --> U15
  U8 --> U16
  U9 --> U16
  U6 --> U10
  U13 --> U10
  U15 --> U10
  U11 --> U17 --> U18
  U13 --> U17
  U16 --> U17
  U12 --> U18
  U36 --> U18
  U10 --> U19
  U13 --> U19
  U15 --> U19
  U16 --> U19
  U18 --> U19
  U14 --> U20
  U19 --> U20 --> U21
  U21 --> U22 --> U23 --> U24 --> U25
  U25 --> U26
  U25 --> U27
  U25 --> U28
  U8 --> U30
  U25 --> U31
  U21 --> U32
  U22 --> U33
  U32 --> U33
  U33 --> U34 --> U35
```

M1 is U1 to U21 plus U36, M2 is U22 to U31 without U29, M3 is U32 to U35. U29 is described after M3 as post-1.0 work and is not scheduled. Within a milestone, units without a path between them can run in parallel.

### Alternative Approaches Considered

- **Terminate RFC2217 in the CLI and send typed control messages over the WebSocket.** This saves a network round trip per control change. It was not chosen because the server needs a full RFC2217 implementation anyway for the esptool loopback on simulated boards (KTD16) and for future providers, and LAN latency is far below pyserial's 3 s reply window.
- **Bridge esp32sim through a PTY.** It was not chosen because PTYs do not carry DTR/RTS, so esptool's reset sequences would never reach the emulator (KTD16).
- **Ship a thin MCP server in M1.** It was deferred because agents can already drive the CLI through a shell in M1, and the MCP tool set depends on the context fields and cursors that M1 has to settle first (KTD19).

---

## Implementation Units

| U-ID | Title | Key files | Depends on |
|---|---|---|---|
| U1 | Monorepo scaffold and CI skeleton | `package.json`, `.github/workflows/ci.yml` | — |
| U2 | Shared contract package | `packages/shared/src/` | U1 |
| U3 | Database schema, migrations, backup | `packages/server/src/db/` | U2 |
| U4 | Server skeleton, principal seam, admin CLI | `packages/server/src/{main.ts,api,auth,admin}` | U3 |
| U5 | Device events and USB topology | `packages/server/src/devices/` | U4 |
| U6 | Driver contract and board registry | `packages/server/src/{drivers,boards}/` | U5, U9 |
| U7 | ESP driver | `packages/server/src/drivers/esp/` | U6 |
| U8 | Logical ports and session logs | `packages/server/src/serial/` | U6 |
| U9 | Lease engine | `packages/server/src/leases/` | U3 |
| U10 | Restart recovery | `packages/server/src/leases/recovery.ts` | U6, U9, U13, U15 |
| U11 | Lease, ticket, board, event API | `packages/server/src/api/` | U9 |
| U12 | RFC2217 tunnel | `packages/server/src/tunnel/` | U7, U8, U11 |
| U36 | esp32sim transport and RFC2217 loopback | `packages/server/src/devices/sim/` | U12, U14 |
| U13 | Flash, capture, reset, and log routes | `packages/server/src/api/{flash,reset,log}.ts` | U7, U11, U36 |
| U14 | Idle firmware | `firmware/idle/`, `.github/workflows/ci.yml` | U1 |
| U15 | Cleanup and free-board healthcheck | `packages/server/src/cleanup/` | U9, U14, U36 |
| U16 | Power backends and power API | `packages/server/src/power/` | U8, U9 |
| U17 | `by` CLI core | `packages/cli/src/` | U11, U13, U16 |
| U18 | CLI tunnel client | `packages/cli/src/tunnel/` | U12, U17, U36 |
| U19 | End-to-end suite against esp32sim | `test/e2e/` | U10, U13, U15, U16, U18 |
| U20 | Container image and release pipeline | `docker/`, `.github/workflows/release.yml` | U14, U19 |
| U21 | M1 docs and hardware checklist | `docs/`, `README.md` | U16, U20 |
| U22 | Accounts, token auth, first run, login hardening | `packages/server/src/auth/` | U21 |
| U23 | Token management API | `packages/server/src/api/tokens.ts` | U22 |
| U24 | Web UI shell | `packages/web/` | U23 |
| U25 | UI views | `packages/web/src/routes/` | U24 |
| U26 | Board settings, tags, manual hold | `packages/server/src/boards/settings.ts` | U25 |
| U27 | Long leases | `packages/server/src/leases/long.ts` | U25 |
| U28 | Notifications, host health, version check | `packages/server/src/events/` | U25 |
| U30 | Log retention and disk guard | `packages/server/src/serial/retention.ts` | U8 |
| U31 | Backup export and import | `packages/server/src/api/backup.ts` | U25 |
| U32 | Multi-item leases end to end | `packages/server/src/leases/allocator.ts` | U21 |
| U33 | MCP server | `packages/cli/src/mcp/` | U22, U32 |
| U34 | Agent instructions and parity tests | `docs/guides/agent-instructions.md`, `test/e2e/parity.test.ts` | U33 |
| U35 | 1.0 hardening and performance | `test/perf/`, `docs/guides/hardware-checklist.md` | U34 |

### Phase M1: Core without UI

### U1. Monorepo scaffold and CI skeleton

**Goal:** A pnpm workspace with strict TypeScript, linting, formatting, Vitest, MIT license, and a CI workflow that runs lint, typecheck, and tests on every PR.

**Requirements:** R28

**Dependencies:** None

**Files:**
- Modify: `package.json` (it already holds the documentation scripts; see `docs/guides/development.md`)
- Create: `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.workspace.ts`, `LICENSE`, `README.md`, `.github/workflows/ci.yml`, `.editorconfig`, `.gitignore`
- Create: `packages/{shared,server,web,cli}/package.json` and `tsconfig.json` stubs

**Approach:**
- Node 26 LTS pinned via `engines` and `.nvmrc`; pnpm pinned via `packageManager`.
- Conventional Commits enforced in CI on the PR title and on every commit subject of the branch, which release-please consumes in U20: a squash merge of one commit carries that commit's subject, not the title.
- `.context/` stays gitignored.

**Patterns to follow:** None in repo (greenfield).

**Test scenarios:**
- Test expectation: none -- scaffolding; CI running an empty test suite successfully is the check.

**Verification:** `pnpm install`, `pnpm lint`, `pnpm typecheck`, and `pnpm test` succeed locally and in CI on a fresh clone.

### U2. Shared contract package

**Goal:** One package that defines every wire-level contract: zod schemas for boards, slots, selectors, leases, tickets, events, errors, and log cursors; the error-code and exit-code tables; the operation scope registry; and the API version range.

**Requirements:** R21, R22, R23, KTD1, KTD13, KTD17

**Dependencies:** U1

**Files:**
- Create: `packages/shared/src/schemas/{board,selector,lease,ticket,event,log,power,version}.ts`
- Create: `packages/shared/src/errors.ts`, `packages/shared/src/exit-codes.ts`, `packages/shared/src/operations.ts`, `packages/shared/src/index.ts`
- Test: `packages/shared/test/errors.test.ts`, `packages/shared/test/selector.test.ts`

**Approach:**
- Board schema carries status, a `health` object (estimated flash wear, last verify and self-test results, and the odometer summary, KTD24), `unavailableReason`, interfaces, `recoverable`, capabilities (including `power_cycle: emulated` on slots without real power, KTD14), power verdict, `queueLength`, holder, and absolute `idleExpiresAt` / `hardExpiresAt` / `until` on leases (R22).
- Selector schema supports `boardId` or `{family, chip, tags, interface, allowEfuseWritable}`; selector matching lives here as a pure function so server and tests share it.
- Every per-board lease operation schema carries the optional-or-required `board` parameter (KTD22).
- Every operation is registered with an id, HTTP method and path, and scope (`agent` or `owner`); U4 enforces it, U34 tests parity against it.

**Test scenarios:**
- Happy path: a selector `{chip: "esp32c6", tags: ["psram"]}` matches a C6 board tagged `psram` and `bme280@i2c`, and does not match an untagged C6.
- Edge case: a selector without `allowEfuseWritable` never matches a board with `efuse_writable`; with it, it does.
- Edge case: a `boardId` selector matches only that board regardless of tags.
- Error path: every error code in the registry has an exit code, a `retryable` flag, and a hint; a test fails if a code is added without them.
- Edge case: `client_outdated` maps to exit code 7 and `no_matching_board` to 3 (spec, Client: CLI and MCP).

**Verification:** Server and CLI packages can import the schemas; the error table test enforces completeness.

### U3. Database schema, migrations, and pre-migration backup

**Goal:** SQLite in WAL mode with a Drizzle schema covering the spec's data model, migrations applied at startup after copying the database file, and a repository layer the domain core uses inside transactions.

**Requirements:** R7, R28, KTD2

**Dependencies:** U2

**Files:**
- Create: `packages/server/src/db/schema.ts`, `packages/server/src/db/migrate.ts`, `packages/server/src/db/backup.ts`, `packages/server/src/db/client.ts`, `packages/server/drizzle/` (generated migrations)
- Test: `packages/server/test/db/migrate.test.ts`

**Approach:**
- Tables per spec (Data model): hub, slot, board, board_interface, board_settings, resource, lease, lease_item, ticket, ticket_item, event, setting, plus Better Auth tables generated in U22.
- Tables the plan needs beyond the spec's list:
  - `board_health` (the odometer and flash health from KTD24: erase counters per flash region, flash writes, leases and leased hours, powered hours, cleanups, resets and power cycles, failures by kind, verify, self-test and deep-test results, first-seen date);
  - `operation` (flash, capture, reset in progress, with lease, board, and state) so U10 can close interrupted operations;
  - `log_segment` (KTD7's segment index);
  - `idempotency_key` (KTD11, 10 min retention);
  - a reservation column on `ticket_item` naming the board held for a starving ticket (U32), so the reservation survives restarts;
  - a `tunnel_flashed` flag on `lease_item` (U12), which decides between partial and full erase in cleanup (U15).
- Events are kept for 30 days (notifications until 30 days after being read), so `GET /events?since=` has a defined horizon.
- `lease_item` and `ticket_item` make multi-resource leases first-class from the start (R6); a resource row type covers boards now and `wifi-ap` / `ble` / `sim` later.
- Board carries `needs_cleanup` and `efuse_baseline` (KTD20); ticket carries queue order and the last heartbeat; lease carries mode (`normal`, `long`, `hold`), persisted line state, and UTC deadlines (KTD3).
- Before applying pending migrations, back up the database through SQLite's online backup (better-sqlite3 `backup()`), which includes committed transactions still in the WAL file; a plain file copy would silently miss them after an unclean shutdown. Keep the last few backups with a version and timestamp suffix.

**Test scenarios:**
- Happy path: starting on an empty `/data` creates the database in WAL mode with all tables.
- Happy path: starting with pending migrations creates a backup copy first, then migrates; the copy opens and has the old schema.
- Edge case: starting with no pending migrations creates no backup.
- Edge case: with a committed transaction still only in the WAL file (no checkpoint), the backup contains it.
- Error path: a failing migration leaves the original file untouched and the server exits with a clear message pointing at the backup.

**Verification:** Migration tests pass; a database created by version N opens under version N+1.

### U4. Server skeleton, principal seam, and admin CLI

**Goal:** A runnable server: configuration, Hono app with zod-openapi routes, error middleware producing the spec's error format, `/api/version`, `/healthz`, the OpenAPI document, the principal seam in open mode, operation scopes, and the `boardyard admin` command over the admin socket.

**Requirements:** R19, R21, KTD13, KTD23

**Dependencies:** U3

**Files:**
- Create: `packages/server/src/main.ts`, `packages/server/src/config.ts`, `packages/server/src/app.ts`, `packages/server/src/api/version.ts`, `packages/server/src/api/errors.ts`
- Create: `packages/server/src/auth/principal.ts`, `packages/server/src/auth/open-mode.ts`, `packages/server/src/auth/scope.ts`
- Create: `packages/server/src/admin/cli.ts`, `packages/server/src/admin/socket.ts`
- Test: `packages/server/test/auth/principal.test.ts`, `packages/server/test/api/version.test.ts`, `packages/server/test/admin/socket.test.ts`

**Approach:**
- Config from environment with defaults (`/data`, port, sim boards off; superseded for sim boards, which have no setting: see [the decision](decisions/api.md#simulated-boards-are-boards-of-the-sim-family-that-the-owner-defines)); no config file needed for a normal install.
- The principal resolver (KTD13) runs on every HTTP request and WS upgrade. In M1 it is the open-mode stub: every caller is the one development principal, which has both agent and owner scope (so owner routes are reachable over HTTP in M1), and the server logs at startup that it runs without authentication. Open mode requires `BOARDYARD_INSECURE_OPEN=1`; without it the M1 server refuses to start. The README marks M1 as development-only.
- `boardyard admin status` lists active leases, long leases, and holds, which is what the install guide's update procedure asks the owner to check before `docker compose pull` (the spec's "UI shows running leases before an update" cannot intercept a compose pull).
- Every route is registered with its operation id and scope from U2; the scope check runs in M1 too, so the registry is complete when U22 turns enforcement on.
- The admin socket from KTD23 lives here; `boardyard admin` commands go through it as the owner principal.
- Security headers and the per-principal concurrent lease limit (default 16, configurable; a multi-item lease counts once and owner holds do not count) are wired here; the limit is enforced in U9.
- OpenAPI is generated from the route schemas and also written to the repo by a script so changes show in PRs.

**Test scenarios:**
- Happy path: `GET /api/version` returns the server version and the supported client range.
- Happy path: in open mode, a request without any credentials reaches `/api/v1/boards`, and the startup log contains the no-authentication warning.
- Error path: without `BOARDYARD_INSECURE_OPEN=1`, the M1 server refuses to start and says why.
- Error path: a route registered in the app but missing from the operation registry fails a startup check, so no unregistered route can ship.
- Integration: two principals injected by a test get separate lease ownership through the same resolver (the seam U22 swaps).
- Integration: an admin command sent over the admin socket is applied by the running scheduler and visible in `GET /boards` without a restart.
- Error path: the admin socket file is created with mode 0600.

**Verification:** The server starts in a container-like environment, serves `/healthz`, and the CLI reaches `/api/v1/boards` without a token.

### U5. Device events and USB topology

**Goal:** Turn the kernel's USB and tty hotplug events into slot-addressed device events, with hub identity, stable slot names such as `1-2.1:3`, and the UH720 rules (hub-to-hub ports hidden, USB3 twins merged).

**Requirements:** R1, R2, KTD5

**Dependencies:** U4

**Files:**
- Create: `packages/server/src/devices/source.ts`, `packages/server/src/devices/linux-source.ts`, `packages/server/src/devices/fake-source.ts`, `packages/server/src/devices/topology.ts`
- Test: `packages/server/test/devices/topology.test.ts`, `packages/server/test/devices/fake-source.test.ts`
- Test fixtures: `packages/server/test/fixtures/sysfs-uh720/` (captured sysfs tree from the RPi)

**Approach:**
- At startup, scan sysfs for existing tty and USB devices, then subscribe to hotplug events; both feed the same normalized event (`added` / `removed` with USB path, VID/PID, serial, tty path, interface number).
- Topology resolves a device's USB path to its nearest hub and port; a port whose child is a hub is not a slot; the USB3 peer of a port is recorded on the slot for uhubctl but never shown as a separate slot.
- Hub identity is VID/PID plus USB path, recorded on first sight (used by the post-1.0 power verification, U29).

**Execution note:** Capture a real sysfs tree and a hotplug event log from the RPi with the UH720 early and build tests on those fixtures before writing the Linux source.

**Test scenarios:**
- Happy path: with the UH720 fixture, the seven physical sockets map to slots `1-2:2..4` and `1-2.1:1..4`; `1-2:1` is not a slot.
- Happy path: a CP2102 tty added at USB path `1-2.1.3` produces an `added` event for slot `1-2.1:3` with VID/PID and tty path.
- Edge case: an ESP32-S3 with both a UART bridge and native USB produces two devices in two slots; both events carry their own interface type.
- Edge case: a device on the USB3 side of the hub resolves to the same slot as its USB2 twin.
- Error path: an event for a device outside any hub (e.g. a USB stick on the RPi's own port) is ignored for board purposes.

**Verification:** Plugging and unplugging boards on the RPi produces the expected slot events in the server log.

### U6. Driver contract, board registry, and identity

**Goal:** The driver contract and registry, the `generic-serial` and `fake` drivers, and the board registry that applies the identity rules on every device event.

**Requirements:** R1, R2, R3, R4, R33, KTD4, KTD6

**Dependencies:** U5, U9

**Files:**
- Create: `packages/server/src/drivers/contract.ts`, `packages/server/src/drivers/registry.ts`, `packages/server/src/drivers/generic-serial.ts`, `packages/server/src/drivers/fake.ts`
- Create: `packages/server/src/boards/registry.ts`, `packages/server/src/boards/identity.ts`
- Test: `packages/server/test/boards/identity.test.ts`, `packages/server/test/boards/registry.test.ts`

**Approach:**
- Contract: `match`, `probe`, `reset`, `enterBootloader`, `flash`, optional `erase` and `readEfuse`; every call takes a deadline and an abort signal (R33).
- Drivers are tried in order of specificity; a failed probe falls back to `generic-serial` with status `unidentified` (spec, Flow after plug-in).
- Identity rules per KTD4: same fingerprint returns to its lease; a different fingerprint in a slot that had a leased board ends that lease with `board_replaced` (through the lease engine); removal of a board with an interface under a driver operation or a leased native-USB board opens a 10 s window before it counts as removed.
- Board records survive unplugging as `offline` with tags kept on the fingerprint.

**Test scenarios:**
- Happy path: a new device with a fingerprint never seen gets a new board ID of the form `<short chip>-<6 hex>` (e.g. `c6-a1b2c3`) and status `probing`, then `free`.
- Happy path: the same board replugged into a different slot keeps its ID and tags.
- Edge case: two CH340 boards with no serial in different slots get different IDs, and a CH340 moved to another slot gets a new ID (weak fingerprint, KTD4).
- Edge case: a native-USB board removed and re-added within 10 s in the same slot stays the same board with no `board.removed` event.
- Edge case: re-added with a different VID/PID in the same slot during a lease is the same board and emits `board.interface_changed` (AE1).
- Error path: a probe that exceeds its deadline is killed and the board is `unidentified`, not stuck in `probing`.
- Integration: a different fingerprint in a slot whose board was leased ends that lease with `board_replaced`.
- Edge case: a DevKit seen on both UART and native USB at startup becomes one board with two interfaces; the native interface is linked by its USB serial (MAC) without a second esptool probe, and no `unidentified` board appears (KTD4).

**Verification:** With the fake driver and fake source, the registry passes the identity scenarios; on the RPi, `GET /boards` lists plugged boards.

### U7. ESP driver

**Goal:** The `esp` driver: VID/PID matching, esptool-based probe (chip, MAC, flash size, interfaces), reset and bootloader entry for UART-bridge and USB-Serial/JTAG boards, flash from `.bin` plus offset or `flasher_args.json`, erase, and eFuse dump.

**Requirements:** R1, R3, R4, R13, R15, R33, KTD6

**Dependencies:** U6

**Files:**
- Create: `packages/server/src/drivers/esp/driver.ts`, `packages/server/src/drivers/esp/esptool.ts`, `packages/server/src/drivers/esp/image.ts`, `packages/server/src/drivers/esp/reset.ts`
- Test: `packages/server/test/drivers/esp/esptool.test.ts`, `packages/server/test/drivers/esp/image.test.ts`
- Test fixtures: `packages/server/test/fixtures/esptool/` (recorded esptool outputs per chip), `packages/server/test/fixtures/images/`

**Approach:**
- Matching per spec (Drivers table): `303a:*`, `10c4:ea60`, `1a86:7523` / `55d4`.
- esptool runs as a subprocess with a port string (a tty path, or an `rfc2217://` URL for simulated boards per KTD16), explicit `--before` / `--after` choices, and a timeout; output is parsed into structured results, with esptool version differences isolated in `esptool.ts`.
- The eFuse dump uses espefuse's machine-readable summary and is stored as the baseline on first sight.
- `image.ts` validates uploads: size limit (default 16 MB), offsets inside flash, `flasher_args.json` parsing, and rejection of images that need secure boot or flash encryption where detectable (R15): `flasher_args.json` entries marked `encrypted` and a Secure Boot v2 signature block at the end of an image. A single `.bin` without those signals cannot be classified and is accepted; the eFuse diff after the lease is the safety net. Rejections use `image_rejected`.
- `recoverable` is true when the board has a UART-bridge interface (KTD4).

**Test scenarios:**
- Happy path: recorded esptool output for an ESP32-C6 parses to chip `esp32c6`, a MAC, and flash size; the fingerprint is the MAC.
- Happy path: a `flasher_args.json` from an ESP-IDF build directory produces the right offset and file list.
- Error path: a `flasher_args.json` that references a file missing from the upload is rejected with a clear message.
- Error path: a `flasher_args.json` with an `encrypted` entry, or an image ending in a Secure Boot v2 signature block, is rejected with `image_rejected` (`retryable: false`), unless the board has `efuse_writable`.
- Error path: esptool hanging past the timeout is killed and returns a driver timeout error.

**Verification:** On the RPi, `GET /boards` shows the correct chip and MAC for an esp32, esp32s3, esp32c3, and esp32c6 board, with `recoverable` set for UART-bridge boards.

### U8. Logical ports and session logs

**Goal:** A logical port per board that owns the serial transport, reopens it after re-enumeration, applies baud and line changes, fans out board bytes to subscribers, and records everything to the segmented binary session log with a reader for raw and line formats.

**Requirements:** R12, R14, R32, KTD7, KTD16, KTD20

**Dependencies:** U6

**Files:**
- Create: `packages/server/src/serial/transport.ts`, `packages/server/src/serial/serialport-transport.ts`, `packages/server/src/serial/logical-port.ts`
- Create: `packages/server/src/serial/log-writer.ts`, `packages/server/src/serial/log-reader.ts`, `packages/server/src/serial/log-format.ts`, `packages/server/src/serial/disk-guard.ts`
- Test: `packages/server/test/serial/log-format.test.ts`, `packages/server/test/serial/log-reader.test.ts`, `packages/server/test/serial/logical-port.test.ts`

**Approach:**
- `SerialTransport` is the seam for `serialport` and the esp32sim transport (KTD16); the logical port never touches a tty directly.
- The logical port yields the transport to a driver operation (esptool needs the port) and takes it back afterwards; during the handover agent writes are dropped (Key Decision).
- Recording runs for the whole lease, independent of tunnels; segment rotation by size; the reader resolves `since` as a cursor or a timestamp and exports `lines` as one timestamp per line.
- The disk guard checks free space on `/data` periodically and stops recording with a gap marker below the floor (KTD7).
- Ports are opened with `hupcl: false` (KTD9) so closing and reopening never resets a board.
- A short performance spike runs a synthetic transport at the full rate of seven 921600 baud ports through the logical port and log writer, measuring dropped bytes and event-loop lag, so a bottleneck shows up now rather than at U35.
- After a disconnect, the port is reopened by USB path when the device is added again, since the ttyACM number can change. `serialport` reads and control calls use the libuv thread pool, so the server raises the pool size for seven or more ports.

**Execution note:** Implement the log format and reader test-first; they are a durable on-disk contract.

**Test scenarios:**
- Happy path: bytes written by a fake transport appear in the log with monotonic µs timestamps in order, and the `lines` export starts every line with a timestamp.
- Happy path: reading with `since=<cursor>` returns only bytes after the cursor; a cursor returned after an operation points exactly at the start of that operation's output.
- Edge case: a line split across two segments is exported as one line.
- Edge case: the transport disappears (re-enumeration) and returns; the log has an interface-change marker and no duplicated bytes.
- Error path: free space below the floor writes a gap marker and stops recording; recording resumes with a second marker when space returns.
- Integration: a simulated restart writes a restart gap marker at the start of the new segment (R7).
- Integration: seven synthetic transports at 921600 baud for 5 minutes preserve every byte in order and keep p99 event-loop delay below 50 ms. Report the maximum delay and the number of samples above 50 ms. Use measurements on the Raspberry Pi 4 in hardware checklist #47 to set a limit for individual pauses.

**Verification:** On the RPi, a board printing at 115200 for 10 minutes produces a log whose `lines` export matches what `idf.py monitor` shows locally.

### U9. Lease engine

**Goal:** The serialized domain core: selector resolution, allocation, tickets and queue order, timers, activity accounting, ownership, per-token limits, end reasons, and the post-end sequence.

**Requirements:** R5, R6, R16, R22, R31, KTD2, KTD3, KTD10, KTD11, KTD12

**Dependencies:** U3

**Files:**
- Create: `packages/server/src/leases/scheduler.ts`, `packages/server/src/leases/engine.ts`, `packages/server/src/leases/allocator.ts`, `packages/server/src/leases/timers.ts`, `packages/server/src/leases/activity.ts`, `packages/server/src/clock.ts`
- Test: `packages/server/test/leases/engine.test.ts`, `packages/server/test/leases/allocator.test.ts`, `packages/server/test/leases/timers.test.ts`

**Approach:**
- Every mutation is a command on the scheduler (KTD2); commands persist and then publish events.
- Allocation handles a list of items atomically from the start (R6); single-board leases are one-item leases. Starvation reservation is added in U32.
- Free-board choice prefers `recoverable`, then powered-on, then least recently used (KTD12).
- Ending a lease publishes `lease.ended`, marks boards `needs_cleanup`, hands them to cleanup (U15 registers as the cleanup handler; until then a reset-only stub), and grants from the queue when cleanup reports the board free.
- Default parameters come from the `setting` table with the spec defaults.

**Execution note:** Implement test-first against the fake clock; the state machine is the riskiest logic in M1.

**Test scenarios:**
- Happy path: a request with a free matching board returns a lease immediately (201 semantics).
- Happy path: a request with only busy matching boards returns a ticket with position 1; releasing the busy lease grants the ticket after cleanup completes (AE2 ordering).
- Covers AE2. The older of two matching tickets gets the freed board even when the newer one has a more specific selector.
- Covers AE3. A selector with no matchable board fails with `no_matching_board` and lists the chips and tags that exist.
- Edge case: a ticket with no heartbeat for `ticketTtl` is removed and emits `ticket.expired`.
- Edge case: a waiting ticket whose last matchable board went `offline` ends after 60 s as unsatisfiable (KTD12).
- Edge case: a granted lease that is never claimed and whose ticket gets no heartbeat ends `expired_idle` after its `idleTimeout` (KTD11).
- Edge case: after a lease is claimed, further heartbeats on its ticket do not move its idle deadline.
- Edge case: activity resets the idle deadline; tunnel bytes with no connected client do not (KTD10).
- Edge case: `maxDuration` ends a continuously active lease with `expired_max`.
- Error path: a token at its concurrent lease limit gets `lease_limit`.
- Error path: a second principal calling any operation on the lease gets `lease_not_owned`.
- Error path: any operation on an ended lease gets `lease_ended` with the end reason.
- Integration: ending a lease closes tunnels before the board enters cleaning and before any ticket is granted.

**Verification:** The engine test suite covers every lease and ticket transition in the High-Level Technical Design diagrams.

### U10. Restart recovery

**Goal:** On startup, rebuild leases, tickets, and slot state from SQLite, apply grace periods, match leased boards without probing, end leases whose board is missing, and rerun interrupted cleanup.

**Requirements:** R7, KTD3, KTD20

**Dependencies:** U6, U9, U13, U15

**Files:**
- Create: `packages/server/src/leases/recovery.ts`
- Test: `packages/server/test/leases/recovery.test.ts`

**Approach:**
- Recovery runs after the initial device scan and before the API accepts requests.
- Leased boards are matched by slot and USB serial only; full fingerprint verification waits for cleanup (KTD20).
- Idle deadlines and ticket heartbeats get the grace (default 2 min); absolute deadlines wait for clock sync (KTD3).
- Operations recorded as in progress are closed as `interrupted`; boards with `needs_cleanup` rerun cleanup from step one.

**Test scenarios:**
- Covers AE4. An active lease whose board is present after restart stays active with idle deadline at least now plus grace.
- Happy path: tickets come back in their original order.
- Edge case: a lease whose board is missing after the initial scan ends with `server_restart`; other leases are untouched.
- Edge case: a lease past `maxDuration` by wall clock after a long outage ends `expired_max` only after the clock is synchronized.
- Edge case: the timesync directory is present but NTP never syncs (no internet); `until` and post-restart deadlines are enforced after 15 min and a "clock not synchronized" notification is stored, while `maxDuration` in the same run is enforced on time from the monotonic clock.
- Edge case: the container starts before the host's first time sync; deadlines are not enforced until the `synchronized` file appears in the mounted directory, and are enforced from then on.
- Edge case: a forward clock step after sync expires several leases; each ends once with its own reason and the queue is granted in order.
- Integration: reopening the logical port after a restart, on a fake transport, issues no DTR/RTS changes (the on-hardware uptime check is in the U21 checklist).
- Edge case: a board with `needs_cleanup` restarts cleanup from the first step.
- Error path: a flash recorded as in progress is reported as `interrupted` to the agent's next call, and the lease stays active.

**Verification:** Restarting the container during an attached session on the RPi keeps the lease (hardware checklist).

### U11. Lease, ticket, board, and event API

**Goal:** The agent REST and WS API from the spec's table except the board-operation routes (flash, reset, and log belong to U13, power to U16, the tunnel to U12), plus `GET /leases?owner=me`, `GET /events?since=`, idempotent `POST /leases`, and responses carrying the context fields from R22.

**Requirements:** R5, R21, R22, KTD11, KTD17

**Dependencies:** U9

**Files:**
- Create: `packages/server/src/api/boards.ts`, `packages/server/src/api/leases.ts`, `packages/server/src/api/tickets.ts`, `packages/server/src/api/events.ts`, `packages/server/src/events/bus.ts`, `packages/server/src/events/store.ts`
- Test: `packages/server/test/api/leases.test.ts`, `packages/server/test/api/events.test.ts`

**Approach:**
- Routes are thin: validate with the shared schemas, call the scheduler, map domain errors to the shared error table.
- `/events` WS and `GET /events?since=` read from the same store; agents see events for their own leases and tickets and board-level events (status, added, removed).
- Every operation response includes `logCursor` (R22).
- `POST /leases` accepts an optional `label` to help an agent find a lease again.

**Test scenarios:**
- Happy path: `POST /leases` returns 201 with a lease or 202 with a ticket, both matching the shared schemas.
- Edge case: the same `Idempotency-Key` twice within 10 min returns the same lease or ticket.
- Happy path: `GET /tickets/:id` on a granted ticket returns the `leaseId`.
- Happy path: `GET /leases?owner=me&active=true` lists only the caller's active leases.
- Happy path: a WS client on `/events` receives `ticket.granted` then `lease.ended` for its lease.
- Error path: `GET /events?since=` with a cursor older than retention returns an error the CLI can handle by resubscribing.
- Integration: the generated OpenAPI document contains every HTTP route in the operation registry; WebSocket routes (tunnel, events, preview) are on an explicit exception list.

**Verification:** An HTTP client can complete acquire, renew, and release against the server with the fake driver.

### U12. RFC2217 tunnel

**Goal:** `WS /leases/:id/tunnel`: authenticate, check ownership and state, terminate RFC2217 on the server, map baud and control changes to the logical port, recognize ESP reset sequences, stream data in both directions, and close on lease end.

**Requirements:** R11, R12, KTD8, KTD9, KTD20

**Dependencies:** U7, U8, U11

**Files:**
- Create: `packages/server/src/tunnel/rfc2217.ts`, `packages/server/src/tunnel/esp-reset-detector.ts`, `packages/server/src/tunnel/ws-tunnel.ts`, `packages/server/src/tunnel/endpoint.ts`
- Test: `packages/server/test/tunnel/rfc2217.test.ts`, `packages/server/test/tunnel/esp-reset-detector.test.ts`, `packages/server/test/tunnel/ws-tunnel.test.ts`

**Approach:**
- The RFC2217 module is transport-agnostic (byte stream in, byte stream out) so it also serves the in-process endpoint for simulated boards (KTD16).
- One tunnel client per lease item (Key Decision, KTD22): a second connection to the same board gets a clear error rather than taking over. The tunnel route takes the `board` parameter from KTD22.
- Line state is persisted per lease and re-applied on reconnect (KTD20).
- A text frame announces lease end with its reason before the socket closes.
- The `SerialEndpoint` interface is what a future provider implements (KTD8).
- `rfc2217.ts` exposes a tap on the decoded agent-to-board data (after IAC unescaping, without COM-PORT-OPTION commands). The WebSocket tunnel layer (`ws-tunnel.ts`), not the shared module, attaches an observer to that tap that keeps its parsing state across messages and watches for esptool SLIP frames carrying a flash write or erase command (`FLASH_BEGIN` (0x02), `FLASH_DEFL_BEGIN` (0x10), `ERASE_FLASH` (0xD0), or `ERASE_REGION` (0xD1), sent in the same framing by the ROM loader and the stub) and sets the lease item's persisted `tunnel_flashed` flag, which cleanup reads (U15). The observer matches whole frames, not just a header: a request direction byte, a known command, a length field equal to the bytes up to the closing 0xC0, and for `FLASH_BEGIN` / `FLASH_DEFL_BEGIN` the expected 16- or 20-byte payload, so stray 0xC0 bytes in ordinary serial traffic never match. The KTD9 detector only executes resets; it does not decide how cleanup erases. Keeping the watch out of the shared module matters because the in-process loopback (KTD16) reuses `rfc2217.ts` for the server's own esptool runs on simulated boards; those must never set the flag, or every CI cleanup would become a full erase.

**Execution note:** The USB-Serial/JTAG reset translation (KTD9) is the main hardware risk of M1. Prove esptool `chip-id` and `write-flash` through the tunnel on a real ESP32-C3 or C6 on native USB as early as possible, before the rest of the tunnel is polished; if it cannot work, report to the user and fall back to `by flash` for native-USB boards.

**Test scenarios:**
- Happy path: a pyserial-style client sends SET-BAUDRATE 921600; the logical port switches baud and the server acknowledges.
- Happy path: the DTR/RTS sequence of esptool's classic reset is recognized and executed once through the driver, not passed through edge by edge.
- Happy path: on a board whose interface is USB-Serial/JTAG, the same classic sequence from the client results in the driver's USB-JTAG reset.
- Edge case: a default pyserial open (DTR and RTS both asserted) neither resets the board nor enters download mode, while esptool's classic sequence still enters the bootloader exactly once (KTD9).
- Edge case: on a USB-Serial/JTAG interface, the classic sequence produces no physical line change other than the driver's own reset sequence.
- Edge case: on a `usb-cdc` interface, DTR changes and a 1200 baud change reach the device unchanged and are not interpreted as a reset sequence.
- Edge case: a `FLASH_BEGIN` frame split across two WebSocket messages, with a COM-PORT-OPTION command between the halves, still sets `tunnel_flashed`.
- Edge case: the server's own esptool run through the in-process loopback (server-side flash, probe, cleanup on a simulated board) never sets `tunnel_flashed`.
- Happy path: `esptool write-flash` by the agent through the tunnel sets `tunnel_flashed` on the lease item.
- Edge case: `esptool chip-id`, `read-mac`, or `read-flash` through the tunnel (SYNC and read commands only) does not set the flag, and neither does ordinary serial traffic, including bytes that happen to contain 0xC0.
- Integration: a resumed tunnel (same lease, new WebSocket) starts in the already-negotiated RFC2217 state and does not renegotiate options (KTD8).
- Happy path: every SET-BAUDRATE, SET-CONTROL, and PURGE request gets an immediate reply, so a pyserial client without `?ign_set_control` does not time out.
- Edge case: telnet IAC bytes in data are escaped and unescaped correctly in both directions.
- Edge case: reconnecting after a drop restores the last baud rate and line state.
- Error path: a tunnel request for another principal's lease is refused with `lease_not_owned`.
- Error path: a second concurrent tunnel to the same board of a lease is refused.
- Integration: ending the lease sends the end frame with the reason and closes the socket; the next connection attempt gets `lease_ended`.
- Integration: bytes from the board reach both the tunnel and the session log.

**Verification:** esptool `chip-id` through a tunnel to an RPi board works from a laptop (hardware checklist), and through the sim transport in CI (U36, U19).

### U36. esp32sim transport and RFC2217 loopback

**Goal:** A simulated-board device source and `SerialTransport` backed by esp32sim, plus the in-process RFC2217 endpoint that lets esptool reach a simulated board, proven with esptool `chip-id`, `write-flash`, and `erase-flash` before any unit relies on it.

**Requirements:** R1, R13, KTD15, KTD16

**Dependencies:** U12, U14

**Files:**
- Create: `packages/server/src/devices/sim/sim-source.ts`, `packages/server/src/devices/sim/esp32sim-transport.ts`, `packages/server/src/devices/sim/auto-reset.ts`, `packages/server/src/devices/sim/rfc2217-loopback.ts`, `packages/server/src/api/sim-boards.ts` (the owner routes that define, list and remove simulated boards)
- Modify: `packages/shared/src/operations.ts` (those owner operations, registered first), `packages/server/src/db/schema.ts` and a migration (the `sim_board` table of the definitions: chip, MAC, initial flash image), `packages/server/src/admin/cli.ts` (`boardyard admin` commands for them), `packages/server/src/leases/allocator.ts` (a `sim` board matches only a selector that names `family: "sim"` or its `boardId`), and the places that branch on `family === "esp"`, starting with `packages/server/src/api/boards.ts`, so a `sim` board counts as an ESP board ([the decision](decisions/api.md#simulated-boards-are-boards-of-the-sim-family-that-the-owner-defines))
- Create: `test/e2e/sim-esptool.test.ts`
- Modify: `.github/workflows/ci.yml` (download one exact esp32sim release, starting at v0.4.0, verified by checksum, plus the ROM ELFs; add the e2e job)
- Test: `packages/server/test/devices/sim/auto-reset.test.ts`, `packages/server/test/devices/sim/esp32sim-transport.test.ts`

**Approach:**
- The sim source reads an explicit dev/CI setting listing simulated boards (chip, MAC, initial flash image). (Superseded: the owner defines simulated boards with an owner operation, which the e2e suite calls too, and each simulator starts when a lease needs it; see [the decision](decisions/api.md#simulated-boards-are-boards-of-the-sim-family-that-the-owner-defines).) It starts one `esp32sim --chip <chip> --boot rom --console uart0 --mac <mac> --web <port>` process per board with the pinned ROM ELFs, and never passes `--no-reboot`. Two-core chips default to app boot, which skips the ROM and its strap sampling, and `--no-reboot` disables the `reset` message. The process stays alive across resets so flash contents persist.
- Simulated boards are defined with the owner operations above, by the owner (`boardyard admin`, and the UI form of U26) and by the e2e suite, which calls them over the API in its setup. The sim source starts a board's esp32sim process when a lease needs the board, not at server start, and keeps it while the lease and its cleanup run. A `sim` board is driven by the esp driver, through the loopback below.
- `auto-reset.ts` is the DevKit auto-reset model from KTD9 and sends `strap` (each chip's download or SPI-boot value) followed by `reset` on the EN rising edge.
- On each WebSocket connect, esp32sim replays up to about 64 KB of console backlog before a `board` frame. The transport discards `serial` frames until that frame, filters by `src` for the board's interface, and decodes `hex` when present instead of `data`, so reconnects never duplicate or corrupt log bytes.
- For esptool, the esp driver receives `rfc2217://127.0.0.1:<port>` from `rfc2217-loopback.ts`, which wraps the same transport with the tunnel's RFC2217 module (U12).

**Execution note:** Start by proving esptool `chip-id`, `write-flash`, `read-flash` of the partition table, `erase-region`, and `erase-flash` against one esp32sim process through the loopback (cleanup depends on all of them); also boot the idle firmware (U14) on all four simulated chips and read its heartbeat, since U15 and U19 rely on it. Report anything that fails to the user (Q1) before U13 and U15 build on it.

**Test scenarios:**
- Happy path: esptool `chip-id` through the loopback reports the configured chip and MAC on esp32, esp32s3, esp32c3, and esp32c6.
- Happy path: `read-flash` returns the partition table that `write-flash` wrote, and `erase-region` over one partition leaves the neighbouring partitions intact.
- Happy path: `write-flash` of an app image followed by a normal reset boots that app and its output reaches the transport.
- Happy path: `erase-flash` leaves a board that prints only the ROM's "no valid image" output after reset.
- Integration: the idle firmware boots on esp32, esp32s3, esp32c3, and esp32c6 in esp32sim and prints a heartbeat within 15 s.
- Edge case: DTR and RTS both asserted produce no strap and no reset (auto-reset model).
- Edge case: reconnecting the transport to a running esp32sim does not write the replayed backlog to the log.
- Happy path: a simulated board defined with `boardyard admin` appears in `GET /boards` with family `sim` and the capabilities of an ESP board, and no esp32sim process runs until a lease needs it.
- Edge case: `{chip: "esp32c6"}` never gets a `sim` board, not even when every physical C6 is leased; `{family: "sim", chip: "esp32c6"}` and its `boardId` do.
- Error path: an agent token cannot define or remove simulated boards.

**Verification:** The sim e2e job passes in CI; from this unit on, U13, U15, U18, and U19 add their scenarios to it. On PRs these scenarios run on esp32s3 only; all four chips run nightly and on `main` (Verification Contract). (superseded in part: all four chips run on PRs too; see [the decision](decisions/tooling.md#every-full-ci-run-tests-all-four-chips-in-three-jobs-a-chip))

### U13. Flash, capture, reset, and log routes

**Goal:** The board-operation routes that share the busy-operation machinery: `POST /leases/:id/flash` (multipart upload, validation, local flashing through the driver, and an optional capture that starts before the reset, with separate bootloader and application baud rates), `POST /leases/:id/reset` (normal or bootloader), and `GET /leases/:id/log` (raw or lines, from a cursor or time, using the U8 reader).

**Requirements:** R13, R14, R15, R33

**Dependencies:** U7, U11, U36

**Files:**
- Create: `packages/server/src/api/flash.ts`, `packages/server/src/api/reset.ts`, `packages/server/src/api/log.ts`, `packages/server/src/serial/capture.ts`
- Test: `packages/server/test/api/flash.test.ts`, `packages/server/test/serial/capture.test.ts`

**Approach:**
- The upload route enforces a request body limit equal to the total upload cap before multipart parsing, and streams parts into a per-operation temp directory under server-generated names, so an oversized request is rejected with 413 without being buffered in memory.
- Paths in `flasher_args.json` and part filenames are only keys into the set of uploaded parts. Absolute paths, `..` segments, and names that match no uploaded part are rejected, so an agent can never make the server flash (and then read back) files from `/data`.
- The route takes the `board` parameter from KTD22.
- The flash is a lease operation: it marks the lease busy, emits operation events, returns `board_busy_operation` (409) to a concurrent operation, and drops agent tunnel writes while running.
- Capture opens a recording window before the post-flash reset and returns the window as raw bytes or timestamped lines, plus the cursor range.
- Baud switches from the bootloader rate to the application rate after a time or when a pattern appears; both default to 115200.
- An operation interrupted by a restart is reported as `interrupted` (U10).

**Test scenarios:**
- Happy path: flashing a `.bin` at `0x10000` with `capture=10s` returns success and a capture that contains the ROM bootloader banner from the fake board.
- Happy path: a capture with pattern-based baud switching contains bootloader text at 115200 and application text at 921600.
- Error path: a flash on a board without the `flash` capability returns `capability_missing`.
- Error path: a second operation during a flash returns 409 `board_busy_operation`.
- Error path: esptool failure returns `flash_failed` with esptool's error message, and the lease stays active.
- Error path: a `flasher_args.json` that references `../../data/boardyard.db` or `/data/auth-secret` is rejected before esptool runs.
- Error path: a request body over the upload cap is rejected with 413 before it is fully read.
- Happy path: `POST /leases/:id/reset` with `bootloader` puts the board into download mode and returns a log cursor at the reset.
- Happy path: `GET /leases/:id/log?format=lines&since=<cursor>` returns only lines after the cursor.

**Verification:** `by flash --capture 10s` against each simulated chip in CI returns the expected boot log (U36, U19).

### U14. Idle firmware

**Goal:** A small ESP-IDF firmware that prints the heartbeat line every second, answers `ping`, blinks an LED on `identify` commands, runs the flash and PSRAM self-test, keeps USB-Serial/JTAG enabled, and is built in CI for esp32, esp32s3, esp32c3, and esp32c6 and bundled into the image.

**Requirements:** R8, R34, R35

**Dependencies:** U1

**Files:**
- Create: `firmware/idle/CMakeLists.txt`, `firmware/idle/main/main.c`, `firmware/idle/sdkconfig.defaults`, `firmware/idle/partitions.csv`, `firmware/idle/README.md`
- Modify: `.github/workflows/ci.yml` (firmware build job with cache)
- Create: `packages/server/src/cleanup/idle-heartbeat.ts` (parser)
- Test: `packages/server/test/cleanup/idle-heartbeat.test.ts`

**Approach:**
- Heartbeat format per spec (Idle firmware), versioned with `v1` so the parser can evolve.
- Commands are read explicitly from both UART0 and USB-Serial/JTAG (where the chip has it), each through its own driver and task, and the heartbeat is written to both, instead of relying on the ESP-IDF console, whose secondary USB-Serial/JTAG console is output-only. Without this, `ping` and `identify` would not reach boards that have only native USB. Confirm the console behavior against the pinned ESP-IDF version.
- `identify on [seconds]` starts a distinct, fast blink and `identify off` stops it; it stops on its own after the given time (default 60 s, at most 10 min) so a forgotten command never leaves a board blinking. The heartbeat reports `identify=on|off`.
- The LED comes from a per-board setting passed on the command (`led=auto|none|gpio:<n>|ws2812:<n>`). `auto` uses the chip's DevKit defaults: on S3 it drives both GPIO48 and GPIO38 as WS2812 (the firmware cannot tell DevKitC-1 v1.0 from v1.1); on C3 and C6 it drives GPIO8 so that both a WS2812 (DevKitM-1, DevKitC-1) and an active-low plain LED (C3 SuperMini) blink, by alternating a lit WS2812 frame with the line held low and a dark frame with the line held high; on classic ESP32 it uses the blue LED on GPIO2 found on many boards. The firmware drives the pin only while identifying and releases it afterwards, so a peripheral wired to that pin is touched only on request.
- The self-test uses a dedicated test partition so it never touches application data areas, and rotates the tested sector (boot counter modulo the partition's sectors) so no single sector wears out first. The heartbeat reports which sector was tested.
- CI builds with the official ESP-IDF container for each chip in the same workflow as the tests, cached by a hash of `firmware/`, so the e2e job and the image build (U20) use the same images without cross-workflow artifacts.

**Test scenarios:**
- Happy path: the parser reads `BOARDYARD-IDLE v1 chip=esp32c6 mac=… uptime=… flash=ok psram=8MB` into structured fields.
- Edge case: a heartbeat with `psram=none` parses and reports no PSRAM.
- Happy path: the parser reads `identify=on` from a heartbeat.
- Integration: in esp32sim (U36), `identify on 5` makes the heartbeat report `identify=on` and the configured GPIO toggle, and the heartbeat returns to `identify=off` after 5 s.
- Error path: a line with an unknown version is ignored, not misparsed.

**Verification:** Flashing the idle image on each of the four chips on the RPi prints heartbeats and answers `ping`.

### U15. Cleanup pipeline and free-board healthcheck

**Goal:** Post-lease cleanup (fingerprint check, eFuse diff, erase, idle flash, heartbeat) with the reset-only option, the `tainted` / `error` / `unreachable` outcomes, and the free-board healthcheck by heartbeat, including the probe-based healthcheck for families without idle firmware.

**Requirements:** R8, R15, R3, R34, R35, KTD20, KTD24

**Dependencies:** U9, U14, U36

**Files:**
- Create: `packages/server/src/cleanup/pipeline.ts`, `packages/server/src/cleanup/healthcheck.ts`
- Test: `packages/server/test/cleanup/pipeline.test.ts`, `packages/server/test/cleanup/healthcheck.test.ts`

**Approach:**
- Step zero re-reads the fingerprint (KTD20); step one compares the eFuse dump with the baseline, even in reset-only mode.
- The erase step is partial (Key Decision) unless the lease's `tunnel_flashed` flag is set (U12): the agent sent an esptool flash write or erase command through the tunnel. The flag is defined by content, not by how the board reached download mode, so it covers a DTR/RTS sequence, `reset --bootloader`, a 1200 baud touch, and esptool with `--before no-reset` alike. It reads the partition table the agent left at 0x8000 and erases one range from 0x0 to the end of the partition table (covering the bootloader at its chip-specific offset), every partition the table lists (apps, OTA data, NVS, PHY, data and filesystem partitions), and any region a server-side flash wrote during the lease, rounded to erase sectors. The unused tail of the flash is left alone.
- A full `erase-flash` runs instead when `tunnel_flashed` is set, or when the partition table is missing, invalid, extends beyond the flash size, or sits at a non-default offset. The non-default offset case is intentional, not a gap to fix. Also known and accepted: flash changed without any of the four commands (a program loaded into RAM with `load-ram` that writes flash itself, or `write-mem` / `write-reg` driving the SPI controller directly) is not detected and gets the partial erase. `MEM_*` commands cannot be the signal, because esptool loads its own stub with them on every connection. This affects only test repeatability, not safety, since the eFuse diff still runs.
- Each step has its own timeout; a failure sets the board status and stores an event for notifications.
- Flash health (KTD24): each cleanup records the regions it erased and the esptool verify result, and reads `flash=ok|fail` from the idle heartbeat. A verify failure is retried once; a second failure, or a self-test `flash=fail`, triggers the deep test, which also covers the test partition. A self-test failure whose deep test passes is recorded as a warning on that sector, and further self-test failures trigger at most one deep test per week unless a verify failure occurs, so a weak test sector cannot cause a deep test on every cleanup. A failed deep test sets the board to `error` with reason `flash_worn`, stores a notification, and keeps the board out of the pool. An estimated wear above 80% of the rated cycles stores a warning notification but keeps the board in service. `boardyard admin board flash-test` (and the matching owner route) runs the deep test on demand.
- Identify (R35): an owner route and `boardyard admin board identify <id> [--off] [--seconds N]` send the `identify` command to a free board running the idle firmware, with the board's LED setting, and report the state read back from the heartbeat. A board that is leased, has no idle firmware, or has `led=none` gets a clear error, and the response points to the fallback: the board's slot (hub port) and the unplug check from U25.
- The heartbeat's self-test result fills the `psram` tag automatically (added when PSRAM is reported, never removed by hand-set tags), as the spec allows.
- The healthcheck listens to the free board's heartbeat without resetting it; a missing heartbeat triggers one idle re-flash, then `error`.
- Admin commands `boardyard admin board retry|rebaseline|enable|disable|clean` give the owner a way out of `error`, `tainted`, and `unreachable` before the UI exists; they go through the admin socket (KTD23). The same operations are owner routes, which U25 surfaces as Board view actions, including the spec's manual post-lease cleanup (power cycle, erase, or idle firmware).

**Test scenarios:**
- Happy path: cleanup on a fake ESP board runs fingerprint, eFuse, erase, idle flash, and heartbeat, then marks it `free` and grants the next ticket.
- Happy path: with a valid partition table covering 4 MB of a 16 MB flash, cleanup erases exactly the listed partitions, the bootloader, and the table, and leaves the rest untouched; after cleanup the agent's NVS and filesystem contents are gone.
- Edge case: a server-side flash during the lease wrote outside every listed partition; that region is erased too.
- Error path: an unreadable or corrupt partition table makes cleanup fall back to a full `erase-flash`.
- Edge case: a lease in which esptool flashed through the tunnel ends with a full `erase-flash`; a lease that only used server-side flash ends with the partial erase.
- Edge case: a 1200 baud touch on a `usb-cdc` interface followed by `esptool --before no-reset write-flash` through the tunnel still sets `tunnel_flashed`, and cleanup runs a full `erase-flash`.
- Edge case: a lease whose only tunnel esptool use was `chip-id` ends with the partial erase.
- Edge case: one esptool verify failure followed by a successful retry leaves the board `free` and records the failure in its health.
- Edge case: a self-test `flash=fail` followed by a passing deep test records a warning and keeps the board in service; the next cleanup's self-test failure within a week does not run another deep test.
- Error path: two verify failures in a row run the deep test; a mismatch sets the board to `error` with reason `flash_worn` and stores a notification.
- Edge case: erase counters crossing 80% of the rated cycles store one warning notification and the board stays in the pool.
- Happy path: `admin board identify c6-a1b2c3 --seconds 30` makes the heartbeat report `identify=on`, and `--off` stops it.
- Error path: identify on a leased board is refused and names the board's slot as the fallback.
- Happy path: after a lease with one server-side flash and a cleanup, the board's odometer shows one more lease, its leased time, the flash writes, and one more cleanup.
- Edge case: a board with a MAC fingerprint moved to another slot keeps its odometer; a weak-fingerprint board moved to another slot starts a new one.
- Covers AE6. A changed eFuse dump marks the board `tainted` and stores an event; the board is never granted.
- Edge case: the fingerprint read in step zero differs from the board's; the old board is treated as replaced and the new one goes through probing.
- Edge case: reset-only mode still runs the eFuse diff.
- Error path: no heartbeat within 15 s sets `error`; an `unreachable` result is stored when download mode cannot be entered.
- Edge case: a free board whose heartbeat stops gets one re-flash attempt before `error`.
- Integration: `admin board retry` on an `error` board re-runs probing and cleanup.

**Verification:** After a lease on the RPi, the board shows `cleaning` then `free`, and its serial output is the idle heartbeat.

### U16. Power backends and power API

**Goal:** The per-slot power backend abstraction with `none` and `fake`, the `POST /leases/:id/power` actions, and the lease's `power_cycling` state, shaped so the post-1.0 uhubctl backend plugs in unchanged (KTD14).

**Requirements:** R16, R22, KTD14

**Dependencies:** U8, U9

**Files:**
- Create: `packages/server/src/power/backend.ts`, `packages/server/src/power/none.ts`, `packages/server/src/power/fake.ts`, `packages/server/src/api/power.ts`
- Test: `packages/server/test/power/none.test.ts`, `packages/server/test/api/power.test.ts`

**Approach:**
- New slots start with `none` and status `unverified`; in v1 nothing promotes them (U29 is after 1.0). (superseded: the power verification of U29 runs in v1; see [the decision](decisions/boards.md#power-verification-runs-in-v1-reads-the-heartbeats-uptime-and-tests-one-slot-per-hub))
- `cycle` on `none` resets through RTS and responds with `emulated: true`; `off` and `on` on `none` return `capability_missing`.
- Slot power state is persisted on every change.
- During `power_cycling` the idle timer stops, the tunnel stays open, agent writes are dropped, and the fingerprint is checked when the board returns within 30 s.

**Test scenarios:**
- Covers AE5. `cycle` on a `none` slot resets the board, keeps the lease active, and returns `emulated: true`.
- Error path: `off` on a `none` slot returns `capability_missing`.
- Happy path: `cycle` on a `fake` per-port slot turns the port off, waits 2 s, turns it on, and emits `lease.power_restored` when the same fingerprint returns.
- Edge case: after `off` without `on`, the idle timer runs; lease expiry turns the port back on.
- Error path: the board does not return within 30 s; the lease ends `board_error`.
- Error path: a different fingerprint returns; the lease ends `board_replaced`.

**Verification:** On the RPi, `by power <lease> cycle` on a UH720 slot reboots the board through RTS and the lease survives.

### U17. `by` CLI core

**Goal:** The `by` CLI: config and token lookup, version check, HTTP and WS client from the shared schemas, and the commands `boards`, `acquire`, `flash`, `reset`, `power`, `release`, and `run`, all with `--json` and the exit codes.

**Requirements:** R23, R22, KTD11, KTD17, KTD18

**Dependencies:** U11, U13, U16

**Files:**
- Create: `packages/cli/src/main.ts`, `packages/cli/src/config.ts`, `packages/cli/src/client.ts`, `packages/cli/src/output.ts`, `packages/cli/src/commands/{boards,acquire,flash,reset,power,release,run}.ts`
- Test: `packages/cli/test/config.test.ts`, `packages/cli/test/commands/acquire.test.ts`, `packages/cli/test/commands/run.test.ts`

**Approach:**
- Token lookup: `--token`, then `BOARDYARD_TOKEN`, then `~/.config/boardyard/config.toml` (on POSIX systems, refuse to read it if its permissions are wider than 0600, with a hint; Windows has no such check); server defaults to `boardyard.local`.
- `acquire --wait` heartbeats its ticket, listens for `ticket.granted` on `/events`, and on timeout cancels the ticket and releases a lease that was granted in the meantime (KTD11).
- `run` performs acquire, flash with capture, and release in one, releasing on any exit path including SIGINT and SIGTERM.
- `run --repeat N` flashes once, then performs N rounds of reset plus capture inside the same lease, and releases once at the end, so N runs cost one cleanup. Each round's capture is a separate file or a separate entry in the `--json` array, numbered by round. Only the first round is a first boot (NVS init, PHY calibration, filesystem format); later rounds are warm boots with different output, which the CLI help and agent instructions state. `--cold` erases the data partitions (NVS, PHY, filesystem) before every round so each round starts like the first.
- Every command checks `/api/version` first and exits 7 with `client_outdated` when outside the range.
- Output is human-readable by default and the shared schema shape with `--json`. Stdout carries only the result (a lease object, a URL line, board bytes); progress, queue position, reconnect notices, warnings, and lease-end reasons go to stderr. With `--json`, a waiting `acquire` prints one final object.

**Test scenarios:**
- Happy path: `by acquire --chip esp32c6 --json` prints a lease object and exits 0.
- Covers AE3. `by acquire --chip esp32h2` exits 3 and prints the near-miss suggestions.
- Edge case: `--wait 10m` that times out exits 4 and leaves no ticket or lease behind.
- Edge case: a lease granted while the CLI is cancelling its ticket is released.
- Happy path: `by run --chip esp32 fw.bin --capture 10s` prints the capture and releases.
- Happy path: `by run --chip esp32 fw.bin --capture 5s --repeat 3` flashes once, returns three numbered captures that each start at a reset, and releases once.
- Error path: a failure in round 2 of `--repeat` still releases the lease and reports which rounds completed.
- Happy path: `--repeat 2 --cold` erases the data partitions before round 2, and round 2's capture shows first-boot output again.
- Error path: SIGINT during `by run` releases the lease before exit.
- Edge case: `by acquire --wait --json` while queued writes position updates only to stderr, and stdout holds exactly one JSON object.
- Edge case: a waiting ticket that ends as unsatisfiable exits 3 with `no_matching_board`.
- Error path: a server with an incompatible version makes every command exit 7.
- Edge case: a config file with mode 0644 is refused with a hint to fix permissions.

**Verification:** The commands work against a server running the fake driver; `--json` output validates against the shared schemas.

### U18. CLI tunnel client

**Goal:** `by attach`, `by monitor`, and `by exec`: a local RFC2217 listener on 127.0.0.1 piped to the tunnel WebSocket, with reconnect and backoff that keeps the local port open.

**Requirements:** R11, R23, KTD8

**Dependencies:** U12, U17, U36

**Files:**
- Create: `packages/cli/src/tunnel/local-listener.ts`, `packages/cli/src/tunnel/ws-pipe.ts`, `packages/cli/src/commands/{attach,monitor,exec}.ts`
- Test: `packages/cli/test/tunnel/ws-pipe.test.ts`, `packages/cli/test/commands/exec.test.ts`

**Approach:**
- The listener binds only to 127.0.0.1 on an ephemeral or requested port and prints `rfc2217://localhost:<port>`.
- On WS drop or server restart, the pipe reconnects with increasing backoff while the local socket stays connected; during the gap it acts as the minimal local RFC2217 responder from KTD8 and replays the latest control state on reconnect; a lease-end frame ends the command with exit 5.
- `monitor` uses the same pipe and prints board output to the terminal.
- `exec` acquires, attaches, runs the command with `BY_PORT` set, renews the lease while the command runs (KTD10), then releases on every exit path (AE7).
- `attach --json` prints one JSON line with the URL and port before holding the connection; reconnect notices and the lease-end reason go to stderr.
- `attach`, `monitor`, and `flash` take `--board` for multi-board leases (KTD22).
- The tunnel module is reused by the MCP server (U33).

**Test scenarios:**
- Happy path: `by attach` prints a URL; a TCP client connected to it receives board bytes.
- Edge case: `by exec` whose child is silent for longer than `idleTimeout` keeps its lease.
- Integration: the server restarts, a pyserial client changes `dtr` and the baud rate during the gap, and after reconnect the session continues without a client exception and with the new line state applied.
- Edge case: a telnet subnegotiation (`IAC SB … IAC SE`) split across the moment the WebSocket drops is never forwarded half.
- Covers AE4. A server restart while attached keeps the local socket open and data resumes after reconnect.
- Error path: the lease ends while attached; the command prints the reason and exits 5.
- Covers AE7. Ctrl+C during `by exec` releases the lease before exit.
- Edge case: the listener refuses to bind to a non-loopback address.

**Verification:** `by exec --chip esp32 -- esptool --port $BY_PORT chip-id` works in CI against esp32sim and from a laptop against the RPi.

### U19. End-to-end suite against esp32sim

**Goal:** The CI end-to-end suite that runs the real server, esp driver, esptool, tunnel, cleanup, restart recovery, and CLI against simulated esp32, esp32s3, esp32c3, and esp32c6 boards.

**Requirements:** R1, R7, R8, R11, R13, R14, KTD15, KTD16

**Dependencies:** U10, U13, U15, U16, U18

**Files:**
- Create: `test/e2e/setup.ts`, `test/e2e/acquire-flash-capture.test.ts`, `test/e2e/tunnel-esptool.test.ts`, `test/e2e/restart.test.ts`, `test/e2e/cleanup.test.ts`, `test/e2e/pyserial-open.test.ts`
- Modify: `.github/workflows/ci.yml` (PR e2e job), create `.github/workflows/nightly.yml` (full matrix) (superseded in part: `ci.yml` runs the full matrix every time, and there is no `nightly.yml`; see [the decision](decisions/tooling.md#every-full-ci-run-tests-all-four-chips-in-three-jobs-a-chip))

**Approach:**
- One simulated board per M1 chip, each with a configured MAC. esp32sim runs in real time and full cleanup takes minutes per board, so PRs run a smoke subset on the most mature chip (esp32s3), while the full four-chip matrix runs nightly and on every push to `main`. (superseded in part: PRs run all four chips too, each chip split over three jobs; see [the decision](decisions/tooling.md#every-full-ci-run-tests-all-four-chips-in-three-jobs-a-chip))
- The suite drives the system only through the `by` CLI and the public API, so it doubles as a contract test of the CLI output.
- Gaps found in esp32sim are recorded for the user (Q1), not worked around silently and not filed upstream.

**Test scenarios:**
- Happy path: `by run --chip <chip> hello.bin --capture 5s` returns a capture containing the ROM banner and the app's output, then the board goes through cleanup back to `free` (each of the four chips).
- Happy path: `by exec --chip <chip> -- esptool --port $BY_PORT chip-id` reports the right chip and the configured MAC.
- Edge case: a plain pyserial client opening `$BY_PORT` with default settings neither resets the board nor puts it into download mode (KTD9).
- Integration: restarting the server during `by attach` keeps the lease and resumes data (AE4).
- Integration: cleanup flashes the idle firmware and the heartbeat appears within 15 s.
- Integration: a board can be leased, released, cleaned, and leased again.
- Integration: `by run` (server-side flash only) on a simulated board ends with the partial erase, not a full `erase-flash`.

**Verification:** The PR smoke subset passes on every PR, and the nightly four-chip matrix passes on `main`. (superseded in part: the four-chip matrix runs on every PR; see [the decision](decisions/tooling.md#every-full-ci-run-tests-all-four-chips-in-three-jobs-a-chip))

### U20. Container image, compose, and release pipeline

**Goal:** A multi-arch Docker image with Node, esptool and espefuse in a venv, the idle firmware images, and the web build; a reference `docker-compose.yml` without `privileged`; release-please; GHCR publishing on tags; CLI binaries and the npm package.

**Requirements:** R28, KTD6, KTD18

**Dependencies:** U14, U19

**Files:**
- Create: `docker/Dockerfile`, `docker-compose.yml`, `.github/workflows/release.yml`, `release-please-config.json`, `.release-please-manifest.json`, `docs/guides/install.md` (the documentation contract's rule C2 requires it with the container files)
- Modify: `packages/cli/package.json` (bin, package name `@boardyard/cli`, publishing disabled until the user approves; the npm name is chosen then)
- Test: `test/smoke/container.test.ts` (starts the built image and checks `/healthz` and `/api/version`)

**Approach:**
- Multi-stage build on native runners per architecture, merged into one manifest (KTD21). The image includes the `udev` package, because `serialport` lists ports through `udevadm`.
- Compose: `network_mode: host`, `restart: unless-stopped`, HTTP healthcheck, `/data` volume, `/dev` and `/run/udev` read-only binds, and `device_cgroup_rules` `c 188:* rmw` (ttyUSB), `c 166:* rmw` (ttyACM), and `c 189:* rmw` (USB devices; needed once uhubctl lands, harmless before). The exact set is confirmed on the RPi (Q3).
- The install guide warns about host services that grab new serial devices (ModemManager probing ttyACM, brltty taking CH34x adapters) and how to disable them.
- Before 1.0, releases are prereleases only (`0.x.y-…` image tags on GHCR, no `X`, `X.Y`, or `latest`), and the M1 image refuses to start without `BOARDYARD_INSECURE_OPEN=1` (U4). From the first stable release, tags `X.Y.Z`, `X.Y`, `X`, and `latest`. CLI binaries for linux and darwin (arm64 and x64) and windows x64 are attached to the GitHub Release.
- The npm package is built in CI but never published without the user's explicit consent; npm is public while the repo is private (Goal Capsule stop condition).

**Execution note:** This is mostly packaging; prove it with the container smoke test and a manual run on the RPi rather than unit tests.

**Test scenarios:**
- Integration: the built image starts with an empty volume, serves `/healthz`, and reports its version.
- Integration: `docker compose up -d` on the RPi detects a plugged board without `privileged: true`.
- Test expectation for release config: none -- verified by a dry-run release PR.

**Verification:** A tagged release publishes the image and binaries; `docker compose pull && docker compose up -d` upgrades a running farm without ending leases.

### U21. M1 docs and hardware checklist

**Goal:** The install path (`docs/guides/install.md`, linked from `README.md`), `docs/guides/hardware-checklist.md` with the M1 checks, `docs/guides/host-setup.md` with the author's optional host setup, and the M1 exit run on the four chips.

**Requirements:** R28, Success Criteria (M1)

**Dependencies:** U16, U20

**Files:**
- Create: `docs/guides/hardware-checklist.md`, `docs/guides/host-setup.md`
- Modify: `README.md` (entry point that links to the install guide), `docs/guides/install.md`

**Approach:**
- The checklist covers: board detection on all seven UH720 sockets, chip and MAC per chip, `by run --capture` on esp32, esp32s3, esp32c3, esp32c6, tunnel esptool from a laptop, native-USB re-enumeration during a lease, esptool through the tunnel on a native-USB board, RTS-emulated power cycle, restart during an attached session, a container restart that does not reset the application on a leased board (checked by the board's own uptime, not only by the lease surviving), cleanup to idle firmware, `ping` and `identify` on a board with only native USB, the GPIO8 identify mode on both a C3 DevKitM-1 (WS2812) and a C3 SuperMini (plain LED) (superseded for M1: no DevKitM-1 was available; see [the decision](decisions/firmware.md#m1-closes-without-a-ws2812-on-an-esp32c3)), and `systemctl restart systemd-timesyncd` on the host with the container still seeing the `synchronized` file (superseded: the container sees it again only after it restarts; see [the decision](decisions/server.md#a-restart-of-systemd-timesyncd-needs-a-restart-of-the-container)). The checklist records which interface (UART or native USB) each chip's capture used, since a native-USB capture can miss early ROM output.
- The install guide tells the owner to set the RPi host name to `boardyard` (one `hostnamectl` command), so the default Avahi on Raspberry Pi OS publishes `boardyard.local` without editing files.
- Host setup documents the systemd watchdog, the optional read-only root, and a recommendation to put `/data` on a USB SSD rather than the SD card (seven boards at full speed write about 650 KB/s of logs), all marked as optional. It also shows how to bind-mount the host's `/run/systemd/timesync/` directory (KTD3).
- `docs/features/serial-logs-user.md` states that log timestamps reflect when a chunk arrives from the USB bridge (millisecond-level), not individual bytes, which matters for simulator comparisons, and the install guide documents the update procedure (`boardyard admin status`, then `docker compose pull && docker compose up -d`).

**Test scenarios:**
- Test expectation: none -- documentation; the checklist run is the verification.

**Verification:** The M1 checklist passes on the RPi and the result is recorded in the checklist file with the date and version.

### Phase M2: Human v1

### U22. Accounts, token auth, first run, and login hardening

**Goal:** Better Auth replaces open mode: email and password login, the first-run account screen on an empty users table, server-side registration block, API key verification with `Authorization: Bearer`, scope enforcement, `admin reset-password`, login rate limiting, Host and Origin checks, cookie flags, CSRF protection, and closing WebSockets when credentials end.

**Requirements:** R19, R20, R31, KTD13

**Dependencies:** U21

**Files:**
- Create: `packages/server/src/auth/better-auth.ts`, `packages/server/src/auth/bearer.ts`, `packages/server/src/auth/first-run.ts`, `packages/server/src/auth/rate-limit.ts`, `packages/server/src/auth/ws-registry.ts`, `packages/server/src/admin/reset-password.ts`
- Modify: `packages/server/src/auth/principal.ts` (Better Auth resolver), `packages/server/src/db/schema.ts` (auth tables), `test/e2e/setup.ts` (create the owner account and a token)
- Delete: `packages/server/src/auth/open-mode.ts`
- Test: `packages/server/test/auth/first-run.test.ts`, `packages/server/test/auth/login.test.ts`, `packages/server/test/auth/bearer.test.ts`, `packages/server/test/auth/scope.test.ts`

**Approach:**
- The principal resolver (KTD13) now accepts an owner session or an agent API key; open mode is removed, and every route except the public list requires one of them.
- Better Auth settings per KTD13: per-key rate limit off, Bearer read by our middleware, keys never become sessions, last-used IP in our column, client IP from the socket, Host and Origin checks, secret in `/data`.
- First run is available only while the users table is empty; a before-create hook rejects any user creation once an owner exists, independent of the UI.
- Login is limited per IP (5 per minute) with a delay after failures.
- Cookies are HttpOnly and SameSite=Lax (Secure only behind TLS); owner mutations require a CSRF token or origin check.
- From this unit on, the e2e setup creates the owner account and an agent token before running the suite.

**Test scenarios:**
- Happy path: on an empty install, first run creates the account and logs in.
- Error path: a direct sign-up request after setup is rejected by the server.
- Happy path: a request with a valid token to an agent route succeeds; `last used` and the client IP are recorded.
- Error path: a request without credentials gets 401 with code `unauthorized` in the spec's error format.
- Error path: a valid agent token on an owner route is rejected.
- Edge case: 200 requests in a minute with one token all succeed (the plugin's per-key rate limit is off).
- Error path: creating an API key over HTTP without an owner session fails.
- Error path: the sixth failed login in a minute from one IP is rejected with a rate-limit error, also when each attempt spoofs a different `X-Forwarded-For`.
- Error path: a first-run post or `/events` upgrade with a foreign `Origin` or a `Host` outside the allowed list is rejected.
- Error path: an owner mutation without a valid CSRF token or same-origin header is rejected.
- Happy path: `admin reset-password` sets a new password, invalidates existing sessions, and closes their open WebSockets.

**Verification:** A fresh install shows the setup screen once; after setup, sign-up endpoints refuse requests, and the CLI needs a token to reach the API.

### U23. Token management API

**Goal:** Owner endpoints to create, list, and revoke tokens, with revocation and expiry ending the token's leases and tickets.

**Requirements:** R20, R5

**Dependencies:** U22

**Files:**
- Create: `packages/server/src/api/tokens.ts`
- Test: `packages/server/test/api/tokens.test.ts`

**Approach:**
- Create returns the token once together with the ready-to-paste config command, which includes the server URL the server detects (host name and LAN address), so the CLI never depends on the `boardyard.local` default.
- List shows name, created, last used, last IP, expiry, and active leases.
- Revocation ends leases with `revoked_by_user` and cancels tickets; expiry does the same with a `token_expired` detail. Both also close every open WebSocket of that token (KTD13).

**Test scenarios:**
- Happy path: creating a token returns it once; listing never returns the secret.
- Integration: revoking a token with an attached tunnel closes the tunnel and ends the lease with `revoked_by_user`.
- Edge case: an expired token's leases end with detail `token_expired`.
- Integration: an `/events` socket opened with a token closes as soon as the token is revoked, even when the token holds no lease.
- Error path: an agent token cannot call any token endpoint.

**Verification:** Revoking a token in the UI ends the lease of a running `by attach`.

### U24. Web UI shell

**Goal:** The React SPA served by the server: routing, auth screens (setup, login), the live data layer over `/events`, the layout with the notification icon, and the shared component base.

**Requirements:** R26, R31

**Dependencies:** U23

**Files:**
- Create: `packages/web/index.html`, `packages/web/src/main.tsx`, `packages/web/src/router.tsx`, `packages/web/src/api/client.ts`, `packages/web/src/api/live.ts`, `packages/web/src/routes/{setup,login}.tsx`, `packages/web/src/components/`
- Modify: `packages/server/src/app.ts` (serve the SPA and its assets)
- Test: `packages/web/test/live.test.ts`

**Approach:**
- TanStack Query for data, TanStack Router for routes, shadcn/ui with Tailwind for components (spec, Stack).
- The live layer subscribes to `/events` and updates query caches instead of polling. The layout shows the connection state (live, reconnecting, stale) so the owner never reads stale data unknowingly.
- One shared pattern for query states: loading skeleton, empty message, inline error with retry, and mutation errors as toasts.
- CSP compatible with the SPA (no inline scripts).

**Test scenarios:**
- Happy path: a `board.status` event updates the cached board list without a refetch.
- Edge case: a dropped event socket reconnects and refetches lists once.
- Happy path: an unauthenticated visit redirects to setup when the owner needs setup, otherwise to login.

**Verification:** The UI loads at `http://boardyard.local` on the RPi and shows live board changes when a board is plugged in.

### U25. UI views

**Goal:** The Boards grid, Board detail with read-only serial preview, Queue, Sessions with log download, Tokens, and Settings views from the spec's UI table.

**Requirements:** R26, R20, R14

**Dependencies:** U24

**Files:**
- Create: `packages/web/src/routes/{boards,board,queue,sessions,tokens,settings}.tsx`, `packages/web/src/components/serial-preview.tsx`
- Create: `packages/server/src/api/preview.ts` (owner-only read stream that never counts as activity)
- Test: `packages/web/test/boards.test.tsx`, `packages/server/test/api/preview.test.ts`

**Approach:**
- The Board view has an Identify toggle for free boards (R35). For boards that cannot blink, it shows the slot's physical position on the hub and an unplug check: the UI highlights the slot the moment its device disappears, so unplugging the suspected board confirms it.
- The Board view shows the odometer (first seen, leases, leased and powered hours, flash writes and erase cycles, cleanups, resets, failures by kind) and flash health (estimated wear, last verify and self-test results), and offers the on-demand flash test.
- The Boards grid is laid out by slot and shows board, chip, tags, status, holder, time to expiry, queue length, and power verdict.
- The serial preview is a log view, not a terminal (Key Decision): one row per line with its RPi timestamp, ANSI colors rendered as CSS, only visible rows rendered, autoscroll that pauses when the owner scrolls up, text search, and plain selection and copy. Carriage-return overwrites (progress bars) replace the current line. It reads a server stream from the logical port fan-out and never writes or extends the lease (KTD10).
- Owner actions (force release, remove ticket, exclude from pool, power, manual cleanup) call owner routes. Destructive ones (revoke token, force release, remove ticket, release hold, erase) ask for confirmation, and revoking a token shows how many active leases it will end.
- Every board status has a badge; `error`, `tainted`, `unreachable`, and `offline` are visually distinct as needing attention. The serial preview works for every present board, including free boards (idle heartbeat) and boards in `error`, and shows a placeholder only for boards that are absent or unreachable.
- Tokens: a create dialog (name, optional expiry) ends in a one-time reveal with the config command and a copy button, closable only after explicit acknowledgement.
- Settings is one view in sections: lease defaults (editable, validated against the spec's maxima), power per slot (read-only state; the re-check action arrives with U29 after 1.0), optional long-lease cap (U27), host thresholds and the version-check toggle (U28), log usage (U30), and backup (U31). Each later unit fills its own section.

**Test scenarios:**
- Happy path: the Boards view renders seven slots and shows an empty slot as empty.
- Integration: opening the preview on a leased board does not move the lease's idle deadline.
- Edge case: ESP-IDF log lines with ANSI color codes show in color without escape characters, and a `\r`-driven progress line updates in place.
- Edge case: scrolling up pauses autoscroll and new lines keep arriving; scrolling back to the bottom resumes it.
- Happy path: force release from the UI ends the lease with `revoked_by_user` after confirmation.
- Happy path: the manual cleanup action on a free board runs the chosen cleanup and shows `cleaning`, then `free`.
- Happy path: the Identify toggle on a free board shows it blinking and turns off on the second click or after the timeout.
- Edge case: during the unplug check, unplugging the board highlights its slot within a second.

**Verification:** The owner can complete every action in the spec's UI table on the RPi.

### U26. Board settings, tags, pool exclusion, and manual hold

**Goal:** Per-board settings (tags, note, eFuse protection, don't power off, cleanup mode, excluded from pool, LED for identify), and manual holds that follow the fingerprint across slots.

**Requirements:** R9, R15, R2

**Dependencies:** U25

**Files:**
- Create: `packages/server/src/boards/settings.ts`, `packages/server/src/leases/hold.ts`, `packages/server/src/api/board-settings.ts`
- Modify: `packages/web/src/routes/board.tsx`
- Test: `packages/server/test/leases/hold.test.ts`, `packages/server/test/boards/settings.test.ts`

**Approach:**
- Settings are keyed by fingerprint so they follow the board; for weak fingerprints they stay with the slot (KTD4).
- Turning eFuse protection off adds `efuse_writable` and requires explicit selector opt-in (R15).
- The owner defines and removes simulated boards (chip, MAC, initial flash image) in a form of the UI, through the owner operations of U36 ([the decision](decisions/api.md#simulated-boards-are-boards-of-the-sim-family-that-the-owner-defines)).
- A hold is a lease owned by the user with mode `hold`, no idle or max deadline; on a leased board the UI offers "force release and hold" or an ordinary FIFO ticket for that board; there are no priority tickets (KTD12).
- The per-board `led` setting (`auto`, `none`, `gpio:<n>`, `ws2812:<n>`) feeds the identify command (R35); `none` is the safe choice for a board whose default LED pin drives an attached peripheral (on many C3 boards GPIO8 is also the default I2C SDA). With `auto`, the UI shows which pins will be driven.
- A manual pin is rejected when driving it would hang the idle firmware or cut the farm's link to the board:
  - flash and PSRAM pins: GPIO6–11 on esp32, plus GPIO16–17 on WROVER modules with PSRAM; GPIO26–32, plus GPIO33–37 with octal PSRAM, on S3; GPIO12–17 on C3; GPIO24–30 on C6;
  - USB D−/D+: GPIO19–20 on S3, GPIO18–19 on C3, GPIO12–13 on C6;
  - UART0 TX/RX: GPIO1 and GPIO3 on esp32, GPIO43–44 on S3, GPIO20–21 on C3, GPIO16–17 on C6.
  - USB pins are on the list because releasing one after identify does not restore USB without a reset. The pin lists come from memory of the datasheets and must be checked against them during implementation.

**Test scenarios:**
- Happy path: a held board unplugged and plugged into another slot is still held, with no alarm event.
- Edge case: a ticket for that specific board waits while a generic selector gets another board.
- Edge case: a held board is never powered off by `idlePowerOff`.
- Happy path: tags set on a board appear in `GET /boards` and are matched by selectors.
- Error path: an agent token cannot change board settings or create holds.
- Error path: setting `led=gpio:7` on an esp32 board is rejected as a flash pin.

**Verification:** Holding a board from the UI keeps it out of agent leases until released.

### U27. Long leases

**Goal:** `mode: long` with `until`, the optional per-chip long-lease cap, until extension, the segmented log cap that keeps the first segment, `expired_until`, and UI highlighting.

**Requirements:** R10, R14, KTD3

**Dependencies:** U25

**Files:**
- Create: `packages/server/src/leases/long.ts`
- Modify: `packages/server/src/serial/log-writer.ts` (per-lease cap with first-segment retention), `packages/web/src/routes/sessions.tsx`
- Test: `packages/server/test/leases/long.test.ts`

**Approach:**
- A long request is allocated like any other: immediately when a matching board is free, otherwise as a ticket in the same FIFO queue. No cap applies by default. When the owner sets a per-chip cap in settings, a request that would exceed it fails with `long_lease_limit` instead of waiting.
- `until` cannot exceed the configured maximum (default 7 days) or the token's expiry.
- The long lease keeps recording with no tunnel attached; the agent resumes with the same token and lease ID.

**Test scenarios:**
- Happy path: a long lease survives with no activity for an hour and ends at `until` with `expired_until`.
- Happy path: with one C6 board and default settings, a long C6 request gets the board.
- Happy path: two agents each get a long lease when two matching boards are free; a third long request queues as an ordinary ticket.
- Error path: with an owner-set cap of 1 per chip and one long C6 lease active, a second long C6 request fails with `long_lease_limit`.
- Edge case: when the log exceeds 1 GB, the oldest segments except the first are deleted.
- Happy path: extending `until` within the limit succeeds; beyond it fails.

**Verification:** An overnight soak lease on the RPi keeps recording and can be reattached from a new session.

### U28. Notifications, host health, and version check

**Goal:** Stored notifications with read state, generated from board errors, taint, failed wake-ups, board-caused lease ends, long-lease endings, host disk and temperature, and new releases; the UI icon with a counter and list.

**Requirements:** R27, R10

**Dependencies:** U25

**Files:**
- Create: `packages/server/src/events/notifications.ts`, `packages/server/src/events/host-health.ts`, `packages/server/src/events/version-check.ts`, `packages/web/src/components/notifications.tsx`
- Test: `packages/server/test/events/notifications.test.ts`, `packages/server/test/events/version-check.test.ts`

**Approach:**
- Notifications are a filtered view over the event store with a `read` flag. An `unreachable` board produces a notification with the instruction for its interface (R27): "hold BOOT and reset" on native USB, release EN and GPIO0 and retry on a UART bridge. Flash health produces a warning at high estimated wear and an error for `flash_worn` (R34). A clock that stays unsynchronized past the 15 min wait produces a "clock not synchronized" warning (KTD3).
- The icon's counter is the number of unread notifications.
- The list shows the newest first, the latest 50 with "show more", and each item's level (error, warning, info), text, and time, e.g. "c6-a1b2c3: tainted, eFuse changed after a lease".
- Clicking an item marks it read and opens the board or lease it is about; a "mark all read" control exists; an empty list says there are no notifications.
- The same event for the same board within an hour bumps a count on one item ("×3") instead of adding new ones.
- Host health reads disk usage of `/data` and the RPi temperature; thresholds live in settings.
- The version check queries GitHub Releases at most daily and can be disabled.

**Test scenarios:**
- Happy path: a board becoming `tainted` creates one unread notification.
- Happy path: a board becoming `unreachable` creates a notification that includes the instruction for its interface (BOOT and reset on native USB, release EN and GPIO0 on a UART bridge).
- Edge case: repeated identical events for the same board or host within an hour show as one item with a count.
- Happy path: clicking a notification marks it read, lowers the counter, and opens the related board.
- Happy path: "mark all read" sets the counter to zero.
- Happy path: a newer release produces a "new version" notification once; disabling the check stops requests.
- Error path: the version check failing offline creates no notification and no error spam.

**Verification:** The notification counter on the RPi reflects a board pulled mid-lease.

### U30. Log retention and disk guard

**Goal:** Age and total-size limits for session logs with the never-delete-active rule, disk-full handling, and the usage figures for the UI.

**Requirements:** R30, KTD7

**Dependencies:** U8

**Files:**
- Create: `packages/server/src/serial/retention.ts`
- Modify: `packages/server/src/serial/disk-guard.ts`
- Test: `packages/server/test/serial/retention.test.ts`

**Approach:**
- A periodic sweep deletes the oldest logs of ended leases first when age (default 30 days) or total size (default 2 GB) is exceeded, or when free space is low.
- Logs of active leases are never deleted; if they alone exceed the limits, the disk guard's floor is the last line of defence (KTD7).

**Test scenarios:**
- Happy path: logs older than 30 days of ended leases are deleted.
- Edge case: total size over 2 GB deletes the oldest ended-lease logs until under the limit.
- Edge case: active-lease logs are kept even when they alone exceed the limit.
- Happy path: the usage endpoint reports total log size and free disk space.

**Verification:** U30 verifies usage through `GET /api/v1/settings/logs` and checks that the sweep preserves active sessions. U25 verifies that its Settings view displays those usage figures.

### U31. Backup export and import

**Goal:** Export settings, board settings and odometers, power test results, token hashes, and the account to one JSON file with a schema version; import at first run or later with a preview.

**Requirements:** R29

**Dependencies:** U25

**Files:**
- Create: `packages/server/src/api/backup.ts`, `packages/server/src/backup/{export,import}.ts`, `packages/web/src/routes/backup.tsx`
- Modify: `packages/web/src/routes/setup.tsx`, `packages/web/src/routes/settings.tsx`, `docs/guides/hardware-checklist.md`
- Test: `packages/server/test/backup/roundtrip.test.ts`

**Approach:**
- The export schema is defined in `packages/shared` with its own version.
- First-run import replaces account creation: the setup screen offers "restore from backup" next to creating the account. A later import lives in the Backup section of Settings and merges settings, never replacing the existing account or touching active leases.
- The import flow is: select a file, preview what will change, then confirm or cancel, with inline errors for a newer schema version or a malformed file.
- This unit closes M2: it extends `docs/guides/hardware-checklist.md` with the M2 checks (UI actions, holds, long lease overnight, backup round trip) and records the run.

**Test scenarios:**
- Happy path: export then import into an empty install restores tags, settings, power results, board odometers, and tokens, and the imported tokens authenticate.
- Error path: a file from a newer schema version is rejected.
- Happy path: the preview lists the changes before anything is written.
- Edge case: a later import on a running farm leaves active leases and the account untouched.

**Verification:** Moving the export to a fresh install restores a working farm, and the M2 hardware checklist passes and is recorded.

### Phase M3: Agent v1 and 1.0

### U32. Multi-item leases end to end

**Goal:** Starvation protection for multi-item tickets and the CLI surface for requesting several boards in one lease, completing R6 on top of the M1 allocation model.

**Requirements:** R6

**Dependencies:** U21

**Files:**
- Modify: `packages/server/src/leases/allocator.ts`, `packages/server/src/leases/engine.ts`, `packages/cli/src/commands/acquire.ts`
- Test: `packages/server/test/leases/starvation.test.ts`, `packages/cli/test/commands/acquire-multi.test.ts`

**Approach:**
- Only the oldest starving ticket reserves freed matching resources; reserved boards stay `free` with a reservation marker and are released if the ticket expires.
- Item-to-board assignment uses exhaustive matching (at most seven boards), so overlapping selectors such as two C6s are satisfied correctly.
- One lease ID, one idle timer, one end for all items; a failure of one board ends the whole lease with `board_error` and the board ID.
- The CLI surfaces multi-item requests with repeated `--item` on `acquire` and `--board` on `reset` and `power` (attach, monitor, and flash already have it from U18). The MCP side of multi-board leases belongs to U33.

**Test scenarios:**
- Happy path: a request for two C6 boards gets both atomically or a ticket; never one.
- Edge case: after `starvationTimeout`, single-board requests no longer take the boards the multi-item ticket needs.
- Edge case: two starving tickets do not deadlock; the older one is served first.
- Error path: one board of a two-board lease is unplugged; the whole lease ends with `board_error` naming that board.

**Verification:** `by acquire --item chip=esp32c6 --item chip=esp32c6` returns a two-board lease with one tunnel per board.

### U33. MCP server

**Goal:** `by mcp`, a stdio MCP server with the tool set from KTD19, sharing the CLI's config, client, and tunnel module.

**Requirements:** R24, R22, KTD19

**Dependencies:** U22, U32

**Files:**
- Create: `packages/cli/src/mcp/server.ts`, `packages/cli/src/mcp/tools/*.ts`, `packages/cli/src/commands/mcp.ts`
- Test: `packages/cli/test/mcp/tools.test.ts`, `test/e2e/mcp.test.ts`

**Approach:**
- Tool input and output schemas are derived from the shared zod schemas.
- The `acquire` tool description tells agents to build before acquiring, to request an `idleTimeout` that fits their build loop (up to 30 min), and to call `renew` before long builds, because the MCP server never renews in the background (KTD19).
- `read_serial` maps to the log endpoint with an explicit cursor, a byte limit, and an optional pattern wait, so the agent's context is never flooded.
- `open_tunnel` starts the CLI tunnel module in-process and returns its local URL, one per board on multi-board leases (KTD22); tunnels close when the MCP process exits.
- Lifetime rules per KTD19: heartbeat own tickets only, never renew leases in the background, cancel tickets and close tunnels on exit.

**Test scenarios:**
- Happy path: acquire, flash with capture, `read_serial` with `until_pattern`, reset, read from the returned cursor, release.
- Happy path: `open_tunnel` returns a URL through which esptool `chip-id` succeeds (e2e against esp32sim).
- Edge case: `read_serial` with a byte limit returns a truncated result and a cursor for the rest.
- Edge case: an agent that requested a board and then made no tool call for longer than `idleTimeout` loses the granted, unclaimed lease even though the MCP process is still alive.
- Integration: killing the MCP process while it holds a ticket makes the ticket expire within `ticketTtl`; a held lease expires at `idleTimeout` even while the board prints.
- Happy path: a new MCP process finds a long lease with `list_my_leases` and reads its log by time range.
- Error path: after revocation, the next tool call returns `lease_ended` with `revoked_by_user` and `retryable: false`.
- Edge case: a ticket granted while the agent is busy for longer than `ticketTtl` is still claimable on the next turn, because the MCP server keeps heartbeating it until the claim while the agent keeps calling tools (KTD11, KTD19); once claimed, the lease expires at `idleTimeout` if the agent stops using it, even though the MCP process is still alive.

**Verification:** An agent using only the MCP server completes the M3 success scenario against esp32sim in CI.

### U34. Agent instructions and parity tests

**Goal:** `docs/guides/agent-instructions.md` (also packaged as a skill) and contract tests proving that the CLI and MCP cover every agent-scoped operation and every error code.

**Requirements:** R25, R22, R23, R24

**Dependencies:** U33

**Files:**
- Create: `docs/guides/agent-instructions.md`, `skills/boardyard/SKILL.md`, `test/e2e/parity.test.ts`

**Approach:**
- The instructions cover: checking boards, always releasing, preferring `by run` and `by exec`, not retrying after `revoked_by_user` or `tainted`, the eFuse rule, preferring UART interfaces for captures, checking `recoverable` before flashing firmware that changes USB configuration, resuming with `list_my_leases`, and sizing `idleTimeout` or calling `renew` around long builds.
- The parity test walks the operation registry: every agent-scoped operation has a CLI command and an MCP tool or sits on an explicit exclusion list; every error code has an exit code and an MCP error shape.

**Test scenarios:**
- Happy path: the parity test passes with the current registry.
- Error path: adding an agent-scoped operation without a CLI command or MCP tool fails the test.
- Error path: adding an error code without an exit code fails the test.

**Verification:** The instruction file is short enough to paste into CLAUDE.md, and the parity test runs in CI.

### U35. 1.0 hardening and performance

**Goal:** The 7-board 921600 baud recording test, and the M3 hardware checks plus a regression pass of the M1 and M2 checklists. (superseded in part: the goal included the 1.0 release, which is now the owner's choice outside this unit; see [the decision](decisions/tooling.md#m3-closes-on-its-checks-not-on-a-10-release))

**Requirements:** R32, Success Criteria (M3)

**Dependencies:** U34

**Files:**
- Create: `test/perf/seven-boards.md` (procedure), `test/perf/check-log-integrity.ts`
- Modify: `docs/guides/hardware-checklist.md`, `README.md`

**Approach:**
- Each of seven boards runs firmware that prints a counter pattern at 921600; the integrity script checks the logs for gaps and corruption over 30 minutes.
- Fix any bottleneck found (serial read buffering, log writer batching) inside the units that own them.

**Test scenarios:**
- Integration: 30 minutes at 921600 on seven boards produce logs with no missing counter values.
- Integration: the full M1 to M3 hardware checklist passes on the RPi.

**Verification:** The checklist and the performance test pass on the RPi. (superseded in part: it was "Release 1.0 is tagged after the checklist and the performance test pass"; see [the decision](decisions/tooling.md#m3-closes-on-its-checks-not-on-a-10-release))

### Post-1.0: not scheduled

This unit is kept so the power design stays visible (KTD14); it gets no issue for 1.0.

### U29. Automatic power verification and idlePowerOff

(partly superseded: the `uhubctl` backend, the verification by the idle heartbeat's uptime, one slot per hub, and the owner's re-check are built in v1; the bootloader signal, the radio beacon, the manual LED check, the USB3 twin with `-S`, and `idlePowerOff` are not; see [the decision](decisions/boards.md#power-verification-runs-in-v1-reads-the-heartbeats-uptime-and-tests-one-slot-per-hub))

**Goal:** The `uhubctl` backend (per port, USB3 twin included, run with `-S`, state read back after each action), the power verification test that promotes slots from `unverified` / `none` to per-port or ganged using signals the farm observes itself, a manual LED check only as the last resort, and `idlePowerOff` on verified slots only.

**Requirements:** R17, R18, KTD14

**Dependencies:** U16, U25 (scheduled after 1.0)

**Files:**
- Create: `packages/server/src/power/uhubctl.ts`, `packages/server/src/power/verification.ts`, `packages/server/src/power/idle-power-off.ts`
- Create: `packages/server/src/power/signals/{bootloader,uptime,radio-beacon}.ts`
- Modify: `packages/web/src/routes/settings.tsx` (per-slot power state, re-check action, last-resort manual check)
- Test: `packages/server/test/power/uhubctl.test.ts`, `packages/server/test/power/verification.test.ts`, `packages/server/test/power/idle-power-off.test.ts`

**Approach:**
- Verification runs on a free ESP board in an unverified slot: enter download mode, port off for 2 s, port on, esptool connect without reset; still in the bootloader means power was not cut (spec, Automatic power verification).
- When the bootloader test does not apply, the verifier tries other signals it can observe on its own, in this order:
  - **Uptime continuity.** The board runs firmware the farm controls (idle firmware or a test image) that reports uptime; if uptime keeps counting after the port comes back, power was not cut.
  - **Radio beacon.** The test firmware starts a WiFi AP with a random SSID or a BLE advertisement; the RPi scans, the port is switched off, and the beacon disappearing within a few seconds proves the board lost power (USB data disconnect alone does not stop the radio). This needs a free RPi WiFi or BT adapter, so it never runs while those adapters are leased as M4 resources.
- The manual LED check ("did the LED go off?") is offered only when no automatic signal is available, e.g. a board whose firmware the farm cannot control on a server without WiFi or BT.
- It watches other slots during the off period to detect ganged switching.
- Results are stored per hub identity and slot; a different hub at the same USB path reruns the test.
- `idlePowerOff` turns off a free board 15 min after its last lease when no ticket could match it, prefers powered-on boards at grant time, and wakes, enumerates, and re-probes before the lease becomes active.
- A restart reads power state from the hub rather than powering everything on.

**Test scenarios:**
- Happy path (UH720 behavior, recorded): the board is still in the bootloader after the off period, and the slot is marked `none`.
- Happy path (fake per-port): the board lost power, and the slot becomes per-port with the `power` capability.
- Edge case (fake ganged): turning one port off drops a board on another port, and the slot is marked `ganged`.
- Edge case: a new hub at the same USB path resets the slot to `unverified`.
- Happy path (fake per-port): a free board is powered off after 15 min and woken on grant; the lease becomes active after the probe confirms the fingerprint.
- Error path: a woken board that does not come up is marked `error` and the ticket goes to the next matching board.
- Edge case: a board with "don't power off" or under a hold is never powered off.
- Happy path (fake radio): the beacon disappears after the port is switched off, and the slot becomes per-port; a beacon that stays visible keeps the slot at `none`.
- Edge case: with the RPi's WiFi and BT adapters busy and no controllable firmware, the UI offers the manual LED check instead.

**Verification:** On the RPi with the UH720 every slot ends as `none` and `idlePowerOff` stays inactive; on a VBUS-cutting hub the slots become per-port. Both checks join the hardware checklist when this unit is scheduled.

---

## Verification Contract

| Gate | Command | Applies to |
|---|---|---|
| Documentation contract | `node scripts/check-docs.ts` (CI: `.github/workflows/docs-contract.yml`); the ownership map in `docs/features/README.md` says which feature document each path needs | every unit |
| Lint and format | `pnpm lint` | every unit |
| Types | `pnpm typecheck` | every unit |
| Unit and integration tests | `pnpm test` | every unit with code |
| End-to-end against esp32sim | `pnpm test:e2e` (needs the esp32sim binary and ROM ELFs; CI downloads one exact release with a checksum). PRs run the esp32s3 smoke subset; nightly and `main` run all four chips (superseded in part: PRs run all four chips too; see [the decision](decisions/tooling.md#every-full-ci-run-tests-all-four-chips-in-three-jobs-a-chip)) | U36 and every later unit touching leases, tunnel, flash, cleanup, or CLI; U12 and U17, which land before U36, are gated by their unit and integration tests |
| Idle firmware builds | firmware job in `ci.yml` (ESP-IDF container, four chips, cached by `firmware/` hash) | U14 and any firmware change |
| Container smoke test | `pnpm test:smoke` (builds the image and checks `/healthz` and `/api/version`) | U20 and changes to `docker/` |
| OpenAPI drift | the generated OpenAPI file in the repo must match the server's | U4 onward, any route change |
| Hardware checklist | manual run of `docs/guides/hardware-checklist.md` on the RPi with the UH720 | end of each milestone (U21, U31, U35) |

## Definition of Done

- **Global:** the documentation contract passes and the unit's feature documents say what is now true (`docs/guides/documentation.md`); lint, typecheck, and unit gates pass in CI, plus the e2e gate from U36 on; the OpenAPI file is current; no dead code from abandoned approaches remains in the diff; every new error code and event is in `packages/shared`; repo text is English.
- **Per unit:** its test scenarios exist and pass, its Verification outcome is observed, and it cites the R and KTD IDs it implements in its PR description.
- **M1 done:** U1 to U21 and U36 merged, the M1 success criterion met on all four chips, M1 checklist recorded.
- **M2 done:** U22 to U31 merged (U29 excluded, post-1.0), a fresh install by the install guide works without editing files, M2 checklist recorded.
- **M3 done:** U32 to U35 merged, the MCP-only agent scenario passes in CI, the performance test passes, M3 checklist recorded. 1.0 is tagged when the owner chooses ([the decision](decisions/tooling.md#m3-closes-on-its-checks-not-on-a-10-release)).

---

## System-Wide Impact

- **Agent and owner boundary.** The operation registry in `packages/shared` (KTD13) is the single place that decides what an agent token can do. Every new route, CLI command, and MCP tool is added there first, and the parity test (U34) fails if a surface is missing. Human-only in v1: token management, settings, holds, board settings and eFuse protection, force release, ticket removal, notification read state, backup (and the power verification checks once U29 lands).
- **Response schemas are a public contract from M1.** Agents parse `--json` output and API responses, so the context fields from R22 and the error table from KTD17 ship in M1 even though the UI and MCP come later; changing them afterwards is a breaking change under the spec's `/api/v2` rule.
- **Failure propagation.** A driver timeout or esptool failure fails the operation, not the lease. A board failure ends the whole lease (including multi-item leases). A cleanup failure takes only that board out of the pool. A database write failure stops the scheduler from applying the transition, so in-memory state never runs ahead of SQLite (KTD2).
- **Data lifecycle.** SQLite holds state and history; session logs live on disk with their own retention (U30) and disk floor (KTD7); backups exclude logs and lease history (R29). Every schema change is a Drizzle migration with a pre-migration copy (U3).
- **Operations.** Updates restart the container and rely on restart recovery (U10), so U10's guarantees are part of the update path, not only crash handling.

---

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| esp32sim (v0.4.0+) may miss parts of the esptool path such as `erase-flash` through the stub or `--before no-reset`, and does not model native USB | Proven first in U36 against one esp32sim process; native USB covered by the hardware checklist; gaps reported to the user (Q1), no silent workarounds |
| Node hotplug and serial libraries behave differently inside a container without `privileged` | U5 starts from captured RPi fixtures; U20 confirms the permission set on the RPi (Q3) |
| esptool through the tunnel on native-USB boards (C3, S3, C6): Espressif lists USB-Serial/JTAG as unsupported over RFC2217 | Server-side reset translation per interface (KTD9), proven early on hardware (U12 execution note); `by flash` stays the fallback |
| Better Auth API key defaults (10 requests per day per key, `x-api-key` header) silently break agents | Settings fixed in KTD13 from the first auth migration; U22 tests a burst of requests with one key |
| esptool output and flag names change between major versions | Pin esptool in the image; isolate parsing in `drivers/esp/esptool.ts` with recorded fixtures |
| RFC2217 client quirks (pyserial, esptool, PlatformIO) | Test the terminator against pyserial and esptool in CI through the sim loopback; add fixtures for each client seen in the field |
| Better Auth API key or hook behavior changes | Pin the version; U22 tests cover token auth, scope, and the registration block |
| CI depends on esp32sim release binaries; once boardyard is public, outside contributors need public releases of the esp32sim build CI uses | Pin one exact release with a checksum (U36); before going public, decide with the user which esp32sim repository CI downloads from |
| Disk fills from long or busy sessions | Disk floor in U8, retention in U30, per-lease cap in U27 |
| Power control arrives after 1.0 and could need contract changes | Slot schema, power verdicts, and the backend interface ship in M1 (KTD14) and the fake backend exercises real power cycles in CI; hub choice stays open (Q2) |

## Sources & Research

- `docs/spec.md` — product authority (translated from the original Polish spec).
- esp32sim (`github.com/mateuszsikora/esp32sim`, a fork; local checkout at the author's machine): WebSocket protocol in `esp-soc/src/machine/web.rs` (`bytes`, `strap`, `reset`, `serial`), CLI flags in `docs/cli.md` (`--chip`, `--flash-image`, `--mac`, `--web`), ROM UART download mode on esp32 (commit `0437f148`) and on esp32s3, esp32c3, esp32c6 (PR #345, in tag v0.4.0); `ROM_BOOT_DEFAULT = CORES == 1` in `esp-soc/src/soc.rs`. Recheck `docs/cli.md` at the pinned tag. Shaped KTD15, KTD16, U19, U36.
- Spec flow analysis (this planning session): the board-with-two-interfaces identity case, grant-versus-heartbeat race, idempotent lease requests, clock without RTC, cleanup fingerprint check, and matchable-board definition. Shaped KTD3, KTD4, KTD11, KTD12, KTD20.
- Agent-native assessment (this planning session): context fields, log cursors, `list_my_leases`, MCP tool set and lifetime, operation scope registry, parity tests. Shaped R22, KTD13, KTD19, U34.
- Stack research (November 2026 versions), shaping KTD5, KTD6, KTD8, KTD9, KTD13, KTD18, KTD21:
  - Better Auth API key plugin defaults and options: https://www.better-auth.com/docs/plugins/api-key, https://www.better-auth.com/docs/plugins/api-key/advanced, dynamic base URL: https://better-auth.com/docs/guides/dynamic-base-url
  - Hono Node WebSocket (`@hono/node-server` 2.x replaces `@hono/node-ws`): https://github.com/honojs/middleware/tree/main/packages/node-ws
  - esptool remote serial ports and USB-Serial/JTAG limits: https://docs.espressif.com/projects/esptool/en/latest/esp32/remote-serial-ports.html; pyserial RFC2217 client timeouts: https://github.com/pyserial/pyserial/blob/master/serial/rfc2217.py
  - uhubctl behavior (`-S`, USB3 companion hubs): https://github.com/mvp/uhubctl
  - Unprivileged USB in Docker (cgroup rules): https://binary-manu.github.io/binary-is-better/docker/access-usb-devices-from-unprivileged-docker-containers
  - Bun single-file executables: https://bun.com/docs/compiler/executables.md; MCP TypeScript SDK v2: https://github.com/modelcontextprotocol/typescript-sdk
  - release-please manifest releaser: https://github.com/googleapis/release-please/blob/main/docs/manifest-releaser.md; arm64 runners for private repos: https://github.blog/changelog/2026-01-29-arm64-standard-runners-are-now-available-in-private-repositories
