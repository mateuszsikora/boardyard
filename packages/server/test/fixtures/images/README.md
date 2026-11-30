# Image fixtures

What the image checks' tests (`packages/server/test/drivers/esp/image.test.ts`) read.

| File | What it is |
|---|---|
| `build/` | An ESP-IDF build directory for an ESP32-C6: `flasher_args.json` as ESP-IDF 5 writes it (bootloader at 0x0, partition table at 0x8000, app at 0x10000; formatted by `pnpm lint:fix`), with small stand-in images (an ESP image header and filler) instead of real ones. |
| `flasher_args-encrypted.json` | The same `flasher_args.json` with every entry `"encrypted" : "true"`, as a build with development-mode flash encryption writes it. |
| `unsigned-app.bin` | A 3000-byte stand-in app. |
| `signed-app-rsa.bin`, `signed-app-ecdsa.bin` | `unsigned-app.bin` signed by `espsecure sign-data --version 2` (esptool 5.7.0) with throw-away RSA-3072 and ECDSA-P256 keys: padded to 4096 bytes, then a 4096-byte signature sector. |
