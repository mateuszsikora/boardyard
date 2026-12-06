#!/usr/bin/env python3
"""Records a tty with the time of each read (the burst check of test/perf/seven-boards.md).
Usage: burstrec.py <tty> <baud> <seconds> <out.json>; writes [[monotonic seconds, hex bytes], ...]."""
import json, sys, time
import serial
tty, baud, seconds, out = sys.argv[1], int(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
port = serial.Serial(tty, baud, timeout=0.005)
reads = []
end = time.monotonic() + seconds
while time.monotonic() < end:
    data = port.read(max(1, port.in_waiting))
    if data:
        reads.append([time.monotonic(), data.hex()])
port.close()
json.dump(reads, open(out, "w"))
print(f"{tty} {seconds:.0f}s {sum(len(d) // 2 for _, d in reads)} bytes in {len(reads)} reads")
