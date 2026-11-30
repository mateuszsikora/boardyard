"""Boots the idle firmware images in Espressif's QEMU and checks the heartbeat, ping and identify on UART0.

Runs inside the ESP-IDF container (it needs IDF_PATH and the QEMU binaries from it); build.sh runs it after a build.
Espressif's QEMU emulates esp32, esp32c3 and esp32s3, but not esp32c6, not USB-Serial/JTAG, and on esp32 not the
RMT, so this covers the UART0 side of three chips, and the WS2812 modes on two. Described in docs/features/cleanup-technical.md#tests.

Usage: python test/qemu_smoke.py <chip> [<chip> ...]   (images are read from dist/boardyard-idle-<chip>.bin)
"""

import os
import re
import socket
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(os.environ["IDF_PATH"], "tools"))
from idf_py_actions.qemu_ext import QEMU_TARGETS  # noqa: E402

HEARTBEAT = re.compile(
    r"BOARDYARD-IDLE v1 chip=(?P<chip>\S+) mac=(?P<mac>[0-9a-f:]{17}) uptime=(?P<uptime>\d+) "
    r"flash=(?P<flash>ok|fail) sector=(?P<sector>\d+|none) psram=(?P<psram>\d+MB|none) identify=(?P<identify>on|off)$"
)
FLASH_SIZE = 4 * 1024 * 1024
# Pins the firmware refuses on each chip, and the reason it gives.
REFUSED_PINS = {
    "esp32": [(1, "is UART0"), (6, "is reserved for flash or PSRAM"), (34, "is not an output pin on esp32")],
    "esp32c3": [(18, "is USB"), (21, "is UART0"), (15, "is reserved for flash or PSRAM")],
    "esp32s3": [(19, "is USB"), (43, "is UART0"), (30, "is reserved for flash or PSRAM")],
}
# PSRAM the QEMU machine provides (esp32: -m 4M, esp32s3: -m 8M with octal mode on).
EXPECTED_PSRAM = {"esp32": "4MB", "esp32c3": "none", "esp32s3": "8MB"}


class Board:
    def __init__(self, chip, image, workdir):
        target = QEMU_TARGETS[chip]
        flash = os.path.join(workdir, f"{chip}-flash.bin")
        with open(image, "rb") as source, open(flash, "wb") as padded:
            data = source.read()
            padded.write(data + b"\xff" * (FLASH_SIZE - len(data)))
        efuse = os.path.join(workdir, f"{chip}-efuse.bin")
        with open(efuse, "wb") as f:
            f.write(target.default_efuse)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        args = [target.qemu_prog, *target.qemu_args.split(" ")]
        if chip == "esp32s3":
            # 8 MB like the N8R8 and N16R8 modules; QEMU's default 32 MB leaves no address space to map flash.
            args[args.index("-m") + 1] = "8M"
        args += ["-drive", f"file={flash},if=mtd,format=raw"]
        args += ["-drive", f"file={efuse},if=none,format=raw,id=efuse"]
        args += ["-global", f"driver=nvram.{chip}.efuse,property=drive,value=efuse"]
        args += ["-global", f"driver=timer.{chip}.timg,property=wdt_disable,value=true"]
        if chip == "esp32s3":
            args += ["-global", "driver=ssi_psram,property=is_octal,value=true"]
        args += ["-nic", "user,model=open_eth", "-nographic", "-serial", f"tcp:127.0.0.1:{port},server,wait"]
        self.qemu = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        deadline = time.monotonic() + 10
        while True:
            try:
                self.sock = socket.create_connection(("127.0.0.1", port), timeout=1)
                break
            except OSError:
                if time.monotonic() > deadline:
                    # check() cannot close a Board whose constructor failed, so QEMU is stopped here.
                    self.qemu.kill()
                    self.qemu.wait()
                    raise
                time.sleep(0.2)
        self.buffer = b""

    def close(self):
        self.sock.close()
        self.qemu.kill()
        self.qemu.wait()

    def line(self, deadline):
        while b"\n" not in self.buffer:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("no line before the deadline")
            self.sock.settimeout(remaining)
            chunk = self.sock.recv(4096)
            if not chunk:
                raise EOFError("QEMU closed the serial port")
            self.buffer += chunk
        line, self.buffer = self.buffer.split(b"\n", 1)
        return line.decode("utf-8", "replace").strip()

    def expect(self, predicate, seconds, what):
        deadline = time.monotonic() + seconds
        seen = []
        while True:
            try:
                line = self.line(deadline)
            except TimeoutError:
                raise AssertionError(f"{what}: not seen within {seconds} s; last lines: {seen[-5:]}") from None
            seen.append(line)
            result = predicate(line)
            if result:
                return result

    def heartbeat(self, seconds=3):
        return self.expect(lambda line: HEARTBEAT.search(line), seconds, "heartbeat")

    def command(self, text, reply):
        self.sock.sendall(text.encode() + b"\r\n")
        return self.expect(lambda line: line == reply, 3, f"reply {reply!r} to {text!r}")


def check(chip):
    with tempfile.TemporaryDirectory() as workdir:
        board = Board(chip, f"dist/boardyard-idle-{chip}.bin", workdir)
        try:
            first = board.heartbeat(15)
            assert first["chip"] == chip, first.group(0)
            assert first["flash"] == "ok", first.group(0)
            assert first["sector"] != "none", first.group(0)
            assert first["psram"] == EXPECTED_PSRAM[chip], first.group(0)
            assert first["identify"] == "off", first.group(0)
            later = board.heartbeat()
            assert int(later["uptime"]) > int(first["uptime"]), (first.group(0), later.group(0))

            board.command("ping", "OK")
            board.command("ping extra", "ERR usage: ping")
            board.command("reboot", "ERR unknown command")
            board.command("identify on 601", "ERR seconds must be 1 to 600")
            board.command("identify on led=none", "ERR led=none: this board has no LED to blink")
            board.command("identify on led=gpio:x", "ERR led must be auto, none, gpio:<n> or ws2812:<n>")
            for pin, reason in REFUSED_PINS[chip]:
                board.command(f"identify on led=gpio:{pin}", f"ERR GPIO{pin} {reason}")
            board.command("identify sideways", "ERR usage: identify on [seconds] [led=auto|none|gpio:<n>|ws2812:<n>] | identify off")
            board.command("x" * 200, "ERR line too long")

            board.command("identify on 3 led=gpio:4", "OK")
            board.expect(lambda line: (m := HEARTBEAT.search(line)) and m["identify"] == "on", 3, "identify=on")
            board.expect(lambda line: (m := HEARTBEAT.search(line)) and m["identify"] == "off", 6, "identify=off after 3 s")

            board.command("identify on", "OK")
            board.expect(lambda line: (m := HEARTBEAT.search(line)) and m["identify"] == "on", 3, "identify=on (auto)")
            # A second identify on replaces the running blink on the same pins (RMT pins on esp32s3 and esp32c3).
            board.command("identify on 30", "OK")
            board.command("identify\toff", "OK")
            board.expect(lambda line: (m := HEARTBEAT.search(line)) and m["identify"] == "off", 3, "identify=off")
            if chip != "esp32":
                # QEMU's esp32 has no RMT, and ESP-IDF's rmt_disable on esp32 waits for the hardware to finish.
                board.command("identify on 5 led=ws2812:5", "OK")
                board.command("identify on 5 led=ws2812:5", "OK")
                board.command("identify off", "OK")
            board.command("ping", "OK")
            print(f"{chip}: ok ({first.group(0)})")
        finally:
            board.close()


def main():
    chips = sys.argv[1:]
    failed = []
    for chip in chips:
        if chip not in QEMU_TARGETS:
            print(f"{chip}: skipped, QEMU does not emulate it")
            continue
        try:
            check(chip)
        except Exception as error:  # report every chip, then fail
            print(f"{chip}: FAILED: {error}")
            failed.append(chip)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
