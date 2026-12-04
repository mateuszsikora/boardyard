#!/usr/bin/env bash
# Builds the counter firmware of the seven-board recording test for each chip in the pinned ESP-IDF container (the
# image firmware/idle/build.sh uses) and writes one merged image per chip, flashed at offset 0x0, with SHA256SUMS
# into test/perf/counter/dist/. Described in test/perf/seven-boards.md.
#
# Usage: test/perf/counter/build.sh [chip ...]   (default: esp32 esp32s3 esp32c3 esp32c6)
#
# Environment:
#   IDF_IMAGE  the ESP-IDF container image (default: the pinned one below)
#   IDF_LOCAL  set to 1 to build with the ESP-IDF already exported in this shell instead of the container
set -euo pipefail

IDF_IMAGE="${IDF_IMAGE:-espressif/idf:v5.5.6}"
CHIPS=("$@")
if [ ${#CHIPS[@]} -eq 0 ]; then CHIPS=(esp32 esp32s3 esp32c3 esp32c6); fi

cd "$(dirname "$0")"

if [ "${1:-}" = "--in-container" ]; then
  shift
  CHIPS=("$@")
  export IDF_COMPONENT_MANAGER=0
  rm -rf dist
  mkdir -p dist
  for chip in "${CHIPS[@]}"; do
    build="build/$chip"
    idf.py -B "$build" -DIDF_TARGET="$chip" -DSDKCONFIG="$build/sdkconfig" build
    (cd "$build" && python -m esptool --chip "$chip" merge_bin -o "../../dist/boardyard-counter-$chip.bin" @flash_args)
  done
  (cd dist && sha256sum boardyard-counter-*.bin > SHA256SUMS)
  exit 0
fi

if [ "${IDF_LOCAL:-}" = "1" ]; then
  exec ./build.sh --in-container "${CHIPS[@]}"
fi

docker run --rm \
  --user "$(id -u):$(id -g)" \
  --env HOME=/tmp \
  --volume "$PWD:/project" \
  --workdir /project \
  "$IDF_IMAGE" \
  ./build.sh --in-container "${CHIPS[@]}"
