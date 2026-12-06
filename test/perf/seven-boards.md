# The seven-board recording test

Plan U35 and R32: seven boards at 921600 baud are recorded at once without data loss on a Raspberry Pi 4. Each board runs the counter firmware, the server records every board of one lease, and the logs are checked line by line for gaps and corruption.

## The files

| File | What it is |
|---|---|
| `test/perf/counter/` | The counter firmware, an ESP-IDF project for esp32, esp32s3, esp32c3 and esp32c6. `build.sh` builds it in the pinned ESP-IDF container (the image of `firmware/idle/build.sh`) into `test/perf/counter/dist/boardyard-counter-<chip>.bin`, merged images flashed at 0x0, with `SHA256SUMS`. `dist/` is not committed. |
| `test/perf/check-log-integrity.ts` | Checks one board's log, read through the API, or a file of raw bytes. |
| `test/perf/run-seven-boards.ts` | Runs the whole test against a farm. |
| `test/perf/check-log-integrity.test.ts` | Tests of the check: `node --test test/perf/*.test.ts`. |

## The counter firmware

After the bootloader the firmware prints `BOARDYARD-COUNTER v1 <chip> baud 921600` at 115200 baud, waits 300 ms, switches UART0 to 921600 baud and from then on sends 24-byte lines:

```
CNT 0000000042 f519f70a
```

The first field counts from 0, the second is `(count * 2654435761) mod 2^32` in hex, so a changed digit is caught. UART0 sends as fast as 921600 baud allows, 92,160 bytes per second: the writer keeps the UART driver's 8 KiB buffer filled, so the board never drops a line itself. It writes a chunk only when the buffer has room for it and sleeps a tick otherwise, because `uart_write_bytes` of ESP-IDF 5.5 spins while the buffer is full, and after minutes of that the task watchdog printed its report into the output (`task_wdt: Task watchdog got triggered … CPU 0: uart_counter`). A chip with USB-Serial/JTAG (esp32s3, esp32c3, esp32c6) also sends its own count there, paced to the same 92,160 bytes per second; the driver waits while the host does not read, so nothing is lost on the board's side there either. Whatever interface the farm records, it gets one continuous count.

## The check

`check-log-integrity.ts` reads the board's log with `GET /api/v1/leases/<id>/log?format=raw` from a cursor (the `logCursor` of the flash), 1 MiB per request, and skips everything before the first valid line: the ROM and bootloader output, the banner, bytes around the rate switch. From there every line must be a valid counter line whose count is the previous one plus 1. It reports the lines and bytes checked, gaps (missing counts), corrupt lines (not the format, or a wrong check) and restarts (the count went back), how many of each there were (`counts`) and the first 20 of each with their byte offsets, and exits 0 when there are none.

```bash
BOARDYARD_TOKEN=<token> node test/perf/check-log-integrity.ts --server http://boardyard.local \
  --lease <lease id> --board <board id> --since <logCursor of the flash>
node test/perf/check-log-integrity.ts --file <raw bytes>
```

## Running the test

1. Build the firmware: `test/perf/counter/build.sh` (Docker, the 9 GB ESP-IDF image). `COUNTER_BAUD=<rate> test/perf/counter/build.sh esp32` builds it for another UART rate, into `test/perf/counter/dist-<rate>/boardyard-counter-esp32-<rate>.bin`.
2. Make sure no one else needs the farm: the test leases every board it uses for its whole run, and the cleanup after it flashes the idle firmware back.
3. With an agent token of the farm:

   ```bash
   BOARDYARD_TOKEN=<token> node test/perf/run-seven-boards.ts --server http://boardyard.local --minutes 30 --out seven-boards.json
   ```

   It takes every free board of the four chips (or `--boards <id,id,...>`) in one lease with `idleTimeout` 1800, flashes the counter firmware to each with `capture=3`, `appBaud=921600` and `baudSwitchPattern=BOARDYARD-COUNTER`, calls `GET /api/v1/leases/<id>` once a minute while the boards are recorded, then checks each board's log from its flash cursor and releases the lease (`--keep` leaves it active). It prints one line per board and a JSON summary, and exits 0 only when every log is clean.
4. To see what reading logs while recording does, read logs of the same lease from another shell during the run, for example `GET /api/v1/leases/<id>/log?format=lines&board=<id>&limit=1048576` in a loop.

The logs take about 92 KB per second per board on the farm's disk, about 1.2 GB for seven boards over 30 minutes.

## Results

### 2026-12-04, release 0.1.0 and the tty reader thread

On the farm's Raspberry Pi 4 (Debian 13, kernel 6.18, data on the SD card) behind the TP-Link UH720, with seven boards: three ESP32 on a CH340 (`esp32-1ea3c5`, `esp32-7b39f9`, `esp32-8e97f7`), an ESP32-S3 on a CH343 (`s3-495f70`), and on USB-Serial/JTAG an ESP32-S3 (`s3-777a40`), an ESP32-C3 (`c3-8b7f44`) and an ESP32-C6 (`c6-19f7ac`). The farm's server sits behind an nginx reverse proxy in a Docker bridge network (`nginx-proxy`), not on the host network of the reference compose file. Runs of 3 to 7 minutes; lines missing per board, of 750,000 to 1,600,000:

| Run | CH340 (3 boards) | CH343 | USB-Serial/JTAG (3 boards) |
|---|---|---|---|
| 0.1.0, 2 min, no other reads | 0 | 0 | 0 |
| 0.1.0, 90 s of `format=lines` reads through the proxy during the run | 20 to 24 | 141,889, blocks out of order | 0 |
| reader thread, the same reads | 11 to 15 | 0 | 0 |
| reader thread, the same reads straight to the server on the host network (no proxy, no Docker bridge) | 0 to 1 | 0 | 0 |
| reader thread, 2.5 min with no reads, then a forced memory compaction (`/proc/sys/vm/compact_memory`) | 0 | 0 | 0 |
| reader thread, 60 s of reads through a test nginx in the Docker bridge, with `proxy_buffering` on, then off | 16 to 18, in both halves | | 0 (C3) |
| reader thread, kernel booted with `threadirqs` (interrupts in SCHED_FIFO threads, priority 50), 90 s of reads through the proxy; six boards, `esp32-1ea3c5` did not come back after the reboot | 2 and 5 | 0 | 0 |
| the same with the USB controller's interrupt thread at SCHED_FIFO priority 90 | 3 and 4 | 0 | 0 |
| reader thread, `threadirqs`, the CH340 driver (`ch341`) rebuilt with 512-byte reads (see below), 90 s of reads through the proxy; six boards | 0 and 0 | 0 | 0 |
| the same without `threadirqs`, the kernel's own command line | 0 and 0 | 0 | 0 |
| reader thread, no `threadirqs`, the usb-serial drivers with 16 read urbs for the CH340 (`docker/host/usbserial-read-urbs`), 90 s of reads through the proxy; seven boards | 0, 0 and 0 | 0 | 0 |
| the same with 32 read urbs (version 2 of the package), 90 s of reads through the proxy; six boards, `esp32-7b39f9` was on the x86 laptop | 0 and 0 | 0 | 0 |
| the kernel's own drivers, the Pi creating and removing a Docker network and two containers in a loop (39 times in 150 s, from 10 s after all boards record; the CH340 boards recorded for 223 and 224 s); six boards | 398 and 392 | 0 | 0 |
| the same load with 32 read urbs (38 times; 218 and 221 s) | 0 and 0 | 0 | 0 |
| the same with version 3 of the package (the same 32 read urbs; 38 times; 224 and 226 s) | 0 and 0 | 0 | 0, 0, and 30 at the ESP32-S3's start (see below) |

In that last run the ESP32-S3 on USB-Serial/JTAG (`s3-777a40`) missed counts 621 to 650, with a line cut short before them (`CNT 0000CNT 0000000650 b8dafb6a`), 0.16 s after the counter started and seconds before the load did: the firmware's first lines after a reset, written before the host read the port again, which ESP-IDF's USB-Serial/JTAG driver drops. The check starts at the first valid line, so such a start can show as a gap; it is not a loss while recording.

The CH343 losses and the reordering came from the server's read loop, which ran on the main thread; the tty reader thread ended them ([the decision](../../docs/decisions/server.md#ttys-are-read-in-a-thread-of-their-own)). The CH340 losses come with traffic through Docker's bridge network, and are lost before the kernel's tty buffer, because the CH340 driver queues too little to read:

- With the reader thread logging every tty's reads, no tty went more than 31 ms unread and no read held more than 2,400 bytes, far from the 4 KiB the kernel holds; every port delivered 921,600 bytes per 10 s.
- The losses are a few bytes to a few lines at a time, cut inside lines, and fall within milliseconds of each other on all three CH340 boards, at moments of heavy traffic through the bridge. 13.7 MB/s over SSH, reading or writing the SD card, 1,142 log reads of 1 MiB on the Pi itself and remote reads through an SSH tunnel or a host-network `socat` lost nothing.
- The Pi 4 takes the USB controller's interrupt (an MSI) on CPU0 only. Through the proxy, the softirq that hands finished USB transfers back to the drivers (`TASKLET`) waited up to 1.14 ms on CPU0, against 0.19 ms with no traffic; the interrupt itself was never more than 0.5 ms late. The CH340 driver keeps two 32-byte reads queued, about 0.7 ms at 921600 baud, so the chip drops what arrives while both wait to be handed back.
- Moving the Ethernet and SD card interrupts and the proxy's and server's processes off CPU0 halved the losses but did not end them; a fixed CPU frequency changed nothing.

Threaded interrupts (`threadirqs` on the kernel command line) cut the losses through the proxy to a third; the USB controller's interrupt thread then runs on any core, but a real-time priority of 90 for it changed nothing further.

The two 32-byte reads are the driver's choice, not the chip's. The usb-serial core queues two reads per port, each the size of the driver's `bulk_in_size` or, when the driver sets none, of the endpoint's packet, 32 bytes on the CH340; `ch341` sets none. A 32-byte read completes with every packet, so the chip may send only while one of the two is free. (`cdc_acm`, the CH343's driver, queues 16 reads.)

With `ch341` rebuilt with `.bulk_in_size = 512` (`usbmon` then showed 512-byte reads queued, `S Bi:1:007:2 -115 512`), the CH340 boards lost nothing through the proxy, with `threadirqs` and without. But Linux had that change in 2021 and reverted it within a month ([commit df7b16d1c00e](https://github.com/torvalds/linux/commit/df7b16d1c00ecb3da3a30c999cdb39f273c99a2f)): the CH340 sends no zero-length packet after a transfer that is a multiple of 32 bytes, so a read larger than a packet can hold received bytes until more arrive.

So the farm's drivers keep 32-byte reads and queue more of them: with the read-urb patches of `docker/host/usbserial-read-urbs`, the usb-serial core lets a driver ask for up to 32 reads per port and `ch341` asks for 32, 1 KiB queued, about 11 ms at 921600 baud, each read still completing with its packet. The first version of the patches asked for 16, 512 bytes, which ended the losses through the proxy but not those on the x86 laptop below; with 32, the Pi's CH340 boards lost nothing through the proxy nor while Docker created and removed networks and containers, which cost them about 400 lines each with the kernel's own drivers. `usbmon` showed 16 reads killed when a CH340 port closed with the first version (`C Bi:1:007:2 -2 0`). The host setup guide has how a farm installs them ([CH340 boards at high baud rates](../../docs/guides/host-setup.md#ch340-boards-at-high-baud-rates)); the same patches went to the kernel's usb-serial maintainer on 2026-12-06.

### 2026-12-05, 30 minutes with the read-urb patches

The same farm, the tty reader thread patched into the 0.1.0 container, the usb-serial drivers of `docker/host/usbserial-read-urbs` installed through DKMS and loaded at boot (version 1, 16 read urbs), no `threadirqs`. Six boards, since `esp32-1ea3c5` was not attached after the reboot: two ESP32 on a CH340, the ESP32-S3 on a CH343 and the three on USB-Serial/JTAG. 30 minutes of recording, with a minute of `format=lines` reads through the proxy every five minutes (547 reads of 1 MiB). Every log was whole: 6,984,201 to 7,649,150 lines per board, 44,025,247 in all, no line missing or corrupt and no restart.

### 2026-12-06, 30 minutes with 32 read urbs

The same farm and the same reader thread, with version 3 of the DKMS package (32 read urbs for the CH340) loaded at boot. Six boards again, since `esp32-7b39f9` was on the x86 laptop: two ESP32 on a CH340 (`esp32-1ea3c5`, `esp32-8e97f7`), the ESP32-S3 on a CH343 and the three on USB-Serial/JTAG. 30 minutes of recording, with a minute of `format=lines` reads of four of the boards through the proxy every five minutes (248 reads of 1 MiB until the recording ended). The runner on the Mac was killed five minutes in; a copy of it carried on with the same lease and log cursors, so the recording itself did not stop. Every log was whole: 7,211,776 to 8,830,592 lines per board (each log runs on until it was checked), 48,023,765 in all, no line missing or corrupt and no restart.

### 2026-12-06, seven boards for 30 minutes

The same farm with all seven boards: three ESP32 on a CH340 (`esp32-1ea3c5`, `esp32-7b39f9`, `esp32-8e97f7`), the ESP32-S3 on a CH343 and the three on USB-Serial/JTAG. The container ran the tty reader thread of the final version (the `read-worker.ts` and `serialport-transport.ts` of the branch, copied into the 0.1.0 container), with version 3 of the DKMS package. 30 minutes of recording, with a minute of `format=lines` reads of the four UART boards through the proxy every five minutes.

| Run | Lines (all boards) | Missing or corrupt | Log reads of 1 MiB |
|---|---|---|---|
| 1, 22:16 CET | 52,176,685 | 1 corrupt and 1 missing line on `esp32-1ea3c5`, the other six whole | 520 |
| 2, 22:55 CET | 52,190,337 | none | 516 |

In the first run `esp32-1ea3c5` lost two bytes, the `CN` at the start of line 68080 (`T 0000068080 c0fa4ef0`), 17.7 s after its counter started: while the runner had the server flash `esp32-8e97f7`, another CH340 board, and minutes before the first log reads. The kernel logged nothing then. Ten flashes of `esp32-8e97f7` in a row, while `esp32-1ea3c5` and `esp32-7b39f9` recorded the counter in the same lease, lost nothing in 801,656 lines, and the second run lost nothing at all, its flashes included. Each board held 7.0 to 7.9 million lines per run (each log runs on until it was checked).

### 2026-12-05, one CH340 on an x86 laptop

To see whether the CH340 losses are particular to the Raspberry Pi, the counter firmware ran on a LOLIN32 (ESP32, CH340) plugged straight into a laptop with an Intel Core i5-7200U and its Sunrise Point xHCI, on Ubuntu 26.04 with its kernel 7.0.0-44, with no boardyard server: a Python reader in a container (pyserial) recorded the tty for 180 s, with load from 20 s after the start, as below. The log was then checked with `check-log-integrity.ts --file`. The read-urb patches were built from the kernel's own sources (tag `Ubuntu-7.0.0-44.44`) and loaded with `insmod` for their runs only, with 16 and with 32 read urbs.

Lines missing per run, of about 672,000 at 921600 baud and 1,080,000 at 1,500,000 baud (`COUNTER_BAUD=1500000`). Each run records for 180 s, and the load runs from 20 s after the start for 135 s. *Bridge* is iperf3 between two containers; *churn* creates a network, an iperf3 server and a client, runs them for 4 s and removes them again, 23 times in the 135 s:

| Rate, load | The kernel's own drivers | 16 read urbs | 32 read urbs |
|---|---|---|---|
| 921600, bridge | 64, 15 and 17, then 0, 0 and 0 (and 2 in a first run) | 0, 0 and 0, then 0, 0 and 0 | |
| 921600, churn | 436 and 335 | 13 and 6 | 0 and 0 |
| 1,500,000, bridge | 75, 127 and 74 | 0, 0 and 30 | 0, 0 and 0 |
| 1,500,000, churn | 703 and 681 | 237 and 279 | 0, 0 and 0 |

The losses came in bursts while Docker created or removed a network and containers: up to 21 lines at 921600 baud and up to 42 at 1,500,000, about 5 and 7 ms of output. 16 reads queue 512 bytes, about 5.5 ms at 921600 baud and 3.5 ms at 1,500,000; 32 reads queue 1 KiB, about 11 and 7 ms, and lost nothing. Without load, 60 s lost nothing at either rate, with or without the patches. esptool wrote the counter firmware through the drivers with 32 read urbs as it did through the kernel's own. At 2,000,000 baud the same board lost about 4% of its output even without load, with the patches and without: lines missing one or two at a time all through the log, which points at the CH340 not keeping up with a continuous stream at that rate rather than at the host.

### 2026-12-05, bursts that end on a packet boundary

The runs above are continuous streams, in which the CH340 always has more to send, so they cannot show what made Linux revert 512-byte reads: a read longer than a packet waits for a short packet, which the CH340 does not send after a transfer that is a multiple of 32 bytes. On the x86 laptop, the burst firmware of `test/perf/ch340/burst/` on the LOLIN32 sent one burst every 200 ms at 921600 baud, cycling through 32, 64, 96, 128, 31, 33, 1 and 512 bytes of one letter, `test/perf/ch340/burstrec.py` timed each read for 60 s, and `test/perf/ch340/zlpcheck.py` measured how late each burst's last byte came behind the 200 ms rhythm. The board and the host share no clock, so the delays are relative: 0 is the earliest 1-byte burst of the same recording. Median and range, in ms, of 37 or 38 bursts of each length:

| Burst | The kernel's own drivers | 512-byte reads (the change Linux reverted) | 32 read urbs |
|---|---|---|---|
| 32 bytes | -1.3 (-1.8 to -0.8) | 801 (800 to 801) | -1.1 (-1.7 to -0.8) |
| 64 bytes | -1.2 (-1.5 to -0.7) | 601 (600 to 601) | -1.0 (-1.4 to -0.8) |
| 96 bytes | -0.8 (-1.2 to -0.4) | 401 (400 to 401) | -0.7 (-1.1 to -0.3) |
| 128 bytes | -0.5 (-0.8 to -0.1) | 201 (200 to 201) | -0.4 (-0.7 to 0.0) |
| 31 and 33 bytes | 0.6 to 0.7 (0.3 to 1.2) | 1.1 (0.4 to 1.5) | 0.7 to 0.9 (0.3 to 1.2) |
| 1 byte | 0.3 (0.0 to 0.6) | 0.5 (0.0 to 0.9) | 0.4 (0.0 to 0.8) |
| 512 bytes | 4.5 (4.2 to 5.0) | 5.1 (4.9 to 5.4) | 4.6 (4.3 to 5.0) |

With 512-byte reads every burst of a multiple of 32 bytes stayed in the read until the next burst that ended with a short packet, the 31-byte one, and arrived with it; with 32 read urbs every burst arrived as with the kernel's own drivers. A full packet goes out at once, about a millisecond before the CH340 sends the last, short packet of a burst, which is why the full-packet bursts come out ahead of the 1-byte ones; a 512-byte burst takes 5.6 ms on the wire. All 300 bursts arrived whole in each case. WCH's own out-of-tree driver (`github.com/WCHSoftGroup/ch341ser_linux`, V1.9 of December 2025) does not configure ZLPs either: it also reads in endpoint-sized urbs, four of them.

To repeat it: `test/perf/ch340/burst/build.sh`, flash `test/perf/ch340/burst/dist/boardyard-burst-esp32.bin` at 0x0 with esptool, run `python3 test/perf/ch340/burstrec.py /dev/ttyUSB0 921600 60 burst.json` (pyserial) and `python3 test/perf/ch340/zlpcheck.py burst.json`. The 512-byte reads were `ch341` built with `.bulk_in_size = 512` and no `num_read_urbs` over the patched usbserial, loaded with `insmod` like the other drivers of these runs.

### 2026-12-05, hardware flow control

`ch341` has driven the CH340's hardware flow control since Linux commit 35478bc369a6. On the LOLIN32 on the x86 laptop, with the counter firmware, `test/perf/ch340/ctstest.py` read the CH340's modem inputs while it reset the board through RTS, then opened the port with `rtscts` and read in turns of 1 s on and 2 s off, then opened it without again. CTS, DSR, DCD and RI read as inactive in all 115 samples, across the reset and the boot. With `rtscts` set, 29 bytes arrived and then nothing for six turns; opened without it, the port began with the ROM's boot output at 115200 baud and the counter from 1: the CH340's RTS, which would ask the board to pause, holds the ESP32 in reset through the DevKit's auto-reset circuit.
