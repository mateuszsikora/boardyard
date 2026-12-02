# esptool fixtures

What the esp driver's tests (`packages/server/test/drivers/esp/esptool.test.ts`) read.

| File | What it is | Where it comes from |
|---|---|---|
| `esp32-flash-id.txt`, `esp32c3-flash-id.txt`, `esp32c6-flash-id.txt` | The output of `esptool --port <port> --before <…> --after hard-reset flash-id` on an ESP32 (a LOLIN32, CH340, `/dev/ttyUSB0`, `--before default-reset`), an ESP32-C3 and an ESP32-C6 on their USB-Serial/JTAG (`/dev/ttyACM0` and `/dev/ttyACM1`, `--before usb-reset`). stderr was empty. | Recorded from esptool 5.7.0 on the Raspberry Pi 4 of the farm on 2026-12-01 (ESP32, ESP32-C3) and 2026-12-02 (ESP32-C6), with each MAC replaced by a made-up one. |
| `esp32s3-flash-id.txt`, `esp8266-flash-id.txt` | The same on an ESP32-S3 (CP2102, `/dev/ttyUSB1`), and on an ESP8266 (CH340, `/dev/ttyUSB0`), which the driver refuses. | Written after the format strings of esptool 5.7.0 (`esptool/__init__.py`, `esptool/cmds.py`), because no such board was attached; the MACs are made up. The recorded outputs above have two lines these lack (`Serial port <port>:` and `Detecting chip type... <chip>`). TODO(owner): record the ESP32-S3 on the RPi too (tracked in #47). |
| `connect-failed.txt`, `secure-download-mode.txt`, `serial-exception.txt`, each with its `.stderr.txt` | stdout and stderr of esptool failing to connect, of `flash-id` on an ESP32-C3 whose eFuses put it in Secure Download Mode, and of a port that goes away during a run (pySerial's error); esptool exits 2. | Written the same way, with the errors on stderr as esptool 5.7.0 prints them (`ERROR: A fatal error occurred: …`). |
| `port-missing.txt`, `port-missing.stderr.txt` | stdout and stderr of `esptool --port <port> … flash-id` on a port that does not exist. | Recorded from esptool 5.7.0 on macOS, with the port renamed to `/dev/ttyUSB0`. |
| `esp32c6-espefuse-summary.json` | `espefuse --chip esp32c6 --virt summary --format json --file …`: every eFuse of a blank ESP32-C6. | Written by espefuse 5.7.0 in its virtual mode; only its indentation was changed, by `pnpm lint:fix`. |
| `fake-esptool.ts` | The stand-in for esptool and espefuse: `node fake-esptool.ts <log> <answer> …` logs its arguments and answers as `<answer>` (JSON) says; a printed `<name>.txt` sends its `<name>.stderr.txt` to stderr. | Written for the tests. |
