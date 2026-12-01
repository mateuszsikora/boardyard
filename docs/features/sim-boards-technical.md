# Simulated board implementation

The owner API stores definitions in SQLite. `LeasedSimBoards` resolves a virtual port when lease recording starts. Concurrent opens for one board share a startup promise. The initial image belongs to the owner and esp32sim loads it into simulated flash. The child exits at cleanup or server shutdown.

`sim-source.ts` starts the chip in ROM boot mode on UART0, sets its MAC and connects to the private WebSocket listener. ESP32-S3 uses 8 MiB of PSRAM for the idle firmware's octal PSRAM configuration. esp32sim v0.4.0 reports the requested web port even when it is zero, so the launcher selects an ephemeral port before spawning the child. A bind failure follows the simulator startup error path. The first `driverPort()` call opens a second UART WebSocket and starts the private RFC2217 listener. Concurrent callers share the endpoint until the simulator exits. The listener binds an ephemeral IPv4 loopback port and accepts one client at a time. Its logical port serializes writes and feeds the same RFC2217 decoder as the lease tunnel. The end-to-end test uses this endpoint for server-side esptool operations. It is also available for the planned U15 cleanup pipeline. The tunnel forwards the virtual UART lines to the simulator transport, which already implements the DevKit reset circuit.

The WebSocket opener waits for the chip's `board` announcement before accepting UART0 output. Live frames with `hex` carry raw bytes, while `data` carries UTF-8. A first connection that sees a live status before esp32sim has generated a snapshot reconnects for the completed announcement. Input uses the simulator's `bytes` command. The DevKit line detector holds reset until RTS releases it, sends the chip's download or SPI boot strap, then sends `reset`. The lease recording marks this pulse with `reset` and the detail `run` or `bootloader`.

## End-to-end test

`pnpm test:e2e` needs esp32sim v0.4.0 and esptool 5.7.0 on PATH, plus the ROM ELFs under `ESP32SIM_ROM_DIR` or the Espressif tools directory. The test uses merged images from `firmware/idle/dist` or `IDLE_FIRMWARE_DIR`. It defines a board through the owner API, leases it and runs esptool chip identification and firmware flashing through the agent WebSocket tunnel, and uses the private driver port for erase and readback. It checks firmware output, the partition table, the neighbours of an erased partition and ROM output after a whole-flash erase.

The test requests 921600 baud after synchronization and allows 30 seconds for pyserial RFC2217 control acknowledgements on a busy test host. It gives esptool 60 seconds per command and 2 seconds for ROM MEM_END. Under host CPU contention, the physical serial defaults can expire during stub upload and large writes. The heartbeat deadline remains 15 seconds.

After an ungraceful server exit, the OS may leave child simulators running. Stop the old service process group before restarting the service.
