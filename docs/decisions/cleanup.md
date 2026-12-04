# Cleanup decisions

Decisions taken while building the post-lease cleanup, the healthcheck of free boards, flash health and the owner's board actions (plan U15). How they work is in [the cleanup technical document](../features/cleanup-technical.md).

## The owner's board actions run as cleanups the engine starts

Status: decided (#15)

`retry`, `rebaseline`, `clean`, `flash-test` and the healthcheck's re-flash do not drive the board themselves. `CleanupPipeline.request` sets `needs_cleanup` and moves the board to `free` through `engine.transitionBoard`, which the engine turns into `cleaning` and a cleanup with the mode the request left for the pipeline. The board is out of the pool for the whole action, a restart in the middle reruns a full cleanup (plan KTD20), and the engine's rule that one board is cleaned once at a time covers the owner's actions too.

**Rejected:** running the steps directly from the route, because a free board could be granted while esptool holds its port, and an interrupted action would leave a half-erased board in the pool.

## The owner's board actions are POST routes under /boards/:id

Status: decided (#15)

The plan names the operations (retry, rebaseline, enable, disable, clean, flash-test, identify) but not their paths. Each is `POST /api/v1/boards/:id/<verb>` with owner scope, registered in `OPERATIONS` as `retryBoard`, `rebaselineBoard`, `enableBoard`, `disableBoard`, `cleanBoard`, `flashTestBoard` and `identifyBoard`. They overlap no other route: `GET /boards/:id` has another method. `retry`, `rebaseline` and `clean` answer the board at once (`cleaning`) and the result comes as `board.status`; `flash-test` waits, because its answer is the test's result; `identify` waits for the heartbeat that shows the new state.

**Rejected:** one `POST /boards/:id/actions` with the action in the body, because the scope check, the OpenAPI document and the resend rule are per route, and `flash-test` and `identify` answer different schemas.

## Server-side flash ranges are stored on the lease item

Status: decided (#15)

The partial erase must also cover what a server-side flash wrote outside every partition. `lease_item.flash_regions` holds those ranges, written by `recordServerFlash` in a command right after each write of `BoardOperations.flash` (plan U13), a failed write included, so they survive a restart like `tunnel_flashed` does, and a cleanup without a lease ID reads them from the board's most recent ended lease item.

**Rejected:** taking them from `board_health.erase_regions`, because those count every write of the board's life, so the partial erase would grow with every past lease.

## The deep test covers the ranges of the partial erase

Status: decided (#15)

The deep test writes its pattern over the ranges the partial erase would erase for the table at `0x8000`, read when the test starts. After an idle flash that is the idle image's table, so the bootloader, NVS, the app and the `selftest` partition, 640 KB in all; without a usable table it is the first 4 MB. The flash beyond is not tested: the farm never writes it, and testing it would wear it.

**Rejected:** testing the whole flash, because a deep test runs after every second verify failure and a 16 MB write and read-back holds the board for many minutes and wears every sector for no signal.

## A failed self-test runs the deep test at most once a week after a passing one

Status: decided (#15)

A self-test `flash=fail` runs the deep test when a verify failed in the same cleanup, when there was no deep test or the last one failed (a board the owner retried after `flash_worn` is tested again before it returns to the pool), or when the last passing deep test is 7 days old or more. Otherwise the failure is counted in `failures.self_test` and the board returns `free`. A deep test that passes after a failed self-test records a warning with the sector, and a `self_test_warning` notification.

**Rejected:** a per-sector rule, because the firmware tests another sector on every boot, so the same weak sector comes back only every 16 boots and a per-sector window would not stop repeated deep tests caused by neighbouring sectors.

## Free simulated boards are not healthchecked and cannot identify

Status: decided (#15)

A simulated board's simulator runs only for a lease and its cleanup, and is released afterwards so the next lease starts from the owner's image ([the leases technical document](../features/leases-technical.md#simulated-boards)). A free simulated board therefore has no console to listen to, and starting a simulator for each healthcheck would change that rule. `checkKind` answers null for the `sim` family, and identify refuses it as "does not run the idle firmware".

**Rejected:** keeping the simulator running while the board is free, because then a lease would start from the previous lease's cleanup state instead of the owner's image.

## The idle firmware directory defaults to the server's own tree

Status: decided (#15)

`BOARDYARD_IDLE_FIRMWARE_DIR` defaults to `firmware/idle/dist` three directories above `src/config.ts`, where `firmware/idle/build.sh` writes the images in a checkout. The container image (plan U20) can keep that layout or set the variable. A missing image fails only the cleanup of its chip, with `idle_firmware_missing`, and is looked for again on the next cleanup, so building the images needs no restart.

**Rejected:** a fixed path such as `/usr/share/boardyard/idle`, because a development server would then need the variable set before any cleanup works.

## Tests of other features keep the reset-only cleanup

Status: decided (#15)

`startServer` takes a `cleanup` handler that replaces the pipeline, and `test/helpers.ts` passes `resetOnlyCleanup()` unless a test asks for the pipeline. The tests of leases, power, events and the admin socket insert boards without drivers or consoles; with the pipeline every lease end there would turn into `error`. The pipeline is tested on its own and through `test/cleanup/admin.test.ts`, which runs it on a real server.

**Rejected:** giving every server test the fake driver, fake images and consoles that answer like the idle firmware, because each of those tests would then depend on the cleanup's step order.

## The serial preview of a board no lease holds is a console owner that gives way to everyone

Status: decided (#26)

The owner's serial preview of a free board, or one in `error`, `disabled`, `tainted` or `unidentified`, opens the board's console through the healthcheck, as a third kind of console owner beside checks and identify (plan U25). It waits for a check or identify to finish without stopping them, and everything that needs the port stops it: identify (`withConsole`), a due probe check, a cleanup (`release`), a lease start and a shutdown; it opens the port again afterwards. A heartbeat check does not stop it: it reads the heartbeat from the preview's bytes, because closing and reopening the port for the check would restart a board whose UART holds the chip in reset while RTS is asserted twice a minute and cut a gap into what the owner watches. A blinking board's port is left alone, since opening it could end the blink.

**Rejected:** a logical port for every board that is not leased, because cleanup, probes and esptool need the tty to themselves and the healthcheck already arbitrates it for free boards. **Rejected:** showing only what the healthcheck happens to read, because that is one heartbeat a minute.
