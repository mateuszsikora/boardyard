# Admin CLI

`boardyard admin` is the farm owner's command line on the machine the server runs on. It talks to the running server, so what it changes takes effect at once, without a restart. Use it to see what runs on the farm before an update, to end a lease, to change the lease settings, and to reset the owner's password.

## Running it

Run it on the machine the server runs on, as the user the server runs as, with the same `BOARDYARD_DATA_DIR` (default `/data`), for example from a working copy:

```bash
BOARDYARD_DATA_DIR=./data node packages/server/src/main.ts admin status
```

`boardyard admin --help` lists the commands. Every command takes `--json`, which prints the server's JSON answer instead of text.

## Checking what runs before an update

```bash
boardyard admin status
```

lists every active lease, whatever its mode (normal, long, and the owner's holds), and how many tickets wait in the queue:

```text
boardyard 0.0.0: 2 active leases (1 normal, 0 long, 1 hold), 1 ticket waiting.

LEASE                   MODE    STATE   OWNER              BOARDS     SINCE                     ENDS
lease_3mQ0b1n2Xc4dEf5g  normal  active  token development  c6-a1b2c3  2026-11-27T10:00:00.000Z  idle 2026-11-27T10:05:00.000Z, max 2026-11-27T12:00:00.000Z
lease_Zy9xW8vU7tS6rQ5p  hold    active  owner owner        s3-0f9e8d  2026-11-26T08:00:00.000Z  never
```

`ENDS` is when the lease ends on its own: the idle deadline and `maxDuration` for a normal lease, `until` for a long one, `never` for a hold. Leases are kept in the database and come back when the server starts again, so a restart for an update does not end them; agents lose their connections while the server is down. With nothing running the answer is one line, for example `boardyard 0.0.0: 0 active leases (0 normal, 0 long, 0 hold), 0 tickets waiting.`

## Ending a lease

```bash
boardyard admin lease release <lease id>
```

ends any lease, whoever holds it, with the end reason `revoked_by_user`, and prints `Lease <lease id> ended (revoked_by_user); cleanup starts on <board IDs>.` The agent's next call on the lease gets `lease_ended` with that reason, and its boards are cleaned before anyone else gets them. Running it again on the same lease succeeds and prints `Lease <lease id> had already been ended by the owner (revoked_by_user).` (with `--json`: `{"id": "<lease id>", "alreadyEnded": true, "ended": {"reason": "revoked_by_user"}}`), so a command repeated after a lost answer is not an error. A lease that ended another way (released by its agent, expired, its board removed) is refused with exit code 5, for example:

```text
boardyard admin: Lease lease_3mQ0b1n2Xc4dEf5g has already ended (released). (lease_ended)
hint: A lease never comes back; request a new one. reason says why it ended.
```

## Changing the lease settings

```bash
boardyard admin settings
boardyard admin settings set <name> <value>
```

shows the settings, or changes one and shows them all:

```text
maxDuration            7200
ticketTtl              60
leaseLimitPerToken     16
starvationTimeout      300
longLeaseMaxDuration   604800
longLeaseLimitPerChip  none
```

| Name | Default | Meaning |
|---|---|---|
| `maxDuration` | `7200` | Seconds a normal lease may last from its grant, however active. Applies to leases granted after the change. |
| `ticketTtl` | `60` | Seconds a waiting ticket survives without a heartbeat. A ticket's next heartbeat uses the new value; until then, its deadline from the old value stands. |
| `leaseLimitPerToken` | `16` (4 up to 0.6.1; a value you saved stays) | Leases plus waiting tickets one token may hold at once, all agent sessions that share the token together; a lease of several boards counts once, and holds do not count. Each agent token has its own count ([authentication](auth-user.md#agent-tokens)); the owner's session has no limit. |
| `starvationTimeout` | `300` | Seconds a ticket for several boards waits before free boards it can use are reserved for it, so requests for one board stop overtaking it ([leases, tickets and the queue](leases-user.md), "Several boards in one lease"). Applies to tickets created after the change, and to waiting ones after a restart. |
| `longLeaseMaxDuration` | `604800` | Seconds after its grant that a long lease's `until` may be at most, extensions included ([leases, tickets and the queue](leases-user.md), "Long leases"). At most 2592000 (30 days). |
| `longLeaseLimitPerChip` | `none` | Most boards of one chip that long leases may hold at once; a long request over it is refused with `long_lease_limit` instead of waiting. `none` removes the cap. |

A value must be a positive whole number, or `none` for `longLeaseLimitPerChip`. The settings are stored in the database in the data directory, so they survive restarts and updates.

## Getting a board back into the pool

```bash
boardyard admin board retry <board id>
boardyard admin board rebaseline <board id>
boardyard admin board clean <board id> [--mode full|reset|idle]
boardyard admin board flash-test <board id>
boardyard admin board disable <board id>
boardyard admin board enable <board id>
boardyard admin board identify <board id> [--off] [--seconds N]
```

`retry` probes a board in `error` or `unreachable` again and cleans it; `rebaseline` accepts a `tainted` board's eFuses as they are now and cleans it; `clean` runs a cleanup by hand; `flash-test` runs the deep flash test and waits for it; `disable` and `enable` take a board out of the pool and put it back; `identify` blinks a free board's LED. What each does, and when a board needs it, is in [the cleanup user document](cleanup-user.md#owner-commands). They print, for example:

```text
Board c6-a1b2c3 is cleaning: probing and cleanup started.
Board c6-a1b2c3 is cleaning: new eFuse baseline and cleanup started.
Board c6-a1b2c3 is cleaning: cleanup started.
Board c6-a1b2c3 passed the deep flash test over 651264 bytes; it is free.
Board c6-a1b2c3 is excluded from the pool (disabled).
Board c6-a1b2c3 is in the pool (free).
Board c6-a1b2c3 is blinking (led=auto) in slot 1-2.1:3.
Board c6-a1b2c3 stopped blinking.
```

A failed deep test prints `Board <board id> failed the deep flash test: its flash looks worn out, and it is error.` and exits 6. A board the command cannot act on now is refused with exit 6, for example `boardyard admin: Board c6-a1b2c3 is leased: it is busy. (board_unavailable)` with the hint `Try again once the lease or the running cleanup has ended.`

## Resetting the owner's password

There is no password reset by email. On the machine the server runs on:

```bash
docker exec -it boardyard boardyard admin reset-password
```

It asks for the new password twice, without showing it (8 to 128 characters; Ctrl-C or Ctrl-D cancels), sets it, and signs out every browser session; their open event streams close at once:

```text
New password:
Repeat it:
Set a new password for me@example.com; 1 session signed out.
```

Without a terminal it reads the password from the first line of stdin, once, for example `printf '%s\n' "$NEW" | docker exec -i boardyard boardyard admin reset-password`. It works while the server is stopped too: it then changes the database in the data directory directly and adds `No server was running, so the database was changed directly.` Agent tokens keep working either way.

A password that is too short or too long is refused with `boardyard admin: The password must be 8 to 128 characters long. (invalid_request)` and exit 2; two entries that differ with `The two passwords differ; nothing was changed.` and exit 2. Before the account exists the command answers `boardyard admin: No owner account exists yet. (not_found)` with the hint to create it with `POST /api/v1/first-run`, and exits 1.

## Exit codes and errors

| Exit | When |
|---|---|
| 0 | The command did what it was asked. |
| 1 | The server is not running or cannot be reached, permission was denied, or the server refused for another reason (for example `No lease <id>.`). |
| 2 | Unknown command, option or setting, a value that is not a positive whole number, `--seconds` outside 1 to 600, a `--mode` other than `full`, `reset` and `idle`, or a password `reset-password` refuses. |
| 5 | The lease had already ended, other than by the owner. |
| 6 | The board cannot do it now (`board_unavailable`, `operation_failed`), or failed the deep flash test. |

Messages go to stderr, start with `boardyard admin:`, and may be followed by a `hint:` line. With `--json`, an error is printed on stdout instead, as the API's error body (`{"error": {"code": …, "message": …, "hint": …}}`), with the same exit code. While the server is still starting (migrating its database), commands get `boardyard admin: The server is still starting; try again in a moment. (internal_error)` and exit 1. When no server runs on the data directory:

```text
boardyard admin: No boardyard server answers on /data/admin.sock (ENOENT).
hint: Admin commands go through the running server; start it, and check BOARDYARD_DATA_DIR.
```

As a user other than the server's: `boardyard admin: Permission denied on /data/admin.sock.` with the hint `Run boardyard admin as the user the server runs as (root in the container).`

## See also

- [Admin CLI: technical](admin-cli-technical.md)
- [Server: configuration](server-user.md)

## Simulated boards

Use `boardyard admin sim list`, `sim add <chip> <mac> <image>` or `sim remove <board id>`. The image is a filename under the server’s `sim-images/` directory. See [simulated boards](sim-boards-user.md).
