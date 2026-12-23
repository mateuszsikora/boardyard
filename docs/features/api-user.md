# API

The boardyard server's HTTP API: JSON under `/api/v1`, plus `/api/version` and `/healthz`. The `by` CLI and the MCP server are built on it; you can also call it with any HTTP client. Every route but `/healthz`, `/api/version`, first run and sign-in needs `Authorization: Bearer <token>` (an agent) or the owner's session cookie ([authentication](auth-user.md)).

## What the server answers today

| Request | Answer |
|---|---|
| `GET /healthz` | `{"status":"ok"}` while the server is up. |
| `GET /api/version` | The server version and the client versions it supports, for example `{"server":"0.0.0","apis":["v1"],"clients":{"min":"0.0.0","below":"0.1.0-0"}}`: a client from `min` (inclusive) to `below` (exclusive) works with this server. `farm` names the farm by its key (`{"id": "farm_…", "publicKey": "…"}`); with `?challenge=<43 base64url characters>` it adds `proof`, the farm's signature of the challenge with the host it was reached by ([authentication](auth-user.md#the-farms-id)). |
| `GET /api/v1/first-run`, `POST /api/v1/first-run` | Whether the owner account still has to be created, and creating it on a fresh install ([authentication](auth-user.md#first-run-creating-the-owner-account)). |
| `POST /api/v1/auth/sign-in/email`, `POST /api/v1/auth/sign-out`, `GET /api/v1/auth/get-session` | The owner's sign-in, sign-out and session (Better Auth's routes, [authentication](auth-user.md)); not in the OpenAPI document. |
| `GET /api/v1/tokens`, `POST /api/v1/tokens`, `DELETE /api/v1/tokens/<id>` | The owner's agent tokens: list them, create one (the token and a command that saves it are in that answer only), revoke one, which ends its leases and tickets ([authentication](auth-user.md#agent-tokens)). |
| `DELETE /api/v1/token` | The token of the request revokes itself (`by logout`): `409` `token_in_use` while it holds leases or queued tickets, which `?force=true` ends ([authentication](auth-user.md#a-token-revoking-itself)). Only an agent token; the owner's session gets `403`. |
| `POST /api/v1/device-auth`, `POST /api/v1/device-auth/token` | A sign-in of a client through the browser: start one (a code for the owner and a secret to poll with) and poll it until the owner approves, when the poll creates the token and answers it, or `409` `sign_in_failed` when it cannot, with `reason` `name_taken` or `expiry_passed` ([authentication](auth-user.md#signing-in-a-client-through-the-browser)). Public: they need no credentials and no `Origin`. |
| `POST /api/v1/device-auth/lookup`, `…/approve`, `…/deny` | The owner's side of that sign-in: the request of a code, its approval with the token's name and expiry, and its refusal. The web UI's **Authorize** page sends them. |
| `GET /api/v1/boards` | `{"boards":[…]}`: every board the farm knows, present or not, ordered by ID, with its status, why it cannot be granted now (`unavailableReason`), slot, interfaces, capabilities, tags, holder (the lease on it: its owner, lease ID, mode, deadlines, and `label`, the lease's label or null, which every token sees), queue length, flash health, `cleanup` (what the cleanup after a lease does on it: `full` erases the flash and writes the idle firmware back, `reset` only resets it, so the next user gets the last firmware and flash; null for a generic-serial board, which gets no cleanup; a lease's `board` has it too), and `hardware`: what the last probe read about the chip and flash (model, package, silicon revision, features, crystal, MAC, flash IDs and size, below). |
| `GET /api/v1/boards/<id>` | One board, as in the list, plus `recentLeases`: its last 20 leases, newest first, with owner, mode, start, end and end reason. An unknown ID is `404` `not_found` (`No board <id>.`). |
| `POST /api/v1/leases` | Ask for a board: `201` with a lease or `202` with a ticket. |
| `GET /api/v1/leases`, `GET /api/v1/leases/<id>`, `POST /api/v1/leases/<id>/renew`, `DELETE /api/v1/leases/<id>` | List your token's leases, read, renew and release one. Each lease carries the `session` that requested it, so agent sessions that share a token tell theirs apart ([leases, tickets and the queue](leases-user.md), "Name your agent session"). The owner lists every owner's leases with `GET /api/v1/leases?owner=all`; an agent token gets `403` `forbidden`. |
| `POST /api/v1/leases/<id>/flash`, `POST /api/v1/leases/<id>/reset`, `GET /api/v1/leases/<id>/log` | Flash a leased board, reset it, and read its serial log ([below](#flash-reset-and-the-serial-log)). |
| `WS /api/v1/leases/<id>/tunnel` | Bidirectional RFC2217 serial stream for a board in your lease. See [Serial tunnel](tunnel-user.md). |
| `GET /api/v1/tickets`, `GET /api/v1/tickets/<id>`, `POST /api/v1/tickets/<id>/heartbeat`, `DELETE /api/v1/tickets/<id>` | List your tickets waiting in the queue, read one, keep it in the queue, leave the queue. The owner lists every owner's waiting tickets with `GET /api/v1/tickets?owner=all`; an agent token gets `403` `forbidden`. |
| `GET /api/v1/events`, `WS /api/v1/events` | The farm's events, read after a cursor or pushed live ([below](#events)). |
| `GET /api/v1/openapi.json` | The OpenAPI 3.1 document of every route the server has but Better Auth's; each operation's `x-boardyard-scope` says who may call it. The same document is in the repository as `packages/server/openapi.json`. |
| `GET /api/v1/status` | The owner's view: active leases of every mode and the number of waiting tickets. |
| `POST /api/v1/leases/<id>/force-release` | Ends a lease as the owner (reason `revoked_by_user`). |
| `GET /api/v1/settings`, `PATCH /api/v1/settings` | The lease settings; `PATCH` with for example `{"leaseLimitPerToken": 6}` changes them. Each is a positive whole number up to a maximum: `maxDuration` 604800 s (7 days), `ticketTtl` 3600 s, `leaseLimitPerToken` 100, `starvationTimeout` 86400 s, `longLeaseMaxDuration` 2592000 s (30 days), `longLeaseLimitPerChip` 100; more is `400` `invalid_request`. `longLeaseLimitPerChip` is null by default (no cap on long leases, [leases, tickets and the queue](leases-user.md), "Long leases"), and `{"longLeaseLimitPerChip": null}` removes it. |
| `GET /api/v1/slots` | The owner's view of the hub: every slot of the hubs plugged in now, empty ones included, by hub and port, with its power (`backend`, `verdict`, `state`) and the board in it now (`boardId`, null when empty). |
| `POST /api/v1/slots/<slot>/power/verify` | Test again whether the slot's port cuts power ([power control](power-user.md#which-slots-can-cut-power)). Needs a free ESP board with the idle firmware in the slot (`board_unavailable` otherwise); answers `202` with the slot back at verdict `unverified`, and `slot.power` brings the result. |
| `GET /api/v1/tickets?owner=all`, `POST /api/v1/tickets/<id>/remove` | The owner's queue: every waiting ticket, first in line first, and removing anyone's ticket (it ends `cancelled` by `owner`; a second remove answers `ticket_cancelled` with reason `owner`). |
| `GET /api/v1/leases/<id>/session-log` | The owner's read of any lease's serial log, an ended lease's included, with the query and answer of `GET /api/v1/leases/<id>/log`; it never extends the lease. |
| `WS /api/v1/boards/<id>/preview` | The owner's live, read-only view of what a board prints ([below](#the-serial-preview)). |
| `GET /api/v1/boards/<id>/settings`, `PATCH /api/v1/boards/<id>/settings` | The owner's board settings: tags, note, eFuse protection, don't power off, cleanup, pool exclusion and the LED for identify ([below](#boards-settings-and-holds)). |
| `POST /api/v1/boards/<id>/hold` | The owner's manual hold on a board ([below](#boards-settings-and-holds)). |
| `POST /api/v1/boards/<id>/retry`, `…/rebaseline`, `…/enable`, `…/disable`, `…/clean`, `…/flash-test`, `…/identify` | The owner's board actions: get a board out of `error`, `tainted` or `unreachable`, take it out of the pool or back, clean it by hand (`{"mode":"full"}`, `"reset"` or `"idle"`), test its flash, or make it blink (`{"on":true,"seconds":30}`). See [cleanup and board health](cleanup-user.md#owner-commands). |

How to get, keep and release a board with the lease and ticket routes is in [leases, tickets and the queue](leases-user.md). `status`, `force-release`, `settings`, the board actions, the board settings, the hold, the slots, the queue, `session-log`, the preview, the token routes and the sign-in approval routes are owner operations: over HTTP they need the owner's session (an agent token gets `403` `forbidden`), and [`boardyard admin`](admin-cli-user.md) calls most of them; the web UI calls the board settings and the hold. For power actions see [Power control](power-user.md). `GET /api/v1/openapi.json` always lists what is there.

For example:

```bash
curl -H "Authorization: Bearer $BOARDYARD_TOKEN" http://boardyard.local/api/v1/boards
```

## Flash, reset and the serial log

Each of these routes acts on one board of your lease: pass `board` (a board ID) when the lease holds several, otherwise it is optional. Flash, reset and power actions run one at a time per lease, even on different boards of it; another one meanwhile answers `409` `board_busy_operation`, whose message names what runs and on which board (`A flash of c6-19f7ac is running, and a lease runs one operation at a time.`), and so does a second flash upload while the first is still arriving or being flashed. While one runs, the lease's `state` is `busy`, its idle deadline is paused, and bytes you send through the tunnel are dropped; a purge through the tunnel is still acknowledged ([the serial tunnel](tunnel-user.md#open-a-tunnel)).

Flash a single `.bin` at an offset, and record 10 seconds of the board's output from the reset after it:

```bash
curl -H "Authorization: Bearer $BOARDYARD_TOKEN" -F image=@build/hello_world.bin -F offset=0x10000 -F capture=10 \
  http://boardyard.local/api/v1/leases/<id>/flash
```

Or flash an ESP-IDF build directory: one `files` part per file, named by its path inside the build directory, `flasher_args.json` among them, which says what goes where:

```bash
cd build && curl -H "Authorization: Bearer $BOARDYARD_TOKEN" -F files=@flasher_args.json\;filename=flasher_args.json \
  -F files=@bootloader/bootloader.bin\;filename=bootloader/bootloader.bin \
  -F files=@partition_table/partition-table.bin\;filename=partition_table/partition-table.bin \
  -F files=@hello_world.bin\;filename=hello_world.bin \
  http://boardyard.local/api/v1/leases/<id>/flash
```

The answer lists the regions written, each with its `offset`, `size` and `sha256` (the SHA-256 of the bytes written there, in lowercase hex), `verified: true`, `logCursor` (the log position at the reset into the new firmware), `capture` and `warning`. The upload may be 16 MiB of image plus 64 KiB of form framing; a larger one answers `413` `payload_too_large` as soon as the server sees it. File names that are absolute or contain `..`, in the form or in `flasher_args.json`, answer `400` `invalid_request`, and so does an image built for another chip than the board's ([what is checked](boards-user.md#esp-flash-images)). If esptool fails, the answer is `502` `flash_failed` with esptool's error in the message, and the lease stays active. If the image was written but the reset after it failed, the answer is `502` `operation_failed` with `reason` `reset_failed`, `details.written: true` and `retryable: false`: reset the board, there is no need to flash again. A board on USB-Serial/JTAG whose earlier firmware took the USB port without the host noticing gets its USB device reset by the server, and the flash or reset runs again on the interface that comes back, which can add about 15 s. When the new firmware itself does that at the end of a flash or a reset, the answer is the usual one, but the farm needs about 6.5 s to bring the port back, so ask for a capture of 10 s or more to see the firmware's output; the log then has an `interface_changed` marker, and a write or a reset that ran twice can have two `reset` markers, the first of them for the try that did not reach the chip.

`warning` is null, or says what went wrong without failing the flash or reset. Today that is only one thing: the board's USB device left after the reset and had not come back 5 s after it, or by the end of the capture when that is later, for example `The image is written and verified, but the board's USB device /dev/ttyACM0 left after the reset and has not come back within 5 s: the board may have been unplugged, its hub reset or its power cut, or its firmware took over the USB port.` (a reset's warning begins with `The board's USB device`). The log has an `interface_changed … disconnected` marker where it left. Only what happens before the answer counts: without a capture, the check runs right after the reset, so firmware that takes the USB port while it starts (0.7 s after the reset on an ESP32-C6 on the farm) leaves after the answer and gets no warning; ask for a capture to cover the firmware's start. A board on USB-Serial/JTAG whose firmware has its own USB stack leaves the bus once it restarts and comes back as another device, so the farm counts a reset there as done once the device leaves, and only this warning tells a board that came back from one that did not ([the decision](../decisions/boards.md#a-flash-or-reset-on-usb-serialjtag-resets-the-chip-with-the-lines-on-the-open-port-too)). When the board has no interface back 10 s after it left, its lease ends with `board_removed` (a manual hold excepted), so a flash or reset with a capture of 10 s or more on a board that stays away answers `410` `lease_ended` with that reason instead of the warning. The operation's `lease.operation.finished` event carries the same `warning` and has the level `warning`.

Reset a board, normally or into its ROM bootloader (download mode), where esptool can connect to it through the tunnel without resetting it again:

```bash
curl -H "Authorization: Bearer $BOARDYARD_TOKEN" -H 'content-type: application/json' -d '{"mode":"bootloader"}' \
  http://boardyard.local/api/v1/leases/<id>/reset
```

Both take the capture options, and so does a power action `on` or `cycle`, without `baudSwitchAfter` ([power control](power-user.md#capture-the-boot-after-a-power-cycle)): `capture` (seconds, 1 to 600), `format` (`lines` or `raw`), `bootBaud` (115200 by default), and to change the rate when the application starts, `appBaud` with `baudSwitchAfter` (seconds) or `baudSwitchPattern` (text in the output). For example `-F capture=10 -F appBaud=921600 -F baudSwitchPattern='entry 0x'` records the bootloader at 115200 and the application at 921600. The port stays at the rate the capture ended at. A capture returns at most 1 MiB of log (about 11 s of continuous output at 921600); a longer one has `capture.log.truncated: true`, and you read the rest with `GET /api/v1/leases/<id>/log?since=<capture.log.cursor>`.

Read the serial log of a board of your lease: `GET /api/v1/leases/<id>/log?format=lines&since=<cursor>` returns the lines after a cursor (a `logCursor` from a lease, a flash, a reset, a power action or an earlier read), each with its time; `since` also takes a time such as `2026-11-27T10:00:00Z`, and without it the log starts at the beginning. `tail=<n>` instead of `since` returns the last n lines the board printed, as far as `limit` allows; `omitted: true` then means `limit` left out older ones. `format=raw` returns the board's bytes in base64. Continue from the `cursor` of the answer; `truncated: true` means `limit` (bytes, 1 MiB at most) cut it short. More in [serial session logs](serial-logs-user.md).

## Boards, settings and holds

A board's `hardware`, in `GET /api/v1/boards` and in the `board` of every lease item, says which silicon it is, so a test result can name it. For an ESP32-C6 DevKit:

```json
{"description":"ESP32-C6FH4 (QFN32) (revision v0.2)","model":"ESP32-C6FH4","package":"QFN32","revision":"v0.2","features":["Wi-Fi 6","BT 5 (LE)","IEEE802.15.4","Single Core + LP Core","160MHz","Embedded Flash 4MB"],"crystal":"40MHz","usbMode":"USB-Serial/JTAG","mac":"40:4c:ca:5a:7b:2c","eui64":"40:4c:ca:ff:fe:5a:7b:2c","flash":{"manufacturer":"46","device":"4016","size":4194304,"type":null,"voltage":null},"esptool":"5.7.0","probedAt":"2026-12-08T10:00:00.000Z"}
```

Each field is what esptool's `flash-id` printed, null (`features` empty) when it printed nothing for it; `flash.manufacturer` and `flash.device` are the JEDEC IDs in hex. `probedAt` is when the server stored the probe's result, moments after it ran: the farm probes a board when it first sees it, in the cleanup after every lease, and every 10 minutes while a board the healthcheck probes (the `reset` cleanup setting, or a chip without idle firmware) is free. `hardware` is null for a generic-serial board and for a board no probe has read yet ([boards](boards-user.md#boards)).

`GET /api/v1/boards/<id>/settings` answers a board's settings:

```json
{"boardId":"c6-a1b2c3","scope":"fingerprint","tags":["psram"],"note":null,"efuseProtection":true,"keepPowered":false,"cleanup":"full","excluded":false,"led":"auto","autoLedPins":[8],"updatedAt":"2026-12-04T10:00:00.000Z"}
```

`scope` is `slot` for a board whose fingerprint is bound to its slot, and `autoLedPins` lists the GPIOs `led=auto` drives on the board's chip (none for a board without the idle firmware). `PATCH` takes the fields to change and answers the settings after the change, for example `{"tags":["psram","bme280@i2c"],"led":"gpio:2"}`; `tags` replaces the whole list, and `"note": null` or `""` removes the note. A tag listed twice, an unknown field or a value of the wrong form is `400` `invalid_request`, and so is an LED pin that would hang the idle firmware or cut the board's link, with `details.field` `led`, for example `led=gpio:7 is refused: GPIO7 is a flash pin on esp32: driving it would hang the idle firmware.` A change of `efuseProtection` while a lease other than a hold holds the board, or before the cleanup after a lease has run, is `409` `board_unavailable`. What each setting does is in [board settings](boards-user.md#board-settings). A change is sent as a `board.settings` event.

`POST /api/v1/boards/<id>/hold` puts the owner's manual hold on a board, with an optional body `{"note": "on my desk", "forceRelease": false}`, and answers the hold: a lease of the owner with `mode` `hold` and no `idleExpiresAt` or `hardExpiresAt`. It is released with `DELETE /api/v1/leases/<lease id>`, by the owner only. A board an agent leases is refused (`409` `board_unavailable`, `Board <id> is leased by token <name>.`) unless `forceRelease` is `true`, which ends that lease with `revoked_by_user` (detail `hold`) and gives the board to the hold at once. A board the owner already holds answers its hold; a `note` in that repeat replaces the hold's note (`""` removes it), and without one the note stays. The hold's `note` is in the answer and in the board's `holder`; changing it sends no event. When the lease the hold takes over holds other boards too, it ends on them as well. How a hold behaves is in [leases](leases-user.md), "Hold a board for yourself".

## Events

The server records what happens on the farm as events: `ticket.queued` (a lease request joined the queue), `ticket.granted`, `ticket.expired`, `ticket.cancelled`, `ticket.ended`, `lease.renewed`, `lease.ended`, `board.added` (a board was plugged in or came back), `board.removed` (it was unplugged), `board.status`, `board.settings` (the owner changed a board's settings, or a self-test added the `psram` tag; `data` holds the board's `tags`, `note`, `efuseWritable` and `cleanup` (as `cleanup` in `GET /api/v1/boards`: `full`, `reset`, or null for a generic-serial board; an event stored before the field existed lacks it, which says nothing about the cleanup; a change of a setting the event does not carry, such as the LED, don't power off, or the cleanup of a generic-serial board, sends it too, with nothing in it changed), the rest is `GET /api/v1/boards/<id>/settings`, for the owner), `board.interface_changed` (a board's USB interfaces changed, for example when firmware on native USB re-enumerates with another ID), `board.flash_health` (a write that did not verify, a self-test warning, a wear warning, or worn-out flash; [the cleanup user document](cleanup-user.md#flash-health)), and `server.clock_unsynchronized` (the clock of the Raspberry Pi did not synchronize within 15 minutes of a server start, so the times the server shows and stores may lag, and so may the deadlines of leases from before a power loss; `data.message` says which; [leases](leases-user.md), "When the server restarts"), `server.host_health` (the data partition or the Raspberry Pi's temperature reached the owner's threshold), `server.new_version` (a newer boardyard was released), `slot.power` (a slot's power verdict changed: `data.slotId` and `data.power`; [power control](power-user.md#which-slots-can-cut-power)) and `notification.read` (the owner read one or all notifications; `data.unread` is how many are left) so far. Each is a JSON object with `id`, `type`, `at`, `level` (`info`, `warning` or `error`) and `data`, for example:

```json
{"id":"42","type":"ticket.granted","at":"2026-11-27T10:00:05.000Z","level":"info","data":{"ticketId":"ticket_0XjZ…","leaseId":"lease_Hq2n…"}}
```

A token sees the events of its own leases and tickets, and the events that name no lease or ticket (a board added, removed, or its status; `board.interface_changed` of a leased board names the lease, so only its owner sees it); the owner sees every event. In M1 every HTTP client is the owner-scoped development token, so it sees every event.

- `GET /api/v1/events` returns `{"events":[…],"cursor":"…"}`: up to `limit` events (1 to 1000, 100 by default), oldest first, after `since` if you pass it, and if you do not, from the oldest event the server still keeps in full, at most 30 days back. With `newest=true` instead of `since` it returns the newest `limit` events, still oldest first. Pass `cursor` as `since` next time to continue; when nothing new happened, `cursor` stays the same. `cursor` is null only while the farm has no events at all. Events are kept 30 days: a `since` older than that, or one this server never gave, answers `410` `cursor_expired` (`Event <since> is no longer kept (events are kept 30 days), or it is not from this server.`); read again without `since` and continue from the answer's `cursor`.
- `WS /api/v1/events` (a WebSocket on the same path) sends each new event as one text frame, from the moment it connects; it sends nothing for the past and ignores what you send. To miss nothing across a reconnect, connect first, then read `GET /api/v1/events?since=<last id you have>`, and skip events whose `id` you already have. The server closes the socket with code `1001` (`The server is shutting down.`) when it stops, and with `1013` (`Too many unread events; reconnect and read the gap with GET /api/v1/events?since=.`) when more than 1 MiB of events waits unread.

For example, with [websocat](https://github.com/vi/websocat):

```bash
websocat -H "Authorization: Bearer $BOARDYARD_TOKEN" ws://boardyard.local/api/v1/events
```

The stream closes with code `4401` when the token expires (or, from plan U23, is revoked), or the owner's session that opened it ends.

## The serial preview

`WS /api/v1/boards/<id>/preview` is what the web UI's serial preview reads: the owner's session opens it, an agent token gets `403` `forbidden`, and an unknown board `404` `not_found`. Each text frame is JSON. `{"type":"source","source":"lease","reason":null}` says where the bytes come from now: `lease` (the board is leased; you see what its tunnel and session log get), `console` (no lease holds the board, so the server reads its port itself, for example the idle firmware's heartbeat), or `none` with a `reason`: `absent` (not plugged in), `unreachable`, `powered_off`, `busy` (being cleaned, probed or checked; the preview goes on by itself afterwards), `simulated` (a simulated board's simulator runs only during a lease) or `blinking` (the board blinks for identify, and opening its port could stop the blink). `{"type":"data","at":"2026-12-03T10:00:00.123Z","text":"I (31) boot: ESP-IDF v5.5\n"}` carries what the board printed, with the time the Raspberry Pi read it.

The preview sends nothing to the board, whatever you send on the socket, and does not extend the lease. It closes with `1001` when the server stops, `1013` when you read too slowly, and `4401` when the session ends.

## Errors

Every error answer has the same body, with an HTTP status that fits the code:

```json
{"error":{"code":"not_found","message":"No route GET /api/v1/nope.","retryable":false,"hint":"GET /api/v1/openapi.json lists every route of this server."}}
```

`code` says what went wrong, `message` explains it, `retryable` says whether sending the same request again later may help, and `hint` says what to do. Some errors add `reason` (for `lease_ended`, why the lease ended) and `details`. A request that does not match its schema is `invalid_request` (400), with each problem in `details.issues` as `{"path": [...], "message": "..."}`, for example for `PATCH /api/v1/settings` with `{"ticketTtl": 0}`:

```json
{"error":{"code":"invalid_request","message":"ticketTtl: Too small: expected number to be >0","retryable":false,"hint":"Fix what the message names and send the request again.","details":{"target":"json","issues":[{"path":["ticketTtl"],"message":"Too small: expected number to be >0"}]}}}
```

A route that takes a body needs it as JSON with `content-type: application/json`; without the header, or with another type, the answer is `invalid_request` with `The request needs a JSON body, sent with content-type: application/json.` (`curl` needs `-H 'content-type: application/json'` with `-d`).

The table of every code, with its HTTP status and its `by` exit code, is in [the API technical document](api-technical.md#failure-modes).

## Notifications

The owner's notifications are the events the owner should see: a board in `error`, `tainted` or `unreachable`, flash health warnings, a lease its board ended (or a long lease that expired), and the `server.*` events above. They are for the owner only; a token gets `403`.

- `GET /api/v1/notifications?limit=50` returns `{"notifications":[…],"total":3,"unread":2}`, newest first. Each has `id`, `type`, `level`, `text` (e.g. `c6-a1b2c3: tainted, eFuse changed after a lease`), `at` and `lastAt`, `count` (the same event for the same board or the host within an hour of the last one, while unread, counts on one notification), `read`, `boardId`, `leaseId` and `url` (a new release's page).
- `POST /api/v1/notifications/<id>/read` marks one read and returns it; `POST /api/v1/notifications/read-all` marks all of them read and returns `{"marked":2,"unread":0}`.
- `GET /api/v1/settings/host` returns the host settings, `diskUsagePercent` (90), `temperatureCelsius` (80) and `versionCheck` (true), with the disk use and temperature now and the newest release the version check found; `PATCH /api/v1/settings/host` with e.g. `{"diskUsagePercent":85,"versionCheck":false}` changes them (thresholds 50 to 99 % and 40 to 100 °C).

## Session log storage

An owner can read `GET /api/v1/settings/logs` to see the bytes used by session logs (`totalBytes`), bytes available on the data volume (`freeBytes`), and the current limits. Send `PATCH /api/v1/settings/logs` with `{"maxAgeDays":14,"maxBytes":1000000000}` to change them. Any field can be omitted; all take positive whole numbers. Changes apply on the next sweep. `longLeaseMaxBytes` (1000000000 by default) is the cap of one board's log in a long lease ([the serial logs](serial-logs-user.md)), read whenever one of its segments closes.

## Backup

The owner exports the farm with `GET /api/v1/backup` and imports a backup file with `POST /api/v1/backup/preview` (what would change, nothing written) and `POST /api/v1/backup/import`; on an install without an account, `POST /api/v1/first-run/restore/preview` and `POST /api/v1/first-run/restore` restore a file in place of creating the account. Agent tokens are refused on all but the two first-run routes, which need no credentials and are refused once the account exists. What the file holds and what an import changes are in [the backup document](backup-user.md).

## See also

- [API contract: technical](api-technical.md)
- [Admin CLI](admin-cli-user.md)
- [Server](server-user.md)

## Simulated boards

Owners can define, list and remove simulated boards at `/api/v1/sim-boards`. See [simulated boards](sim-boards-user.md).

When a simulator is excluded from a chip-only request, its family mismatch reports `wanted: "physical"`. This diagnostic describes the default selection policy. Use `family: "sim"` to request simulation.
