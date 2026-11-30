# The boardyard idle firmware, one ESP-IDF project built once per chip by build.sh.
# Documented in docs/features/cleanup-technical.md.
cmake_minimum_required(VERSION 3.16)

# The version reported in the app descriptor; the heartbeat carries its own format version (v1).
set(PROJECT_VER "1")

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
# Build only the components main needs, not every component of ESP-IDF.
idf_build_set_property(MINIMAL_BUILD ON)
project(boardyard-idle)
