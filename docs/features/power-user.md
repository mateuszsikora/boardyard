# Power control

To reboot a leased ESP board on the UH720, send a power cycle to its lease.

```sh
curl -X POST "$BOARDYARD_URL/api/v1/leases/$LEASE_ID/power" -H "Authorization: Bearer $BOARDYARD_TOKEN" \
  -H 'Content-Type: application/json' -d '{"action":"cycle"}'
```

Include the board ID in the JSON field `board` for a multi-board lease. The response includes `boardId`, `action`, `operationId`, and the session `logCursor` from before the action. On the UH720, `emulated: true` means the driver reset the board through its serial interface. The slot reports power state `unknown`. Requests for `off` or `on` return `capability_missing`.

A board with `capabilities.power` supports `off`, `on`, and `cycle`. A cycle cuts power for two seconds. The tunnel stays connected but drops writes during the cycle. When the same board returns, the lease becomes active and emits `lease.power_restored`. A different fingerprint ends the lease with `board_replaced`. A board that fails to return within 30 seconds ends it with `board_error`.

An explicit `off` keeps the lease and its idle timer running. Send `on` to resume. If the lease expires first, the server restores power to the slot.


If a reset through the tunnel already owns the board, the power request returns `board_busy_operation` and the lease stays active. On a board with multiple USB connections, `on` restores the slot selected by `off` even if another interface has become preferred. After a server restart during a cycle, the server checks the board in the original slot before resuming the lease.


On a two-cable board, `slot` shows the preferred serial connection. While one port is switched off, the board’s `power` state and power capabilities still describe that powered-off port. If firmware returns through USB CDC under a new device name, the server verifies the chip before resuming the tunnel.
