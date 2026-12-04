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

`check-log-integrity.ts` reads the board's log with `GET /api/v1/leases/<id>/log?format=raw` from a cursor (the `logCursor` of the flash), 1 MiB per request, and skips everything before the first valid line: the ROM and bootloader output, the banner, bytes around the rate switch. From there every line must be a valid counter line whose count is the previous one plus 1. It reports the lines and bytes checked, gaps (missing counts), corrupt lines (not the format, or a wrong check) and restarts (the count went back), the first 20 of each with their byte offsets, and exits 0 when there are none.

```bash
BOARDYARD_TOKEN=<token> node test/perf/check-log-integrity.ts --server http://boardyard.local \
  --lease <lease id> --board <board id> --since <logCursor of the flash>
node test/perf/check-log-integrity.ts --file <raw bytes>
```

## Running the test

1. Build the firmware: `test/perf/counter/build.sh` (Docker, the 9 GB ESP-IDF image).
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

The CH343 losses and the reordering came from the server's read loop, which ran on the main thread; the tty reader thread ended them ([the decision](../../docs/decisions/server.md#ttys-are-read-in-a-thread-of-their-own)). The CH340 losses come with traffic through Docker's bridge network, and are lost before the kernel's tty buffer, because the CH340 driver queues too little to read:

- With the reader thread logging every tty's reads, no tty went more than 31 ms unread and no read held more than 2,400 bytes, far from the 4 KiB the kernel holds; every port delivered 921,600 bytes per 10 s.
- The losses are a few bytes to a few lines at a time, cut inside lines, and fall within milliseconds of each other on all three CH340 boards, at moments of heavy traffic through the bridge. 13.7 MB/s over SSH, reading or writing the SD card, 1,142 log reads of 1 MiB on the Pi itself and remote reads through an SSH tunnel or a host-network `socat` lost nothing.
- The Pi 4 takes the USB controller's interrupt (an MSI) on CPU0 only. Through the proxy, the softirq that hands finished USB transfers back to the drivers (`TASKLET`) waited up to 1.14 ms on CPU0, against 0.19 ms with no traffic; the interrupt itself was never more than 0.5 ms late. The CH340 driver keeps two 32-byte reads queued, about 0.7 ms at 921600 baud, so the chip drops what arrives while both wait to be handed back.
- Moving the Ethernet and SD card interrupts and the proxy's and server's processes off CPU0 halved the losses but did not end them; a fixed CPU frequency changed nothing.

Threaded interrupts (`threadirqs` on the kernel command line) cut the losses through the proxy to a third; the USB controller's interrupt thread then runs on any core, but a real-time priority of 90 for it changed nothing further.

The two 32-byte reads are the driver's choice, not the chip's: the usb-serial core sizes a port's two queued reads as the driver's `bulk_in_size` or, when the driver sets none, the endpoint's packet size, 32 bytes on the CH340. `ch341` sets none, in Linux 6.18 and in the mainline kernel of December 2026, while `ftdi_sio` sets 512 and `cp210x` and `pl2303` 256. A 32-byte read completes with every packet, so the chip may send only while one of the two is free. With `ch341` rebuilt with `.bulk_in_size = 512` (`usbmon` then showed 512-byte reads queued, `S Bi:1:007:2 -115 512`), the CH340 boards lost nothing through the proxy, with `threadirqs` and without. A larger read gives the chip a place to send for as long as the host takes to hand a finished read back, up to 512 bytes, about 5.5 ms at 921600 baud.

To build it on the Pi, with the kernel's headers installed (`linux-headers-$(uname -r)`, already installed on the farm):

```bash
mkdir ch341-512 && cd ch341-512
curl -fLO https://raw.githubusercontent.com/raspberrypi/linux/rpi-6.18.y/drivers/usb/serial/ch341.c
sed -i 's/^\t.num_ports         = 1,$/&\n\t.bulk_in_size      = 512,/' ch341.c
echo 'obj-m := ch341.o' > Makefile
make -C /lib/modules/$(uname -r)/build M=$PWD modules
sudo rmmod ch341 && sudo insmod ch341.ko
```

`insmod` lasts until the next boot, and a kernel update needs the module built again; the CH340's ttys disappear for a moment while the module is swapped. TODO(mateuszsikora): decide whether the farm keeps the module across boots (DKMS or `/lib/modules/<kernel>/updates/`) and whether to send the change upstream.

The 30-minute run is still to do.
