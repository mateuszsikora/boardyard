#!/usr/bin/env python3
"""Checks what CTS and hardware flow control do on an ESP32 DevKit's CH340 (test/perf/seven-boards.md, "hardware flow
control"). The board runs the 921600-baud counter firmware.
Usage: ctstest.py <tty> <out dir>; writes <out dir>/cts-*.bin and prints the modem lines; check the files with
check-log-integrity.ts --file."""
import os, sys, time
import serial

TTY, OUT = sys.argv[1], sys.argv[2]

def port(rtscts):
    p = serial.Serial()
    p.port, p.baudrate, p.timeout, p.rtscts = TTY, 921600, 0.01, rtscts
    p.dtr = False  # both lines released before the open, so opening does not reset the board
    p.rts = False
    p.open()
    return p

def lines(p):
    return (int(p.cts), int(p.dsr), int(p.cd), int(p.ri))

# 1. Modem input lines over 6 s, with a reset through RTS (EN low) after 2 s and the boot after it.
p = port(False)
seen, data, t0 = {}, bytearray(), time.monotonic()
reset_done = False
while time.monotonic() - t0 < 6:
    if not reset_done and time.monotonic() - t0 > 2:
        p.rts = True; time.sleep(0.1); p.rts = False; reset_done = True
    data += p.read(4096)
    l = lines(p); seen[l] = seen.get(l, 0) + 1
    time.sleep(0.05)
p.close()
open(os.path.join(OUT, "cts-1-normal.bin"), "wb").write(data)
print("1. normal open, reset after 2 s: (CTS, DSR, DCD, RI) samples:", seen, "bytes:", len(data))

# 2. rtscts on: read 1 s, then stop reading for 2 s, 6 times.
p = port(True)
seen, data, gaps = {}, bytearray(), []
for cycle in range(6):
    t = time.monotonic()
    got = 0
    while time.monotonic() - t < 1:
        d = p.read(4096); data += d; got += len(d)
        l = lines(p); seen[l] = seen.get(l, 0) + 1
    gaps.append(got)
    time.sleep(2)
p.close()
open(os.path.join(OUT, "cts-2-rtscts.bin"), "wb").write(data)
print("2. rtscts, read 1 s / pause 2 s: (CTS, DSR, DCD, RI) samples:", seen, "bytes per 1 s read:", gaps)

# 3. Normal open again: does the counter run?
p = port(False)
data, t = bytearray(), time.monotonic()
while time.monotonic() - t < 3:
    data += p.read(4096)
p.close()
open(os.path.join(OUT, "cts-3-after.bin"), "wb").write(data)
print("3. normal open again, 3 s: bytes:", len(data))
