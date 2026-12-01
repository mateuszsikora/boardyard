# Admin CLI

`boardyard admin` is the farm owner's command line on the machine the server runs on. It talks to the running server, so what it changes takes effect at once, without a restart. Use it to see what runs on the farm before an update, to end a lease, and to change the lease settings.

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
maxDuration         7200
ticketTtl           60
leaseLimitPerToken  4
```

| Name | Default | Meaning |
|---|---|---|
| `maxDuration` | `7200` | Seconds a normal lease may last from its grant, however active. Applies to leases granted after the change. |
| `ticketTtl` | `60` | Seconds a waiting ticket survives without a heartbeat. A ticket's next heartbeat uses the new value; until then, its deadline from the old value stands. |
| `leaseLimitPerToken` | `4` | Leases plus waiting tickets one token may hold at once; a lease of several boards counts once, and holds do not count. In M1 every agent shares the token `development` ([authentication](auth-user.md#what-every-client-can-do-in-open-mode)), so this is the limit of the whole farm's agents together. |

A value must be a positive whole number. The settings are stored in the database in the data directory, so they survive restarts and updates.

## Exit codes and errors

| Exit | When |
|---|---|
| 0 | The command did what it was asked. |
| 1 | The server is not running or cannot be reached, permission was denied, or the server refused for another reason (for example `No lease <id>.`). |
| 2 | Unknown command, option or setting, or a value that is not a positive whole number. |
| 5 | The lease had already ended, other than by the owner. |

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
