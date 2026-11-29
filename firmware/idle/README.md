# Idle firmware

The ESP-IDF firmware that boardyard flashes onto an ESP board after a lease: it prints a heartbeat every second, answers `ping`, blinks an LED on `identify`, and tests one flash sector and the PSRAM at startup.

Build the images for esp32, esp32s3, esp32c3 and esp32c6 into `dist/` (Docker needed):

```bash
firmware/idle/build.sh
```

- The heartbeat and the commands: [docs/idle-heartbeat-v1.md](../../docs/idle-heartbeat-v1.md)
- How the firmware works, how it is built and tested: [docs/features/cleanup-technical.md](../../docs/features/cleanup-technical.md)
- Why it is built this way: [docs/decisions/firmware.md](../../docs/decisions/firmware.md)
