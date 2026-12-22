# Hardware checklist

For whoever closes a milestone: the checks that only the farm's real hardware can do, a Raspberry Pi 4 with the TP-Link UH720 and real ESP boards, how to run each one, what passes, and the record of each run. No unit test, the esp32sim end-to-end suite or the container smoke test can stand in for them ([the testing guide](testing.md)). Each milestone ends with a passed run of its checks (plan U21 for M1); later milestones add their checks below.

The checks that led up to this list, one unit at a time, with the commands and full outputs, are in [issue #47](https://github.com/mateuszsikora/boardyard/issues/47).

## The farm

- A Raspberry Pi 4 with Raspberry Pi OS Lite 64-bit (Debian 13), the UH720 in one of the Pi's sockets, and the server running in its container as [the install guide](install.md) describes. Write down which of the Pi's sockets the UH720 is in: the slot names depend on it ([boards and slots](../features/boards-user.md#slots)).
- One device in each of the UH720's seven sockets, with at least an ESP32, an ESP32-S3, an ESP32-C3 and an ESP32-C6 among them, and among those at least one board on a USB-to-UART bridge and one on its native USB (USB-Serial/JTAG) only.
- A laptop on the same network with `by` ([the CLI](../features/cli-user.md)) from the same commit or release as the server, esptool 5 (`pip install esptool`, which brings pySerial) and the idle firmware images `boardyard-idle-<chip>.bin` (`firmware/idle/dist/`, or the `idle-firmware` artifact of a CI run).

The commands below run on the laptop, with `BOARDYARD_SERVER` set to the Pi's address, unless they start with `docker` or `systemctl`, which run on the Pi. `<board>` is a board ID from `by boards`, `<lease>` a lease ID from `by acquire`.

## M1 checks

### 1. Every socket is a slot

Plug one device into each of the UH720's seven sockets and start the container (or restart it), then read the start of its log: `docker compose logs boardyard`.

Passes when the log has `hub skipped: 1-1, 2109:3431, because it is a hub of the host, whose sockets are not slots`, the USB3 halves of the UH720 as `hub skipped: …, because it is the USB3 half of a hub whose USB2 half could not be matched, and a USB3 port alone is not a slot`, the UH720's two cascaded USB2 hubs as `hub added: …` with seven slots between them, one `device added: slot …` per socket, and `by boards` lists one board per slot.

### 2. Chip and MAC of each chip

For each ESP board:

```sh
by exec --board <board> -- esptool --port '$BY_PORT' read-mac
```

Passes when esptool's `Chip type` is the chip `by boards` shows and its `MAC` is the board's fingerprint (`GET /api/v1/boards/<board>`, `fingerprint.value`); on an ESP32-C6, which prints an 8-byte `MAC`, the fingerprint is its `BASE MAC`. This is also the check of esptool through a tunnel from a laptop, on every interface.

### 3. `by run --capture` on each chip

For each chip:

```sh
by run --board <board> boardyard-idle-<chip>.bin --capture 8s
```

Passes when `by run` exits 0 after `Flashed <board>: 0x0 (<n> bytes); verified.`, the capture ends with heartbeats `BOARDYARD-IDLE v1 chip=<chip> mac=<the board's MAC> uptime=0 …`, `uptime=1` and on, and, on a UART bridge and on USB-Serial/JTAG, it starts with the ROM's banner. Write down the interface each capture went through: on a UART bridge and on USB-Serial/JTAG the capture starts with the ROM's banner (`ets Jun  8 2016 …` on an ESP32, `ESP-ROM:…` on the others), while on `usb-cdc` it can start later, in the bootloader's or the application's output ([session logs](../features/serial-logs-user.md)).

### 4. esptool writes through a tunnel from a laptop

On a board on native USB:

```sh
by exec --board <board> -- esptool --port '$BY_PORT' write-flash 0x0 boardyard-idle-<chip>.bin
```

Passes when esptool connects without anyone pressing BOOT or EN and prints `Hash of data verified.`

### 5. A native USB board re-enumerates during a lease

On a board on native USB only:

```sh
by acquire --board <board>                 # prints <lease>
by attach <lease> --port 47021 &
esptool --port rfc2217://localhost:47021 --after watchdog-reset chip-id
esptool --port rfc2217://localhost:47021 chip-id
by release <lease>
```

The watchdog reset makes the chip's USB leave the bus and come back. Passes when the container log has `device removed: slot <slot>, …` and `device added: slot <slot>, …` for the same slot, the lease stays `active` (`GET /api/v1/leases/<lease>`), its log (`GET /api/v1/leases/<lease>/log`) has the markers `interface_changed` with `<tty> disconnected` and then `<tty> (usb-serial-jtag)`, and the second esptool connects through the same `by attach` port. The first esptool may end with an error after `Hard resetting with a watchdog...`, when the chip is already gone.

### 6. The emulated power cycle

On a board on a UART bridge and on a board on native USB, in a lease:

```sh
by power <lease> cycle
```

Passes when `by` prints `Power cycle on <board> done (emulated: the slot cannot cut power, so the board was reset through RTS); power is unknown.`, and the lease's log has a `reset` marker with detail `run` followed by a heartbeat with `uptime=0` ([power control](../features/power-user.md)).

### 7. A restart during an attached session keeps the application running

Lease a board on a CH340, one on another UART bridge if there is one, and one on native USB, each with `--idle-timeout 10m`. For each, `by attach <lease> --port <port> &`, and a serial reader on that port that keeps the lines, for example `python -m serial.tools.miniterm rfc2217://localhost:<port> 115200`. Then, on the Pi:

```sh
docker compose restart
```

Passes when each `by attach` prints `The tunnel to <board> closed (1001: Server shutdown.); reconnecting; …` and then `The tunnel to <board> is open again.`, each reader keeps its connection, the idle firmware's `uptime` goes on counting after the gap without going back to 0 (the board was not reset, which the lease surviving alone would not show), each lease is still `active`, and each lease's log has a `restart` marker with detail `server restarted; what the board sent while it was down was not recorded`. Release the leases afterwards.

### 8. Cleanup returns each board to the idle firmware

After the leases of the checks above end, `docker compose logs boardyard` has `cleanup of <board> (full): done` for each ESP board, and `by boards` shows it `free` ([cleanup](../features/cleanup-user.md)).

### 9. `ping` and `identify` on a board with native USB only

Through the tunnel, with the idle firmware running:

```sh
by exec --board <board> -- python -m serial.tools.miniterm '$BY_PORT' 115200
```

Type `ping`, then `identify on 6`, wait 6 s, then `identify off`, each followed by Enter; miniterm does not show what you type, and Ctrl+] quits it. Passes when each command answers `OK`, and the heartbeat says `identify=on` from the next second and `identify=off` after 6 s ([the heartbeat](../idle-heartbeat-v1.md)). Then, with the board free:

```sh
docker exec boardyard boardyard admin board identify <board> --seconds 5
```

Passes when it prints `Board <board> is blinking (led=auto) in slot <slot>.` and exits 0.

### 10. `identify` on GPIO8 of the ESP32-C3 boards

With `docker exec boardyard boardyard admin board identify <board> --seconds 10`, look at each ESP32-C3 board the farm has: an ESP32-C3-DevKitM-1 blinks its WS2812, and an ESP32-C3 SuperMini its plain LED, both on GPIO8; both are dark when the 10 s are over.

### 11. Restarting systemd-timesyncd

On the Pi:

```sh
systemctl restart systemd-timesyncd
docker exec boardyard ls -la /run/systemd/timesync/
docker compose restart
docker exec boardyard ls -la /run/systemd/timesync/
docker compose logs --since 1m boardyard | grep clock
```

systemd-timesyncd removes its directory when it stops and creates a new one when it starts. With the reference `docker-compose.yml`, which bind-mounts the directory, the container keeps showing the removed, empty directory until it restarts ([the server](../features/server-user.md#configuration), `BOARDYARD_TIMESYNC_DIR`). Passes when, after `docker compose restart`, the container's directory has `synchronized` again and the log has `clock: trusted (synchronized); …`. The first listing shows an empty directory; a container that still showed `synchronized` there would mean the mount had changed.

## M2 checks

M2 adds accounts, tokens, the web UI, manual holds, long leases and the backup (plan U22 to U31, without U29). Checks 12, 13 and 14 take the farm for about an hour and a half; check 15 takes it overnight, so it may run on another night ([issue #107](https://github.com/mateuszsikora/boardyard/issues/107) has its earlier, partial runs).

### 12. The web UI's owner actions

On the farm's fresh data volume, open `http://boardyard.local` and create the account ([the web UI](../features/web-ui-user.md#creating-the-owner-account)). Then, in the web UI: create a token on **Tokens** and save it on the laptop with its command; `by acquire --board <board>` with it; on the board's page, see the lease and its holder; **Force release** it; run a reset-only cleanup by hand on another board; **Identify** a free board; **Exclude from pool** a board and **Return to pool** it again; change **Longest lease** on **Settings** and save it.

Passes when every action shows its result in the UI within a few seconds without a reload: the lease appears with the token's name, the force release ends it (`revoked_by_user (force_release)` on **Sessions**) and the board goes `cleaning` and then `free`, the cleanup by hand ends `free`, the identified board blinks, the excluded board is `disabled` and leaves `by boards`' free boards until it is returned to the pool, and `GET /api/v1/settings` answers the saved value.

### 13. A backup moves the farm to a new install

With the farm of check 12 (an account, a token that `by` uses, boards with tags and a changed setting):

1. On **Settings**, **Backup**, press **Export** and keep the file.
2. On the Pi, stop the farm and start the same image on a new, empty data volume:

   ```sh
   docker compose down
   docker compose -p boardyard-restore up -d
   ```

3. Open `http://boardyard.local`: the setup screen. Choose **Restore from a backup**, choose the file, read the preview, press **Restore**, and sign in with the old email and password.
4. On the laptop, with the old token: `by boards`, then `by run --board <board> boardyard-idle-<chip>.bin --capture 8s` on one board.
5. Go back to the farm's own volume:

   ```sh
   docker compose -p boardyard-restore down -v
   docker compose up -d
   ```

Passes when the preview lists the account, the changed setting, each board and the token before anything is written; the restored farm signs in with the old password; **Settings** shows the changed setting; each board shows its tags and odometer once it is found; `by boards` works with the old token without a new configuration; and `by run` exits 0 after the boards' cleanup. Then, back on the farm's own volume, **Import** of the same file shows `Nothing to change`: the file came from this farm before the move.

### 14. Manual holds

With the farm of check 12, its token on the laptop and two free ESP boards of the same chip ([holds](../features/leases-user.md), "Hold a board for yourself"):

1. On a free board's page, **Hold for me** with the note `on my desk`.
2. `docker compose restart`.
3. Unplug the held board for a minute and plug it back in.
4. On the laptop: `by acquire --board <board> --wait 30m --idle-timeout 30m`, which waits; in another shell, `by acquire --chip <chip>` gets the other board; release it with `by release <lease>`. With the token, `POST /api/v1/boards/<board>/hold` and `DELETE /api/v1/leases/<hold>`.
5. **Release hold**.
6. Within the 30 minutes of that lease's idle timeout, **Force release and hold** on the board's page, then **Release hold**.

Passes when the held board is `leased` with **Holder** `owner`, the mode `manual hold`, the note and `no deadline`; the hold is still there after the restart; unplugged, the board keeps its hold with no notification and comes back to it when plugged in; the token's hold is `403` `forbidden` and its release `lease_not_owned`; the waiting `by acquire` gets the board after step 5, once it is cleaned; and in step 6 the agent's lease ends `revoked_by_user` with `end.detail` `hold`, the board goes to the hold without a cleanup, and is cleaned and `free` when the hold is released.

### 15. A long lease overnight

With the farm of check 12 and its token ([long leases](../features/leases-user.md), "Long leases"), in the evening:

1. Lease a free ESP32 running the idle firmware, which prints a heartbeat a second: `POST /api/v1/leases` with `{"selector": {"chip": "esp32"}, "mode": "long", "until": "<the next morning>", "label": "m2-soak"}`. Then disconnect: no tunnel, no calls.
2. An hour later, `docker compose restart`.
3. In the morning, before `until`, from a new shell: find the lease with `GET /api/v1/leases?owner=me&active=true`, read its log from its start ([serial logs](../features/serial-logs-user.md)), then `by monitor <lease>`.
4. Leave the lease to its `until`.

Passes when the restart logs `clock: trusted (synchronized); deadlines of <n> restored leases enforced`, with `<n>` the active leases that have a deadline (1 when `m2-soak` is the only one), the lease stays `active` with the same `until` and the heartbeat's `uptime` goes on across it; in the morning the lease is found by its label, its log has about 3600 lines an hour with no gap over 5 s except at the `restart` marker, and `by monitor` prints live lines; and at `until` the lease ends `expired_until`, and the board is cleaned and `free` again.

## M3 checks

M3 adds leases of several boards, the MCP server and the agent instructions (plan U32 to U34), and the recording test of plan U35 (R32).

### 16. A lease of several boards

```sh
by acquire --item chip=esp32 --item chip=esp32c3 --item chip=esp32s3,tag=psram --idle-timeout 10m   # prints <lease>
by flash <lease> boardyard-idle-<chip>.bin --board <board> --capture 4s     # for each board of the lease
by power <lease> cycle --board <board>                                     # for one of them
by release <lease>
```

Passes when `by acquire` prints one lease with a board for each item, each `by flash` prints `Flashed <board>: 0x0 (<n> bytes); verified.` and heartbeats from `uptime=0` of that board's chip, the power cycle names the board it reset, and after the release the container log has `cleanup of <board> (full): done` for each of the three and `by boards` shows them `free`.

### 17. An agent uses only `by mcp`

The scenario of `test/e2e/mcp.test.ts` on real boards, on one on a UART bridge and one on native USB: an MCP client (an agent with `by mcp` registered, or the MCP SDK's client over stdio, as `connectStdioAgent` of `packages/cli/test/mcp/stdio-agent.ts` drives it) calls `list_boards`, `acquire` with `{ "boardId": "<board>" }`, `flash` of the idle firmware with a capture, `read_serial` until `BOARDYARD-IDLE v1 `, `reset` and `read_serial` from its cursor until a heartbeat with the board's chip, `open_tunnel` and esptool `chip-id` on its URL, `close_tunnel`, `release`, and `get_lease`.

Passes when every call succeeds, `flash` answers `verified: true`, both `read_serial` calls answer `matched: true`, esptool prints the board's chip and MAC, `close_tunnel` closes one tunnel, and `get_lease` after the release fails with `lease_ended`, reason `released`.

### 18. Seven boards at 921600 baud for 30 minutes

[The seven-board recording test](../../test/perf/seven-boards.md): one lease of seven boards, the counter firmware at 921600 baud on each, 30 minutes of recording with log reads through the API, then every log checked.

Passes when `test/perf/run-seven-boards.ts --minutes 30` exits 0: no board's log has a missing, corrupt or restarted count.

## Other checks

Checks that no milestone requires, for boards the farm may not always have.

### A board that holds EN low while RTS is asserted

An ESP32-S3 clone sold as "ESP32-S3 N16R8 rev 1.1" has a CH340 whose circuit keeps the chip in reset while RTS is asserted, and a native USB connector (#86). The server releases DTR and RTS after it opens the CH340 ([the decision](../decisions/boards.md#the-server-releases-dtr-and-rts-after-opening-an-esp-boards-uart)).

1. Plug in its CH340 connector alone. Passes when the board goes `free` in `by boards`, `docker compose logs boardyard` has no `no heartbeat from free board <board>` for it over five minutes, and `docker exec boardyard boardyard admin board identify <board> --seconds 10` prints `Board <board> is blinking (led=…) in slot <slot>.` within its 5 s and the LED blinks.
2. Plug in its native USB connector too. Passes when the board stays `free` with both interfaces over five minutes; write down how often the native USB left and came back meanwhile: `docker compose logs --since 5m boardyard | grep "device removed: slot <slot>," | grep -c 303a:1001`, with `<slot>` the slot of its native USB.
3. Lease it and open its port with both lines released: `by exec --board <board> -- pyserial-miniterm --dtr 0 --rts 0 '$BY_PORT' 115200`. Passes when the idle heartbeat shows once a second; without `--dtr 0 --rts 0` it shows nothing.

## Results

Board IDs and MAC addresses in these results are made up, since a board ID is derived from the board's MAC; the slots, chips and messages are as recorded.

### M1, 2026-12-02

The server was the image built from `main` at 2f86ed1 (`boardyard 0.0.0`; no release existed yet) with `docker build -f docker/Dockerfile`, on Docker 29.10.1 with Compose 5.8.1, started with the reference `docker-compose.yml` on a new volume. The laptop was a MacBook with macOS 27.0, Node 24.22, `by` from the same commit, and esptool 5.7.0 on Python 3.14; it reached the Pi by its address, from another subnet of the same network. Raspberry Pi 4 Model B Rev 1.4, Debian 13, kernel 6.18.50+rpt-rpi-v8, the UH720 in the Pi's socket 2.

| Slot | Board | Chip | Interface |
|---|---|---|---|
| `1-1.2.1:1` | `esp32-0a1b2c`, a LOLIN32 | ESP32-D0WDQ6 rev 1.0, 4 MB flash | `uart`, CH340 (`1a86:7523`), `/dev/ttyUSB0` |
| `1-1.2.1:2` | `c6-951483` | ESP32-C6FH4 rev 0.2, 4 MB flash | `usb-serial-jtag` only, `/dev/ttyACM1` |
| `1-1.2.1:3` | `c3-6a7b8c`, a plain LED on GPIO8 | ESP32-C3 rev 0.4, 4 MB flash | `usb-serial-jtag` only, `/dev/ttyACM2` |
| `1-1.2.1:4` | `s3-9d0e1f` | ESP32-S3 rev 0.2, 16 MB flash, 8 MB PSRAM | `uart`, CH343 (`1a86:55d3`, driver `cdc_acm`), `/dev/ttyACM3` |
| `1-1.2:2` | `esp32-2b3c4d` | ESP32-D0WDQ6 rev 1.0, 4 MB flash | `uart`, CH340, `/dev/ttyUSB2` |
| `1-1.2:3` | `serial-4f5061`, generic-serial | an ESP8266, which the esp driver refuses | `uart`, CH340, `/dev/ttyUSB1` |
| `1-1.2:4` | `serial-5a6b7c`, generic-serial | an Arduino Uno R3 (`2341:0043`) | `usb-cdc`, `/dev/ttyACM0` |

| Check | Result |
|---|---|
| 1. Every socket is a slot | Passed. `hub added: 1-1.2, 0bda:5411, slots 1-1.2:2, 1-1.2:3, 1-1.2:4` and `hub added: 1-1.2.1, 0bda:5411, slots 1-1.2.1:1, 1-1.2.1:2, 1-1.2.1:3, 1-1.2.1:4`, `hub skipped` for `1-1`, `2-2` and `2-2.1`, and seven `device added` lines, one per slot. The ESP8266 was logged as `WARNING: probe of /dev/ttyUSB1 in slot 1-1.2:3 by the esp driver failed: esptool flash-id found an esp8266; the esp driver takes ESP32 chips only, whose eFuses espefuse reads` and became a generic-serial board. |
| 2. Chip and MAC | Passed on all five ESP boards: esptool's chip and MAC equal the board list's (`7c:df:a1:e0:12:34`, the `BASE MAC`, on the ESP32-C6). Each `by exec` took 11 to 13 s from the lease to its release. |
| 3. `by run --capture` | Passed on the ESP32 (`esp32-0a1b2c`, UART, CH340), the ESP32-S3 (UART, CH343), the ESP32-C3 and the ESP32-C6 (both USB-Serial/JTAG). The UART captures start with the ROM's banner (`ets Jun  8 2016 00:22:57`, `ESP-ROM:esp32s3-20210327`); the ESP32-C3's starts in the bootloader's output with a line spliced from two, `I (112) esp_image: segment 4: paddr=00042114 vaddr=40384120 size 0001C710 (113 KiB): Retention RAM`, and the ESP32-C6's at the application's `I (262) boardyard-idle: flash self-test of sector 9 of 16: ok`, so on native USB the capture lost the ROM's output and, on the ESP32-C3, part of the bootloader's. Since #167 the USB-Serial/JTAG captures start with the ROM's banner ([the result of 2026-12-20](#check-3-on-usb-serialjtag-2026-12-20)). The ESP32-S3 reports `psram=8MB`, and the board got the tag `psram`. |
| 4. esptool writes through a tunnel | Passed on the ESP32-C6: `Wrote 286240 bytes (128801 compressed) at 0x00000000 in 2.5 seconds (900.1 kbit/s).` and `Hash of data verified.` |
| 5. Re-enumeration during a lease | Passed on the ESP32-C3. The port was gone for 0.47 s (`interface_changed` `/dev/ttyACM2 disconnected`, then `/dev/ttyACM2 (usb-serial-jtag)`), the lease stayed `active`, and `chip-id` through the same `by attach` port read the MAC afterwards. The first esptool ended with `A fatal error occurred: Invalid head of packet (0x42): Possible serial noise or corruption.` after `Hard resetting with a watchdog...`: what it read was the first byte of the firmware's heartbeat. |
| 6. Emulated power cycle | Passed on the ESP32-C3 (native USB) and the ESP32 `esp32-2b3c4d` (CH340): `by` printed `Power cycle on c3-6a7b8c done (emulated: the slot cannot cut power, so the board was reset through RTS); power is unknown.` and the same for `esp32-2b3c4d`, each lease's log has a `reset` marker `run`, and the ESP32's heartbeat from `uptime=0` 3.2 s after the marker. |
| 7. Restart during an attached session | Passed on the ESP32 (CH340), the ESP32-S3 (CH343) and the ESP32-C6 (native USB), with a pySerial reader on each `by attach` port that timestamped each line. The readers saw no error and a gap of 9 s, after which `uptime` went on (136 then 145 on the ESP32, 118 then 127 on the ESP32-S3, 105 then 114 on the ESP32-C6). `docker compose restart` took 1 s and the container was `healthy` 8 s after it. The three leases stayed `active`, and each log has the `restart` marker. After the restart the server probed the free ESP32 on a CH340 and the ESP8266 again, which resets them, because a bridge without a USB serial number proves no fingerprint ([boards](../features/boards-technical.md#a-device-appears), rule 5); the leased ESP32 on a CH340 was matched by its slot without a probe (rule 2). |
| 8. Cleanup | Passed: every lease above ended with `cleanup of <board> (full): done`, and every board was `free` again. |
| 9. `ping` and `identify` on native USB | Passed on the ESP32-C3 and the ESP32-C6: `OK` to each command, `identify=on` for 6 heartbeats and `identify=off` after. `admin board identify` printed `Board c3-6a7b8c is blinking (led=auto) in slot 1-1.2.1:3.` and the same for the ESP32-C6, exit 0. Run again on the ESP32-C3 with the `miniterm` command above: the same answers. |
| 10. `identify` on GPIO8 of the ESP32-C3 boards | Passed on the farm's only ESP32-C3. On the ESP32-C3 with a plain LED (`c3-6a7b8c`), `boardyard admin board identify c3-6a7b8c --seconds 15` printed `Board c3-6a7b8c is blinking (led=auto) in slot 1-1.2.1:3.`, and the owner saw the LED blink and then go dark (19:16, through the farm's server outside the container, `main` at 708fae0, as the container was stopped by then). The farm has no ESP32-C3-DevKitM-1, so its WS2812 was not checked ([the decision](../decisions/firmware.md#m1-closes-without-a-ws2812-on-an-esp32c3)). |
| 11. Restarting systemd-timesyncd | Passed as described in the check: `systemctl restart systemd-timesyncd` worked for the Pi's user without `sudo`, the host's directory got a new inode while the container kept the old one, empty and with a link count of 0, and after `docker compose restart` the container saw `synchronized` and logged `clock: trusted (synchronized); deadlines of 0 restored leases enforced`. The plan's wording, that the container still sees the file after the restart of systemd-timesyncd, does not hold ([the decision](../decisions/server.md#a-restart-of-systemd-timesyncd-needs-a-restart-of-the-container)). |

Verdict: M1 is closed. All eleven checks passed; check 10 only on the ESP32-C3 with a plain LED, because the farm has no ESP32-C3-DevKitM-1 ([the decision](../decisions/firmware.md#m1-closes-without-a-ws2812-on-an-esp32c3)).

### A board that holds EN low while RTS is asserted, 2026-12-03

The server was the bare `node packages/server/src/main.ts` of the #86 branch on the Raspberry Pi 4 of the M1 run, with the ESP32-S3 clone `s3-8c9dae` on its CH340 in slot `1-1.2.1:2` (`/dev/ttyUSB3`), in place of the ESP32-C6. The server before the change had put it in `error` (`cleanup of s3-8c9dae: no idle firmware heartbeat within 15 s`).

| Step | Result |
|---|---|
| 1. CH340 alone | Passed. The cleanup the new server started for the board in `error` ended `cleanup of s3-8c9dae (full): done` and the board went `free`; in the seven minutes watched after the last lease the log had no warning for it and it stayed `free`. The healthcheck opened `/dev/ttyUSB3` about every 63 s and held it for about 0.4 s each time (the reset, the boot and one heartbeat; seen by sampling the server's open descriptors every 50 ms or so, so the open was seen a little late), against about 0.1 s for a DevKit on a CH340 checked in the same round. `boardyard admin board identify s3-8c9dae --seconds 5` printed `Board s3-8c9dae is blinking (led=auto) in slot 1-1.2.1:2.` in 4.9 s, 3.46 s of which is starting the admin command. A lease that set no lines recorded the ROM banner of the reset at the open and then a heartbeat a second. |
| 2. Both connectors | Passed, with the native USB in slot `1-1.2:4` (`/dev/ttyACM0`), which the server took as the board's `usb-serial-jtag` interface by its MAC. Over six minutes the board stayed `free`; the healthcheck still listened on the CH340, and each of its six checks took the native USB off the bus for about 0.2 s: six pairs of `device removed: slot 1-1.2:4, /dev/ttyACM0, 303a:1001, …` and `device added`, and twelve `board.interface_changed` events. Identify printed `Board s3-8c9dae is blinking (led=auto) in slot 1-1.2.1:2.` in 4.9 and 5.0 s (with the 3.46 s start of the admin command), and a lease recorded the reset at the open and then a heartbeat a second, with both interfaces present. |
| 3. pySerial through the tunnel | Passed. Through `by exec`, a pySerial client with `dtr` and `rts` set to `False` before `open()` read four heartbeats in 4 s; with pySerial's defaults it read nothing. |

The same run checked that the release resets no other board: on `/dev/ttyUSB0`, `/dev/ttyUSB1` and `/dev/ttyUSB2` (ESP32s on a CH340) and `/dev/ttyACM3` (an ESP32-S3 on a CH343), opening the tty and releasing both lines in one `TIOCMSET`, as the server does, printed no ROM banner and the heartbeat's `uptime` went on counting; the clone printed the banner and started again at `uptime=0` each time. Releasing them one at a time, as pySerial's `dtr` and `rts` setters do after `open()`, passes through DTR released with RTS asserted, which reset an ESP32 DevKit. A lease on `esp32-2b3c4d` kept counting `uptime` across a restart of the server (193 to 196 before it, 201 on after it, with a `restart` marker).

### 13. A backup moves the farm to a new install, 2026-12-04

Check 13 ran before the rest of M2, on the #31 branch's server run as `node packages/server/src/main.ts` (not the container) on the Raspberry Pi 4 of the M1 run, port 8098, with two data directories standing for the old and the new install. The UH720 had five boards: `esp32-2b3c4d` (`1-1.2:2`), the ESP8266 `serial-4f5061` (generic-serial, fingerprint `slot` `1-1.2:3:1a86:7523`), `esp32-0a1b2c` (`1-1.2.1:1`), `c3-6a7b8c` (`1-1.2.1:3`) and `c6-951483` (`1-1.2.1:4`). The laptop ran `by` from the same tree.

| Step | Result |
|---|---|
| The old farm | First run, a token `u31-laptop`, `maxDuration` 5400 and `maxAgeDays` 14 through the API; `by run --board c3-6a7b8c boardyard-idle-esp32c3.bin --capture 6s` exited 0; tags `lab`, `u31` and a note on the ESP32-C3 and `esp8266` with cleanup `reset` on the ESP8266, written into the database (no route sets them before plan U26); `boardyard admin board disable c6-951483`. |
| Export | `GET /api/v1/backup` answered `content-disposition: attachment; filename="boardyard-backup-2026-12-04T10-19-46.json"` and `cache-control: no-store`: both settings, five boards with their fingerprints, tags and odometers (the ESP32-C3 with 1 lease, 1 cleanup, 2 flash writes and 2 erase regions), seven slots, the token's hash and `start`, and the account's hash; the token itself was not in the file. |
| Restore | The new farm started on an empty data directory, and the preview and the restore were sent 0.1 s and 0.3 s after it answered `/healthz`, before any probe ended. Both listed the account, the two settings, the five boards as `add` and the token as `add`, with 11 items matching; the restore answered 201. Each board was then found by its fingerprint as it was probed (`board <id>: <interface> interface in slot …`, no `board added`), and the four ESP boards were cleaned (`cleanup of <board> (full): done`). |
| The new farm | The old email and password signed in; `GET /api/v1/settings` had `maxDuration` 5400 and the log limits `maxAgeDays` 14; the boards had their tags and note, the ESP32-C3's odometer went on from the old one (1 lease, 2 cleanups), the ESP32-C6 was `disabled` and the ESP8266 `unidentified`; `GET /api/v1/boards` with the old token answered 200, and `by run --board esp32-0a1b2c boardyard-idle-esp32.bin --capture 6s` with the old configuration exited 0 after `Flashed esp32-0a1b2c: 0x0 (346736 bytes); verified.` |
| Back on the old farm | With `c3-6a7b8c` leased by `by acquire`, the preview of the old farm's own file listed only the account, left out (`This farm keeps its own account (owner@example.com); an import never replaces it.`), with 19 items matching. The new farm's export imported into it raised the odometers to the new farm's counts, and a second import of it changed nothing; the lease stayed `active` throughout, ended normally on `by release`, and the board was cleaned. |

Verdict: passed. One finding outside the backup: on the old farm the ESP32-C6 went from `disabled` to `free` when the server restarted, before the import, while its `excluded` stayed set; the allocator never gave it out, since it checks `excluded`, so only the status shown was wrong. The run's tree predated #109, which fixed it: the lease engine turns a returning board that is excluded `disabled` (`transitionBoard` in `leases/engine.ts`).

### M1 to M3, 2026-12-06

The regression run of plan U35, which closes M3. The server was the image built with `docker build -f docker/Dockerfile` from the branch of [pull request #118](https://github.com/mateuszsikora/boardyard/pull/118) at f8f2081 (`boardyard 0.1.0`): `main` with #118 and the fix of check 12, which landed in `main` with #122. It did not have #119 (the power verification of hub ports) and #120 (the web UI's colours, theme and phone layout), which were merged meanwhile and are not covered by this run. It ran on Docker 29.10.1 with Compose 5.8.1, started with the reference `docker-compose.yml` on a new volume, with two changes for a farm whose port 80 and container name `boardyard` were taken by the owner's own install: `container_name: boardyard-u35` and `BOARDYARD_PORT: "8095"` (the owner's install was stopped meanwhile). The laptop was a MacBook with macOS 27.0.1, Node 24.22, `by` from the same commit and esptool 5.7.0 on Python 3.14; the web UI ran in headless Chrome driven by Playwright. Raspberry Pi 4 Model B Rev 1.4, Debian 13, kernel 6.18.50+rpt-rpi-v8 with the usb-serial drivers of the DKMS package `usbserial-read-urbs/3` ([host setup](host-setup.md#ch340-boards-at-high-baud-rates)), the UH720 in the Pi's socket 2.

| Slot | Board | Chip | Interface |
|---|---|---|---|
| `1-1.2.1:1` | `esp32-0a1b2c`, a LOLIN32 | ESP32-D0WDQ6 rev 1.0 | `uart`, CH340, `/dev/ttyUSB0` |
| `1-1.2.1:2` | `s3-8c9dae`, the ESP32-S3 clone | ESP32-S3 rev 0.2 | `usb-serial-jtag` only, `/dev/ttyACM1` |
| `1-1.2.1:3` | `c3-6a7b8c`, a plain LED on GPIO8 | ESP32-C3 rev 0.4 | `usb-serial-jtag` only, `/dev/ttyACM2` |
| `1-1.2.1:4` | `c6-951483` | ESP32-C6FH4 rev 0.2 | `usb-serial-jtag` only, `/dev/ttyACM3` |
| `1-1.2:2` | `esp32-2b3c4d` | ESP32-D0WDQ6 rev 1.0 | `uart`, CH340, `/dev/ttyUSB1` |
| `1-1.2:3` | `esp32-3e4f50`, a LOLIN32 | ESP32-D0WDQ6 rev 1.0 | `uart`, CH340, `/dev/ttyUSB2` |
| `1-1.2:4` | `s3-9d0e1f` | ESP32-S3 rev 0.2, 8 MB PSRAM | `uart`, CH343 (`cdc_acm`), `/dev/ttyACM0` |

| Check | Result |
|---|---|
| 1. Every socket is a slot | Passed. `hub added: 1-1.2, 0bda:5411, slots 1-1.2:2, 1-1.2:3, 1-1.2:4` and `hub added: 1-1.2.1, 0bda:5411, slots 1-1.2.1:1, 1-1.2.1:2, 1-1.2.1:3, 1-1.2.1:4`, `hub skipped` for `1-1`, `2-2` and `2-2.1`, and seven `device added` lines, one per slot. |
| 2. Chip and MAC | Passed on all seven boards; the ESP32-C6's fingerprint is its `BASE MAC`. Each `by exec` took 10 to 18 s. |
| 3. `by run --capture` | Passed on all seven boards: exit 0 after `Flashed <board>: 0x0 (<n> bytes); verified.`, and 7 to 9 heartbeats from `uptime=0` in 8 s. The ESP32-S3 on the CH343 reported `psram=8MB` and got the tag `psram`. |
| 4. esptool writes through a tunnel | Passed on the ESP32-C6: `Wrote 286240 bytes (128801 compressed) at 0x00000000 in 2.8 seconds (828.2 kbit/s).` and `Hash of data verified.` |
| 5. Re-enumeration during a lease | Passed on the ESP32-C3: `device removed` and `device added` for slot `1-1.2.1:3`, the lease stayed `active`, its log has `interface_changed` `/dev/ttyACM2 disconnected` and then `/dev/ttyACM2 (usb-serial-jtag)`, and both `chip-id` runs through the same `by attach` port read the MAC (the first one did not fail after its watchdog reset this time). |
| 6. Emulated power cycle | Passed on `esp32-0a1b2c` (CH340) and the ESP32-C3 (native USB): the `emulated` message, a `reset` marker `run`, and a heartbeat from `uptime=0` 2.8 s and 1.2 s after it. |
| 7. Restart during an attached session | Passed on `esp32-2b3c4d` (CH340), the ESP32-S3 on the CH343 and the ESP32-C6 (native USB), with a pySerial reader on each `by attach` port. The readers saw no error and a gap of about 10 s, after which `uptime` went on (280, 235 and 73 after the gap). `docker compose restart` took 0.8 s and the container was `healthy` 11.9 s after it. The three leases stayed `active`, each log has the `restart` marker, and each `by attach` printed `The tunnel to <board> closed (1001: Server shutdown.); reconnecting; …` and then `The tunnel to <board> is open again.` |
| 8. Cleanup | Passed: every lease of the run ended with `cleanup of <board> (full): done` (and the two reset-only cleanups by hand with `(reset): done`), no cleanup failed, and every board was `free` again. |
| 9. `ping` and `identify` on native USB | Passed on the ESP32-C3 and the ESP32-C6, with a pySerial script through `by exec` in place of miniterm: `OK` to each command, `identify=on` for 6 heartbeats and `identify=off` after. `admin board identify` printed `Board c6-951483 is blinking (led=auto) in slot 1-1.2.1:4.` and the same for the ESP32-C3, exit 0; asked while the board was still being cleaned after the lease, it answered `Board c6-951483 cannot blink: it is cleaning, and only a free board blinks. (board_unavailable)`, exit 6. |
| 10. `identify` on GPIO8 of the ESP32-C3 boards | Not run: nobody was at the farm to watch the LED. It passed in the M1 run with the same board, and again the next day ([2026-12-07](#check-10-and-a-ch340-boards-port-switch-2026-12-07)). |
| 11. Restarting systemd-timesyncd | Passed as in the M1 run: after `systemctl restart systemd-timesyncd` the host's directory had a new inode and the container's was empty; after `docker compose restart` the container had `synchronized` and logged `clock: trusted (synchronized); deadlines of 0 restored leases enforced`. |
| 12. The web UI's owner actions | Passed after a fix. The account and the token `u35-laptop` were created in the UI and its command saved the configuration for `by`. With the board's page opened by its URL, the badge turned `leased` at once but the Lease card kept `No lease.` until a reload: the live layer refetched the holder only when the board list was cached. With [the fix](../features/web-ui-technical.md) in the image: the holder `u35-laptop` 0 to 0.5 s after `by acquire`; **Force release** turned the badge `cleaning` and then `free` 9 s later, and **Sessions** showed `revoked_by_user (force_release)`; a reset-only cleanup by hand on `esp32-3e4f50` went `free`, `cleaning`, `free` (6.5 s); **Identify** on the free ESP32-C6 showed `Blinking, 1:00 left` (the LED was not watched); **Exclude from pool** made `by boards` show the ESP32-S3 clone `disabled` and **Return to pool** `free`; **Longest lease** saved as 5400 and `GET /api/v1/settings` answered `maxDuration` 5400. |
| 13. A backup moves the farm | Passed, with a tag `u35-backup` and a note set on `esp32-0a1b2c` beforehand. **Export** wrote `boardyard-backup-2026-12-06T22-53-39.json`; on a new install (`-p u35restore`, a new volume) the setup screen's **Restore from a backup** previewed the account, `maxDuration` 7200 → 5400, the seven boards (tags, note, odometers) and the token `u35-laptop`, with 18 items matching; after **Restore** the old email and password signed in, **Settings** showed 5400 and the board its tag and note, `by boards` worked with the old configuration, and `by run` on `esp32-0a1b2c` exited 0. The new install was then removed with `down -v`. |
| 16. A lease of several boards | Passed: one lease of `esp32-0a1b2c`, the ESP32-C3 and the ESP32-S3 with `psram`; each flash verified and was followed by that chip's heartbeats, the power cycle reset the ESP32-C3, and all three were cleaned and `free` after the release. |
| 17. An agent uses only `by mcp` | Passed on `esp32-3e4f50` (CH340) and the ESP32-C6 (native USB), with the MCP SDK's client over stdio: every call succeeded, `chip-id` through the tunnel printed the board's chip and MAC, and `get_lease` after the release failed with `lease_ended`, `released`. |
| 18. Seven boards for 30 minutes | Passed on the second run, failed on the first by two bytes: [the results](../../test/perf/seven-boards.md#2026-12-06-seven-boards-for-30-minutes). Run on the owner's install (release 0.1.0 with the tty reader thread of the same branch copied in), not on this image. |

Verdict: the checks of M1 and M2 pass again, except check 10, which needed someone at the farm and passed the next day ([2026-12-07](#check-10-and-a-ch340-boards-port-switch-2026-12-07)); M3's pass. The UI fix found by check 12 landed in `main` with pull request #122. The M2 checks of manual holds and of overnight leases, 14 and 15, were not written yet; they passed the next night ([M2, 2026-12-07](#m2-2026-12-07)). #119 and #120 were not in this image either; the image of the M2 run had both, and #119's port switch left a board on a CH340 offline until it was plugged in again, which its USB cable caused ([2026-12-07](#check-10-and-a-ch340-boards-port-switch-2026-12-07)).

### M2, 2026-12-07

The checks of manual holds and of a long lease overnight, which M2 lacked when [the regression run of U35](#m1-to-m3-2026-12-06) passed checks 12 and 13 the day before. The server was the image built with `docker build -f docker/Dockerfile` from `main` at 881d10e (`boardyard 0.1.0`, with #119's power verification), started with the reference `docker-compose.yml` on a new volume, with two changes for a farm whose port 80 and container name `boardyard` are taken: `BOARDYARD_PORT` 8095 and the container name `boardyard-m2`. Docker 29.10.1 with Compose 5.8.1 on the Raspberry Pi 4 of the M1 run (kernel 6.18.50+rpt-rpi-v8), with the seven boards of that run. The account and the token `m2-laptop` were created in the web UI; the laptop, a MacBook with macOS 27.0.1 and Node 24.22.1, ran `by` from the same commit and drove the web UI with headless Chrome.

| Check | Result |
|---|---|
| 14. Manual holds | Passed on `esp32-0a1b2c`. **Hold for me** with `on my desk`: `leased`, **Holder** `owner`, mode `manual hold`, the note and `no deadline`, `unavailableReason` `held`. After `docker compose restart` the same lease held the board with its note. Unplugged for nearly four minutes (`board removed: esp32-0a1b2c from slot 1-1.2.1:1`), it came back to the same hold when plugged in, with no notification. `by acquire --board esp32-0a1b2c --wait 30m` waited at `position 1`, while `by acquire --chip esp32 --wait 0` got `esp32-2b3c4d` at once; with the token, the hold was `403` `forbidden` and the release `403` `lease_not_owned` (`The lease belongs to another token.`). **Release hold** cleaned the board (`cleanup of esp32-0a1b2c (full): done`) and the waiting `by acquire` got it 15 s after the release. **Force release and hold** on that lease ended it `revoked_by_user` with `end.detail` `hold`, and the board went to the hold with no cleanup; **Release hold** then cleaned it and it was `free`. |
| 15. A long lease overnight | Passed on `esp32-2b3c4d`, a long lease labelled `m2-soak` from 23:28 UTC with `until` 07:00 UTC. The restart an hour in logged `clock: trusted (synchronized); deadlines of 1 restored leases enforced`, the lease stayed `active` with the same `until`, and the heartbeat's `uptime` went from 3599 to 3606 across it. In the morning a new process found the lease by its label and read its whole log by cursor: 24591 lines, 3600 in each whole hour and 3595 in the hour of the restart (counted by the time each line was read, which a batch can move by a second), one gap over 5 s (7 s at the `restart` marker `server restarted; what the board sent while it was down was not recorded`), and `uptime` rising from 93 to 24689 without a reset; `by monitor` printed live lines. The lease ended at 07:00:00.007 `expired_until`, with the notification `Long lease lease_… ended: its end time passed`, and the board was cleaned and `free` 22 s later. |

Verdict: M2 is closed. Checks 12 and 13 passed in the regression run of U35, and checks 14 and 15 here. Both runs used the reference `docker-compose.yml` with only the port and the container name changed, which this farm's other containers force; nothing else was edited for the install.

Two observations, neither a failure of a check. Power verification waited all night: while a board on a hub is leased or held it tests no slot of that hub, and `power verification of slot <slot> waits: board <board> under hub <hub> is leased` was logged for each untested slot once a minute. When the soak lease ended, it tested slot `1-1.2:2` under `esp32-2b3c4d` and got no verdict (`the board sent no heartbeat after the port came back on`): switching the UH720's port off and on, though it does not cut VBUS, left the board's CH340 answering every control message with `-32` (`ch341-uart ttyUSB1: failed to read modem status: -32`), so the farm's own server, started next, could not open `/dev/ttyUSB1` and took the board for a generic-serial one, as [power control](../features/power-user.md#which-slots-can-cut-power) says can happen. Plugging it in again on the same cable did not bring it back (the hub saw a low-speed device and `device descriptor read/64, error -32`); on another cable it came back as `esp32-2b3c4d` and went `free`, and the generic-serial board that server had added for it stays `offline` in its list. The cable was the cause: on a new one the same board came back by itself after the same port switch ([2026-12-07](#check-10-and-a-ch340-boards-port-switch-2026-12-07)).

### Check 10 and a CH340 board's port switch, 2026-12-07

Two things the runs above left open, with someone at the farm. The server was the farm's own install: the image of release 0.1.0 (`3eeb0f4`, so it reports `boardyard 0.1.0`) with its server sources replaced by those of `main` at 3ba17bf, except `src/power/verification.ts`, which lacks #119's last change (a shutdown does not wait for an identify that holds a console), on the Raspberry Pi 4 and the UH720 of those runs.

| Check | Result |
|---|---|
| 10. `identify` on GPIO8 of the ESP32-C3 boards | Passed on `c3-6a7b8c`, the farm's only ESP32-C3, which has a plain LED: `docker exec boardyard boardyard admin board identify c3-6a7b8c --seconds 10` printed `Board c3-6a7b8c is blinking (led=auto) in slot 1-1.2.1:3.` and exited 0; the LED blinked and was dark after the 10 s. |
| A CH340 board after its port switch | `esp32-2b3c4d` in `1-1.2:2`, the board power verification had lost twice, now on a new USB cable. **Check again** on the slot switched its port at 10:29:15 UTC. The CH340 refused control messages for a moment, as before (`ch341-uart ttyUSB1: failed to read modem status: -32`), but this time the hub dropped and re-enumerated it, and it was back on `/dev/ttyUSB1` within half a second; the server logged `power verification of slot 1-1.2:2: none`, and the board stayed `free`. Then the port was switched five more times as the verification switches it (`uhubctl -l 1-1.2 -p 2 -a 0 -N`, 2 s, `-a 1 -N`), 47 s apart from 10:56:47 UTC: each time the board was back on `/dev/ttyUSB1` within half a second and `free`, once after the same `-32` errors. |

Verdict: check 10 passes, so every check of M1 to M3 has passed, and M3 is closed ([the decision](../decisions/tooling.md#m3-closes-on-its-checks-not-on-a-10-release)). The board lost after its port switch, on 2026-12-06 and after the M2 run, was lost to its old cable: on the new one it came back after each of six switches.

### Check 3 on USB-Serial/JTAG, 2026-12-20

The server was the owner container of the farm's Raspberry Pi 4 (`boardyard 0.4.0`) with the server files of #167 copied in, then put back. Every board below was on its USB-Serial/JTAG alone, as its lease opened it.

| Board | Result |
|---|---|
| `c3-8b7f44` (ESP32-C3 rev 0.4) | Passed. With a firmware that prints the bootloader's lines and one line of its own, `by run --capture 5s` captured 0 bytes on 0.4.0 and 1590 bytes with #167, starting with `ESP-ROM:esp32c3-api1-20210207` and `rst:0x15 (USB_UART_CHIP_RESET),boot:0xd (SPI_FAST_FLASH_BOOT)`. Four `by reset --capture 3s` right after the lease was granted, and one after `by reset --bootloader`, started with the ROM's banner. |
| `c6-19f7ac` (ESP32-C6 rev 0.2) | Passed. `by run` and four `by reset --capture 3s` right after the grant started with `ESP-ROM:esp32c6-20220919` and `rst:0x15 (USB_UART_HPSYS),boot:0x8 (SPI_FAST_FLASH_BOOT)`. |
| `s3-777a40` (ESP32-S3 rev 0.2) | Passed. `by reset --capture 3s` right after the grant, and `by flash --capture 5s` of a counter firmware, started with `ESP-ROM:esp32s3-20210327` and `rst:0x15 (USB_UART_CHIP_RESET),boot:0x8 (SPI_FAST_FLASH_BOOT)`. `by flash --capture 8s` of an Arduino sketch with its own USB stack (TinyUSB): its USB-Serial/JTAG left 0.32 s after the `reset` marker, the flash answered `verified`, the port followed the sketch's `usb-cdc` device, which came back 5.6 s later, and the capture held the sketch's heartbeats from `uptime=6`. |

A `by reset` of that sketch's `usb-cdc` device in the same lease failed with `The reset failed: esptool chip-id failed: Failed to connect to Espressif device: No serial data received.`: the sketch ignores esptool's `default-reset`, and a leased board's driver call gets no `current`, so no 1200 baud touch. 0.4.0 does the same; #167 does not change it. Since #180 a lease's reset into the firmware and a flash that the driver resets get `current`, and with it the touch; a reset into the bootloader still gets none, and fails with a hint ([the decision](../decisions/boards.md#a-leased-boards-reset-into-its-firmware-follows-it-with-a-1200-baud-touch-but-its-reset-into-the-bootloader-does-not)); [the check of #180](#check-of-180-2026-12-22) passed.

### Check of #180, 2026-12-22

The server was the branch of #180 (uncommitted on `8a4fe0c`, files `src/leases/board-operations.ts`, `src/boards/registry.ts`, `src/main.ts` and the driver contract) on a copy of the owner container's `/data`, on port 8099, while the owner container (0.4.0) was stopped from 09:36 to 09:51 UTC. `s3-777a40` (ESP32-S3 rev 0.2) was on its native USB alone, in slot `1-1.1.1:3`, with the Arduino sketch of #47 part 7 (TinyUSB, `CDCOnBoot=cdc`, a `TUSB-HB uptime=<s> reset=<esp_reset_reason()>` heartbeat every second), which ignores esptool's `default-reset`. `by` was the branch's CLI on the Pi, esptool 5.7.0. All steps ran in one lease.

| Step | Result |
|---|---|
| `by flash --capture 8s` of the merged sketch at `0x0`, on USB-Serial/JTAG | Passed, 32 s. The capture held the ROM's and bootloader's lines and the sketch's heartbeats from `uptime=1 reset=11` (`ESP_RST_USB`); the port followed the sketch's `usb-cdc` device. |
| `by reset --capture 5s` on `usb-cdc` | Passed, 11.7 s: esptool got no answer for about 10 s, the touch took the sketch off the bus, the ROM's USB-Serial/JTAG came back 0.15 s later, the watchdog reset brought the sketch back 1.6 s after that, and the `reset run` marker followed 26 ms later, with no `board.removed`. The capture was empty: its 5 s had counted from the call. With the window started as the port reopens, two more resets took 16.9 s each with the capture, which held `uptime=1` to `uptime=5`, all with `reset=1` (`ESP_RST_POWERON`). |
| `by flash --capture 8s` of the sketch's application at `0x10000`, on `usb-cdc` | Passed, 22.4 s (twice): the write went through the touch, `verified`, and the capture held the heartbeats from `uptime=1 reset=1`. |
| `by reset --bootloader` on `usb-cdc` | Failed as intended after 9.7 s, exit code 6, with `The reset failed: esptool chip-id failed: Failed to connect to Espressif device: No serial data received.`, the hint about the firmware, and `retryable: true`; `by` did not retry it. |
| The hint's way into download mode: `by attach`, pySerial at 1200 baud on `rfc2217://localhost:4380?ign_set_control` with DTR dropped | Passed: the sketch restarted into the ROM's USB-Serial/JTAG, and the lease's port followed it. |
| The hint's warning: `by reset --capture 3s` from there | As the hint says: `rst:0x15 (USB_UART_CHIP_RESET),boot:0x0 (DOWNLOAD(USB/UART0))`, `waiting for download`. |
| The hint's way out: `esptool --before no-reset --after watchdog-reset chip-id` through the tunnel | The chip restarted into the sketch (`interface_changed /dev/ttyACM1 (usb-cdc)`, then `uptime=1 reset=1`), but esptool ended with `Invalid head of packet (0x54): Possible serial noise or corruption.` after `Hard resetting with a watchdog...`: 0x54 is the `T` of the sketch's heartbeat, which the tunnel already carried. The hint says so. |
| Release and cleanup | `cleanup of s3-777a40 (full): done`, the board `free` with the idle firmware on USB-Serial/JTAG; the owner container then showed it `free`. |

### Check of #194, 2026-12-22

First the farm's own server (the owner container, 0.5.0) on the Raspberry Pi 4 (kernel 6.18.50), with only `src/devices/usb-reset.ts` of the branch of #194 run by hand inside the container (`docker exec`, uid 0, the compose file's cgroup rules, `/dev:/dev:ro`). `s3-777a40` (ESP32-S3 rev 0.2) was on its native USB alone, in slot `1-1.1.1:3`, under a lease of the check.

| Step | Result |
|---|---|
| `USBDEVFS_RESET` of the healthy board (idle firmware, USB-Serial/JTAG), four times, with the check left out | Passed, 0.4 s for the one that was timed. The device number stayed 11; the tty became `/dev/ttyACM4` instead of `/dev/ttyACM5` once and kept its name three times. Each time the lease's port lost the tty, a scan fell into the gap, and the port reopened; `by reset --capture` then started with the ROM's banner. |
| The check alone on the healthy board | Passed: `answers`, 0.2 s, no reset. |
| `by flash` of the idle firmware, then of an ESP-IDF firmware with its console on USB-OTG (`303a:0009`) | The failure of #194 at the first pair: `reset_failed`, `TIOCMSET failed: Broken pipe.`, with `303a:1001` still on the bus. |
| `usbReset` on that device | Passed: `left` after 3.3 s, the kernel logged `USB disconnect` and enumerated `303a:0009` 0.2 s later, and the lease's port followed it to `usb-cdc`. |
| `by reset --capture 2s`, then the release | Passed: the capture held the firmware's `CDC-HB uptime=1`, and the board was `free` with the idle firmware after the lease's cleanup. |

Then the branch's server (uncommitted on `6b43860`) did it by itself, from 13:26 to 13:37 UTC, in a container of the 0.5.0 image with the owner container's rights (its cgroup rules, `/dev` read-only), on port 8099 and a copy of `/data`, while the owner container was stopped. The board and the `303a:0009` firmware were the same. The firmware took the port without a disconnect in 7 of 32 pairs of flashes, and the server logged `stopped answering and was reset from the host: it enumerates again` for each. For the rows with a board that had stopped answering before, the reset script was blocked in the test container during the flashes, which gave the error of #194 (`reset_failed`, `TIOCMSET failed: Broken pipe.`), and let through again before the step.

| Step | Result |
|---|---|
| `by flash` whose firmware took the port without a disconnect, three times | Passed: `verified`, no error, and the port came back as `usb-cdc`, 6.4 s after the `reset run` marker (measured twice). A capture of 10 s held the heartbeats `uptime=7` to `uptime=9`; one of 3 s was empty, without a warning. |
| `by reset --capture 5s` of a board that had stopped answering | Passed, 12 s; the capture held the heartbeats from `uptime=1`. |
| `by flash --capture 5s` of a board that had stopped answering | Passed, 26 s: the first write ended with `usb_reset`, the second was `verified`. |
| Release of a board that had stopped answering | Passed: the cleanup reset the USB device, and the board was `free` after 33 s. |
| Release 2 s after the start of a `by reset` of a board that had stopped answering | Passed: the release answered at once, the reset with `lease_ended`, and the board was `free` after 36 s. Whether the release met the USB reset under way is not known. |

Not seen on hardware: a device that stopped answering and comes back as the same device (`reset`), since the firmware's own device came back every time, and firmware that takes the port without a disconnect only after the reset's line sequence has ended.
