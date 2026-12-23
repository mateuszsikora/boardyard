# Power control

To reboot a leased ESP board, send a power cycle to its lease.

```sh
curl -X POST "$BOARDYARD_URL/api/v1/leases/$LEASE_ID/power" -H "Authorization: Bearer $BOARDYARD_TOKEN" \
  -H 'Content-Type: application/json' -d '{"action":"cycle"}'
```

Include the board ID in the JSON field `board` for a multi-board lease. The response includes `boardId`, `action`, `operationId`, the session `logCursor` from before the action, and `capture`, null unless you asked for one ([below](#capture-the-boot-after-a-power-cycle)). On the UH720, `emulated: true` means the driver reset the board through its serial interface. The slot reports power state `unknown`. Requests for `off` or `on` return `capability_missing` with `details.capability` `power`.

A board with `capabilities.power` supports `off`, `on`, and `cycle`. A cycle cuts power for two seconds. The tunnel stays connected but drops writes during the cycle. When the same board returns, the lease becomes active and emits `lease.power_restored`. A different fingerprint ends the lease with `board_replaced`. A board that fails to return within 30 seconds ends it with `board_error`.

An explicit `off` keeps the lease and its idle timer running. Send `on` to resume. If the lease expires first, the server restores power to the slot.

If a reset through the tunnel already owns the board, the power request returns `board_busy_operation` (`A reset of <board> through its tunnel is running, and a board runs one operation at a time.`) and the lease stays active. On a board with multiple USB connections, `on` restores the slot selected by `off` even if another interface has become preferred. After a server restart during a cycle, the server checks the board in the original slot before resuming the lease.

On a two-cable board, `slot` shows the preferred serial connection. While one port is switched off, the board’s `power` state and power capabilities still describe that powered-off port. If firmware returns through USB CDC under a new device name, the server verifies the chip before resuming the tunnel.

## Capture the boot after a power cycle

`on` and `cycle` take the capture options of a reset ([the API](api-user.md#flash-reset-and-the-serial-log)), except `baudSwitchAfter`: with `capture` (seconds, 1 to 600) the answer carries `capture`, the board's output recorded from before the action, so the boot after the power returns is in it without a monitor started beside the request. `by power LEASE cycle --capture 15s` does the same from the [`by` CLI](cli-user.md), and the `power` tool of `by mcp` takes `capture` too.

```sh
curl -X POST "$BOARDYARD_URL/api/v1/leases/$LEASE_ID/power" -H "Authorization: Bearer $BOARDYARD_TOKEN" \
  -H 'Content-Type: application/json' -d '{"action":"cycle","capture":15}'
```

The duration counts from the start of the action, so it includes the two seconds without power and the wait for the board to come back: give a cycle on a slot that cuts power 15 s or more to see its application start. The server answers once the capture ends; until then the lease is `busy`, the board takes no other flash, reset or power action (`board_busy_operation`), and bytes sent through the tunnel are dropped.

What the capture holds depends on the slot. On a slot that cuts power, the board's first bytes after the power returns are printed before the server has reopened its port and are lost. To check that the same board came back, the server then reads the chip's MAC with esptool, which resets the board again, so the capture holds a whole boot from that reset on, and its `rst:` line names that reset, not the power-on reset; a board on USB-Serial/JTAG, whose USB serial number is its MAC, is not read, and its capture starts where the reopened port does. On a slot that cannot cut power (`emulated`, every UH720 slot), `cycle` is the reset `by reset` does, and its capture holds the same: on a UART bridge or USB-Serial/JTAG the server sets the reset lines with the board's port open, so the capture starts at the reset with the ROM's first line (output the old firmware printed right before the reset can still precede it, mostly from firmware that prints without a pause, see [session logs](serial-logs-user.md)); on `usb-cdc` the driver resets the board with esptool, and the capture starts when the port reopens. The MAC is read after such a cycle only when the board's USB device left or changed during the reset (firmware that takes over the native USB port, or after the esptool reset), or when the server could not read its USB devices after the reset; a board whose device stayed is the same board, so nothing resets it a second time. `on` on a slot whose power is already on switches nothing, so its capture holds only the boot after the MAC check, or nothing on USB-Serial/JTAG: capture `on` after an `off`, or use `cycle`.

Refused before anything is switched, with `400` `invalid_request`: `off` with `capture` (`off takes no capture: the board does not boot. Capture with on or cycle.`), and `baudSwitchAfter` (`A power action takes no baudSwitchAfter: a power action takes a varying time, so switch on what the board prints instead with baudSwitchPattern.`), since a switch timed from the start of the action would fall while the power is off or the board is being checked. `baudSwitchPattern` works across the power cut. When the action succeeded and only its capture failed, the answer is `502` `operation_failed` with `reason` `capture_failed`, `details.applied: true` and `retryable: false`: read the boot with `GET /api/v1/leases/<id>/log` from the lease's cursor instead of switching the power again. A lease that ends during the window answers `lease_ended`, and a server that stops `interrupted` with `retryable: false`; both carry `details.applied: true` once the action is done.

## Which slots can cut power

The farm finds out by itself whether switching a slot's port off cuts the board's power: hubs say they can switch their ports even when they cannot (the UH720 keeps VBUS on). About a minute after the server starts, it tests one slot of each hub under a free ESP board that runs the idle firmware, preferably one on its chip's own USB: it reads the board's uptime, switches the port off for 2 s, and reads the uptime again. It waits while any board on the hub is leased or being cleaned, since a hub that switches its ports together would cut that board too, and the hub's free boards show `probing` for those few seconds. Identify and the serial preview of a board on that hub wait until the test ends: usually a few seconds, at most about a minute when a board is slow to answer. A hub that says itself that it switches its ports only together is not switched, and gets `not available`. The hub's other slots take the same result. Each slot's result (`power.verdict` in `GET /api/v1/slots`, the boards view and Settings) is one of:

| Verdict | Shown as | Meaning |
|---|---|---|
| `unverified` | `unverified` | Not tested yet: no free board with the idle firmware has been in a slot of this hub, the hub has been busy, or the server cannot reach the hub (uhubctl is not installed, or the server has no access to `/dev/bus/usb`). |
| `none` | `not available` | The port cannot cut power. A power cycle is a reset; `off` and `on` are `capability_missing`. Every slot of the UH720. |
| `per-port` | `per port` | The port cuts power: boards in it get `capabilities.power`. |
| `ganged` | `ganged` | Switching the port off cut other ports too, so the farm does not switch it. |

On a hub that cannot cut power, a board that does not reconnect after its test, for example on a worn USB cable or connector, stays `offline`: check its cable, then unplug the board and plug it in again. The server's log then says `power verification: no more automatic tests on hub <hub>; if <board> stays offline, plug it in again`, and it tests no other board of that hub on its own.

To test a slot again, for example after moving another hub to its place, click **Check again** in Settings, or send `POST /api/v1/slots/<slot>/power/verify` as the owner. The slot needs a free ESP board with the idle firmware in it. The answer is `202` with the slot back at `unverified`; the result follows as a `slot.power` event. A server without uhubctl answers `capability_missing`.
