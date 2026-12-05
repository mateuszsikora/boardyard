#!/usr/bin/env python3
"""Analyses a burstrec.py recording of the burst firmware: splits the stream into bursts (runs of one letter), lines
them up with the firmware's cycle of lengths, and reports per burst length how late its last byte arrived compared
with the 200 ms rhythm. The board and the host share no clock, so the delays are relative: 0 is the earliest 1-byte
burst of the recording, which every driver delivers as soon as the CH340 sends it. A burst of n bytes also takes
n * 10 / baud on the wire (5.6 ms for 512 bytes at 921600 baud)."""
import json, sys, statistics
LENS = [32, 64, 96, 128, 31, 33, 1, 512]
reads = json.load(open(sys.argv[1]))
runs = []  # [letter, length, time of the read holding its last byte]
for t, h in reads:
    for b in bytes.fromhex(h):
        if 65 <= b <= 90 and runs and runs[-1][0] == b:
            runs[-1][1] += 1; runs[-1][2] = t
        elif 65 <= b <= 90:
            runs.append([b, 1, t])
        else:
            runs.append([None, 1, t])
# Line up with the cycle: the first index from which 16 runs match the lengths in order.
start = None
for i in range(len(runs)):
    for off in range(8):
        if all(runs[i + j][0] is not None and runs[i + j][1] == LENS[(off + j) % 8] for j in range(16) if i + j < len(runs)) and i + 16 < len(runs):
            start, phase = i, off; break
    if start is not None: break
bursts = runs[start:]
bad = sum(1 for k, r in enumerate(bursts) if r[0] is None or r[1] != LENS[(phase + k) % 8])
times = [r[2] - k * 0.2 for k, r in enumerate(bursts)]
base = min(t for k, t in enumerate(times) if LENS[(phase + k) % 8] == 1)
by = {n: [] for n in LENS}
for k, r in enumerate(bursts):
    by[LENS[(phase + k) % 8]].append((times[k] - base) * 1000)
print(f"{sys.argv[1]}: {len(bursts)} bursts, {bad} with a wrong length or letter")
for n in LENS:
    d = by[n]
    print(f"  {n:4d} B: {len(d):3d} bursts, delay median {statistics.median(d):6.1f} ms, min {min(d):6.1f} ms, max {max(d):6.1f} ms, over 100 ms: {sum(1 for x in d if x > 100)}")
