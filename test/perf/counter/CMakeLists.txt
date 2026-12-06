# The counter firmware of the seven-board recording test, one ESP-IDF project built once per chip by build.sh.
# Described in test/perf/seven-boards.md.
cmake_minimum_required(VERSION 3.16)

set(PROJECT_VER "1")

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
# Build only the components main needs, not every component of ESP-IDF.
idf_build_set_property(MINIMAL_BUILD ON)
project(boardyard-counter)
