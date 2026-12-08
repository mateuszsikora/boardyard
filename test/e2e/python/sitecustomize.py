# Loaded by every Python the end-to-end suite starts (esptool, pySerial), through PYTHONPATH, which test/e2e/setup.ts
# sets. pySerial's RFC 2217 client waits for each answer of the server by polling every 50 ms, and esptool changes the
# read timeout before and after every command, which costs two such waits; against the simulator that is about 0.2 s
# a command. Polling every millisecond instead keeps every wait and its deadline and only notices the answer sooner.
# See docs/features/sim-boards-technical.md#end-to-end-test.
#
# Checked against pySerial 3.5 (the one esptool 5.7.0 installs): serial.rfc2217 imports `time` as a module and polls
# with time.sleep(0.05). Being on PYTHONPATH, this module replaces any other sitecustomize in the suite's processes.

import sys as _sys
import time as _time

try:
    import serial.rfc2217 as _rfc2217
except ImportError:
    pass
else:
    if getattr(_rfc2217, "time", None) is not _time:
        _sys.stderr.write(
            "sitecustomize: serial.rfc2217 no longer uses the time module; the RFC2217 client polls every 50 ms\n"
        )
    else:

        class _FastPolling:
            def __getattr__(self, name):
                return getattr(_time, name)

            @staticmethod
            def sleep(seconds):
                _time.sleep(0.001 if seconds == 0.05 else seconds)

        _rfc2217.time = _FastPolling()
