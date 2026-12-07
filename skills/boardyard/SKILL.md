---
name: boardyard
description: "Lease, flash and read the serial output of real ESP dev boards on a shared boardyard farm with the by CLI or the by mcp tools. Use when a task needs an ESP32 board, a flash, a boot log, esptool or idf.py against real hardware, or a boardyard lease."
---

## Using a boardyard farm

Run `by guide` and follow what it prints before you use the farm. It prints the instructions for the installed `by`: how to choose, lease, flash and release a board, keep a lease alive, read its serial output, and which errors not to retry, with the `by` commands and the `by mcp` tools. Read them again in each session: they change when `by` is updated. `by guide` needs neither the server nor a token.

If the shell cannot find `by`, it is not installed on this machine or not on the `PATH`: tell the user instead of guessing commands.

<!-- boardyard skill, written by `by skill install`, which replaces this file with the skill of the by it comes with. -->
