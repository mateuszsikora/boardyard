#!/usr/bin/env bash
# Builds the burst firmware (test/perf/seven-boards.md, "bursts that end on a packet boundary") for the esp32 in the
# pinned ESP-IDF container, the image test/perf/counter/build.sh uses, into dist/boardyard-burst-esp32.bin, a merged
# image flashed at 0x0.
set -euo pipefail
IDF_IMAGE="${IDF_IMAGE:-espressif/idf:v5.5.6}"
cd "$(dirname "$0")"
if [ "${1:-}" = "--in-container" ]; then
  export IDF_COMPONENT_MANAGER=0
  rm -rf dist && mkdir -p dist
  idf.py -B build -DIDF_TARGET=esp32 -DSDKCONFIG=build/sdkconfig build
  (cd build && python -m esptool --chip esp32 merge_bin -o ../dist/boardyard-burst-esp32.bin @flash_args)
  exit 0
fi
docker run --rm --user "$(id -u):$(id -g)" --env HOME=/tmp --volume "$PWD:/project" --workdir /project \
  "$IDF_IMAGE" ./build.sh --in-container
