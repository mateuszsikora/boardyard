# Power control

To reboot a leased ESP board, send a power cycle to its lease.

```sh
curl -X POST "$BOARDYARD_URL/api/v1/leases/$LEASE_ID/power" -H "Authorization: Bearer $BOARDYARD_TOKEN" \
  -H 'Content-Type: application/json' -d '{"action":"cycle"}'
```

Include the board ID in the JSON field `board` for a multi-board lease. The response includes `boardId`, `action`, `operationId`, and the session `logCursor` from before the action. On the UH720, `emulated: true` means the driver reset the board through its serial interface. The slot reports power state `unknown`. Requests for `off` or `on` return `capability_missing`.

A board with `capabilities.power` supports `off`, `on`, and `cycle`. A cycle cuts power for two seconds. The tunnel stays connected but drops writes during the cycle. When the same board returns, the lease becomes active and emits `lease.power_restored`. A different fingerprint ends the lease with `board_replaced`. A board that fails to return within 30 seconds ends it with `board_error`.

An explicit `off` keeps the lease and its idle timer running. Send `on` to resume. If the lease expires first, the server restores power to the slot.


If a reset through the tunnel already owns the board, the power request returns `board_busy_operation` and the lease stays active. On a board with multiple USB connections, `on` restores the slot selected by `off` even if another interface has become preferred. After a server restart during a cycle, the server checks the board in the original slot before resuming the lease.


On a two-cable board, `slot` shows the preferred serial connection. While one port is switched off, the board’s `power` state and power capabilities still describe that powered-off port. If firmware returns through USB CDC under a new device name, the server verifies the chip before resuming the tunnel.

## Which slots can cut power

The farm finds out by itself whether switching a slot's port off cuts the board's power: hubs say they can switch their ports even when they cannot (the UH720 keeps VBUS on). About a minute after the server starts, it tests one slot of each hub under a free ESP board that runs the idle firmware, preferably one on its chip's own USB: it reads the board's uptime, switches the port off for 2 s, and reads the uptime again. It waits while any board on the hub is leased or being cleaned, since a hub that switches its ports together would cut that board too, and the hub's free boards show `probing` for those few seconds. Identify and the serial preview of a board on that hub wait until the test ends: usually a few seconds, at most about a minute when a board is slow to answer. A hub that says itself that it switches its ports only together is not switched, and gets `not available`. The hub's other slots take the same result. Each slot's result (`power.verdict` in `GET /api/v1/slots`, the boards view and Settings) is one of:

| Verdict | Shown as | Meaning |
|---|---|---|
| `unverified` | `unverified` | Not tested yet: no free board with the idle firmware has been in a slot of this hub, the hub has been busy, or the server cannot reach the hub (uhubctl is not installed, or the server has no access to `/dev/bus/usb`). |
| `none` | `not available` | The port cannot cut power. A power cycle is a reset; `off` and `on` are `capability_missing`. Every slot of the UH720. |
| `per-port` | `per port` | The port cuts power: boards in it get `capabilities.power`. |
| `ganged` | `ganged` | Switching the port off cut other ports too, so the farm does not switch it. |

On a hub that cannot cut power, a board whose USB bridge needs a power cut to reconnect can stay `offline` after its test: unplug it and plug it in again. The server's log then says `power verification: no more automatic tests on hub <hub>; if <board> stays offline, plug it in again`, and it tests no other board of that hub on its own. On this project's farm that was a faulty USB cable: an ESP32 on a CH340 that stayed away came back at once after the same test on a good one.

To test a slot again, for example after moving another hub to its place, click **Check again** in Settings, or send `POST /api/v1/slots/<slot>/power/verify` as the owner. The slot needs a free ESP board with the idle firmware in it. The answer is `202` with the slot back at `unverified`; the result follows as a `slot.power` event. A server without uhubctl answers `capability_missing`.
