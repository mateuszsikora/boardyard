# Slot power backends

`src/api/power.ts` registers the agent-scoped `powerBoard` operation. It checks lease ownership, resolves the board within the lease, and uses the board's preferred slot. An RFC2217 reset and a power action share an exclusive board reservation, acquired before either yields the serial port. A concurrent power request receives `board_busy_operation`.

`src/power/backend.ts` selects the backend from the slot record. New slots use `none` with verdict `unverified`. The fake switch is available only for verdict `per-port`. Hardware slots retain their initial verdict in v1. The backend reports each switch to `PowerService`, which persists the slot state and emits `lease.power` through the scheduler.

`PowerService` freezes idle expiry with `power_cycling`, records a running power operation, and keeps the existing tunnel attached. The fake backend waits two seconds on the engine clock between switching off and on. On return, the serial port yields to the driver for identification in the original slot. An identifying USB descriptor can supply the fingerprint directly. After a successful cycle the board odometer increments and the operation finishes. A lease-end listener restores power to any switched-off slot held by that lease and keeps an absent board offline until it returns.

The HTTP integration scenarios in `packages/server/test/api/power.test.ts` use a fake USB source, serial transport, driver and clock. They include a cycle refused with `board_busy_operation` while a tunnel reset owns the board, both as the line sequence on a UART bridge and as the esptool run on USB-Serial/JTAG, and a lease of two boards ended once `board_error`, naming the board that did not come back within 30 s after `on`, while its other board is cleaned and returns `free`.

A power cycle that fails (the switch fails, or the board does not come back within 30 s after `on`) sets the board `error` with status detail `power_cycle_failed` (`POWER_CYCLE_FAILED` of `events/notifications.ts`) and ends the lease `board_error` with the same detail, or `board_replaced` when another board came back in the slot. The lease end is the owner's one notification of it; the board's `error` is not, since its detail says the lease end names the incident; the lease end's text is `<board>: did not come back after a power cycle; lease <id> ended` ([the API technical document](api-technical.md#notifications-host-health-and-the-version-check)).


The server persists the selected slot in `lease_item.power_slot_id` before switching power. Board and lease responses use this slot for power capabilities during the action and after an explicit `off`. The board’s `power` object describes that same slot. The `slot` field identifies the preferred present serial interface, falling back to the last slot when absent. Once power returns and the fingerprint matches, subsequent requests use the live preferred interface again. At lease end, a missing interface keeps the board offline even when the pinned slot is already on.

An unfinished action sets `lease_item.power_restore_pending`. Shutdown records the operation as `interrupted` and preserves the lease. After the device scan at startup, the server restores power if the pinned slot is off and verifies the fingerprint there before resuming the lease. A completed standalone `off` preserves its slot across restart with recovery pending set to false.


An ESP returning as USB CDC is identified by its chip MAC even when firmware supplies a unique USB serial. If reading the MAC resets the interface again, the registry uses the result when matching CDC firmware returns directly or after a ROM interface reporting that MAC. This also covers USB events delivered after the HTTP response, within the original re-enumeration grace period. A matching MAC reattaches the logical port even when the tty and USB interface number changed. A different board identified in that slot ends the lease as `board_replaced`, including when the original board is still present on another cable.


When the successful probe ran on USB-Serial/JTAG and firmware CDC appears after the HTTP response, the lease re-enters `power_cycling` for identification in the original slot. This check uses the power return deadline and leaves the slot powered. Writes during verification are dropped. A matching MAC reopens the existing tunnel on the CDC tty.


On a multi-board lease, a late CDC return is verified against the lease item that owns the board even while another item is cycling. Both operations keep the shared idle timer frozen. After the last power operation finishes, an outstanding USB window keeps the lease in `reenumerating`; otherwise it resumes as `active`.
