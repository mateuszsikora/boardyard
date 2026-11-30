#!/usr/bin/env bash
# Builds the boardyard idle firmware for each chip in the pinned ESP-IDF container, writes one merged image per chip
# (flashed at offset 0x0) and SHA256SUMS into firmware/idle/dist/, then runs the QEMU smoke test on the images.
# Documented in docs/features/cleanup-technical.md.
#
# Usage: firmware/idle/build.sh [chip ...]   (default: esp32 esp32s3 esp32c3 esp32c6)
#
# Environment:
#   IDF_IMAGE       the ESP-IDF container image (default: the pinned one below)
#   IDF_LOCAL       set to 1 to build with the ESP-IDF already exported in this shell instead of the container
#   IDLE_SKIP_QEMU  set to 1 to skip the QEMU smoke test (test/qemu_smoke.py) after the build
set -euo pipefail

IDF_IMAGE="${IDF_IMAGE:-espressif/idf:v5.5.6}"
CHIPS=("$@")
if [ ${#CHIPS[@]} -eq 0 ]; then CHIPS=(esp32 esp32s3 esp32c3 esp32c6); fi

cd "$(dirname "$0")"

if [ "${1:-}" = "--in-container" ]; then
  shift
  CHIPS=("$@")
  # The project uses no managed components, and the manager would write into the image's /opt/esp.
  export IDF_COMPONENT_MANAGER=0
  rm -rf dist
  mkdir -p dist
  for chip in "${CHIPS[@]}"; do
    build="build/$chip"
    idf.py -B "$build" -DIDF_TARGET="$chip" -DSDKCONFIG="$build/sdkconfig" build
    # flash_args lists the bootloader, partition table and app with their offsets and the flash settings.
    (cd "$build" && python -m esptool --chip "$chip" merge_bin -o "../../dist/boardyard-idle-$chip.bin" @flash_args)
  done
  (cd dist && sha256sum boardyard-idle-*.bin > SHA256SUMS)
  # Boots each image QEMU can emulate (esp32, esp32c3, esp32s3) and checks the heartbeat and the commands.
  if [ "${IDLE_SKIP_QEMU:-}" != "1" ]; then python test/qemu_smoke.py "${CHIPS[@]}"; fi
  exit 0
fi

if [ "${IDF_LOCAL:-}" = "1" ]; then
  # The script already changed into its own directory, so "$0" may no longer point at it.
  exec ./build.sh --in-container "${CHIPS[@]}"
fi

# Runs as the calling user, so the build directories stay removable on a self-hosted runner.
docker run --rm \
  --env IDLE_SKIP_QEMU="${IDLE_SKIP_QEMU:-}" \
  --user "$(id -u):$(id -g)" \
  --env HOME=/tmp \
  --volume "$PWD:/project" \
  --workdir /project \
  "$IDF_IMAGE" \
  ./build.sh --in-container "${CHIPS[@]}"
