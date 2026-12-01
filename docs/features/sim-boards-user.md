# Simulated boards

Install the native `esp32sim` executable from release v0.4.0 on the server's PATH. Install its ROM ELFs with the release's `tools/fetch-rom-elfs.sh` and point `ESP32SIM_ROM_DIR` at that directory. Place a merged flash image in the data directory under `sim-images/`.

For an ESP32-S3 with image `sim-images/idle.bin`, run:

```sh
boardyard admin sim add esp32s3 02:00:00:00:00:01 idle.bin
boardyard admin sim list
```

The other supported chips are `esp32`, `esp32c3` and `esp32c6`. Use the returned board ID or a selector such as `{"family":"sim","chip":"esp32s3"}` when requesting a lease. The simulator starts on demand. Flash writes survive resets within that lease. The next lease starts from the initial image.

Remove a definition with `boardyard admin sim remove <board id>` after its lease and cleanup finish. The farm retains the board history. Removing a tainted board preserves its taint.

On a busy simulator host, esptool can report `Serial data stream stopped: Possible serial noise or corruption.` during stub upload with its default timeout. The tested settings for this case are in the [end-to-end test setup](sim-boards-technical.md).

esptool is much slower on a simulated board than on a DevKit, about 0.2 s for each of its commands, so the server gives a simulated board's flashes, resets and esptool runs during cleanup four times the time a USB board gets before it stops them (the wait for the idle firmware's heartbeat stays 15 s): for a `POST /leases/:id/flash` of a 300 KB image the server waits about 6 minutes before it answers `flash_failed` with `flash did not finish within …`.

A simulated MAC stays associated with its first chip, including after removal. Restarting the server restarts a resumed simulator from its initial image. If the simulator fails during startup or the lease, the board enters `error` and the lease ends with `board_error`. Correct the cause and remove and restore the definition.
