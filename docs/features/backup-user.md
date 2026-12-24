# Backup

A backup is one JSON file with what a farm cannot rebuild by itself: the lease, log and host settings, each board's tags and settings, each board's odometer (the counters of [flash health](cleanup-user.md)), the power test result of each slot, the agent tokens and the owner account. Moving that file to a new install gives a farm whose account, password and tokens work as before. Serial logs and lease history are not in it: a full backup of everything is a copy of the server's `/data` volume ([the install guide](../guides/install.md)).

The file holds the hashes of the agent tokens and of the owner's password, never the tokens or the password themselves, so they keep working after an import. Anyone with the file can still try passwords against the hash offline, and can put the tokens on a farm of their own: keep it as private as the tokens.

## Exporting

In the web UI, open **Settings** and press **Export** in the **Backup** section. The browser saves `boardyard-backup-<date>T<time>.json`, the time of the export in UTC, for example `boardyard-backup-2026-12-04T09-30-00.json`.

Over the API, `GET /api/v1/backup` with the owner's session answers the same file. Agent tokens are refused (`forbidden`).

What the file holds:

| Part | What |
|---|---|
| Settings | The lease settings in force (longest lease, ticket without a heartbeat, leases and tickets per token, multi-board ticket starvation, longest long lease, the long-lease cap per chip), the session log limits (age, total size, and the cap of a long lease's log), and the host health settings (the disk and temperature thresholds and the daily version check). |
| Boards | Every board but [simulated boards](sim-boards-user.md): its ID, chip and fingerprint, so a new install knows it when it is plugged in; its tags, note, cleanup mode, eFuse protection, LED, keep-powered setting and whether it is excluded from the pool; its odometer and the results of its last verify, self-test and deep flash test. |
| Slots | Every slot the farm has recorded, with its hub and its power backend and verdict. A slot the farm has not tested yet carries nothing an import writes ([power control](power-user.md#which-slots-can-cut-power)). |
| Tokens | Every agent token: its name, the start of the token (`by_` and three more characters), its expiry, when it was created and last used, and the hash of the token. |
| Account | The owner's email, name and password hash. |

## Restoring a new install

On an install with no account yet, the setup screen offers **Restore from a backup** below the account form (`Moving a farm? Restore from a backup instead.`).

1. Choose the backup file. The screen shows what the restore will write, one row per item: the account, each setting that differs from the defaults, each board, slot and token. Nothing is written yet.
2. Press **Restore**, or **Cancel** to choose another file. **Create a new account instead** goes back to the account form.
3. The browser goes to the sign-in screen with `Backup restored.` and `Sign in as <email>.`. Sign in with the account's email and the password it had on the old farm.

The tokens of the backup work at once: an agent whose `~/.config/boardyard/config.toml` names the new server keeps its token. Boards appear as they are plugged in: a board the new install has not seen yet waits `offline` with its settings and odometer, and when it is plugged in it is cleaned before its first lease, like any new board.

## Importing into a running farm

**Settings**, **Backup**, **Import** merges a backup into the farm you are signed in to:

1. Choose the backup file. The preview lists every change it would make, and every item it leaves out, with the reason.
2. Press **Import**, or **Cancel**. When nothing would change, the preview says `Nothing to change` and there is no **Import** button.
3. After the import, **Last import** lists what it changed.

What an import does:

- The lease, log and host settings take the backup's values. A backup also holds the settings the owner never changed, with the defaults of the version that wrote it, and a restore on a new install takes them too: one exported by 0.6.1 or earlier with the default lease limit sets `leaseLimitPerToken` to 4, where the default is now 16. Raise it afterwards under **Settings**, **Lease defaults**, **Leases and tickets per token**.
- A board the farm knows (by its fingerprint) takes the backup's settings; its odometer keeps, for each counter, the higher of the two counts, and the newest of each test result. A board the farm does not know is added `offline`, as on a restore.
- A board's settings change as they would on its **Settings** ([boards](boards-user.md)), with the same two exceptions, each left out with a row of its own while the rest is imported: the eFuse protection of a board under an agent's lease, or whose cleanup after a lease is still due (for example unplugged before it ran), stays as it is (import the file again once the board has been cleaned); and an LED pin the board's chip refuses stays as it is.
- A board known only by the slot it sits in (a generic-serial board without a unique USB serial number) is left out when this farm has no hub at that slot's place: plugged in here, it is a new board.
- A board excluded from the pool in the backup is taken out of the pool here too, and one that is not is put back, as **Disable** and **Enable** on the board do; a leased board keeps its lease and leaves the pool when the lease ends.
- A slot's power result is taken when it is newer than the farm's own.
- A token is added unless the farm has a token with the same name; an expired token is left out.
- The farm keeps its own account, its leases, its tickets and its tokens. A lease that is active stays exactly as it was, even on a board whose settings the import changes.

Importing the same file twice changes nothing the second time.

Open browsers see the import at once: a board it adds comes with `board.added`, and changed board settings with `board.settings`, as when the owner changes them.

If **Export** answers `The backup of this farm would not import (<field>: <problem>); nothing was exported.`, a value in the database is outside what a backup may hold (for example a lease setting written by hand above its maximum); fix the value and export again.

## When a file is refused

| What you see | Why |
|---|---|
| `This file is not JSON, so it is not a boardyard backup.` | The file is not JSON at all; the browser refuses it before sending it. |
| `A backup file is at most 4194304 bytes.` | The file is over 4 MiB, far more than any farm's backup. |
| `This file is not a boardyard backup: it lacks "format": "boardyard-backup".` | The file is JSON, but not a file that **Export** wrote. |
| `This backup was written by boardyard <version> with schema version <n>; this server reads backups up to schema version 1.` | A newer server wrote the file. Update this server to that version or a newer one, then import it again. |
| `<field>: <problem>` | The file is a backup, but a field was changed by hand into something the server does not accept, for example a tag with capital letters. |
| `The owner account already exists; a backup restores in place of the first run only on an empty install.` | A restore was sent to a farm that has an account; sign in and import it from Settings instead. |
| `This backup has no owner account, so it cannot replace the first run: create the account, then import the backup from Settings.` | The backup was exported from a server that had no account yet. |

Rows of the preview marked **left out**, and why:

| Detail | Why |
|---|---|
| `This farm keeps its own account (<email>); an import never replaces it.` | Every import into a running farm. |
| `A token named <name> exists here with another key; token names are unique.` | The farm has its own token of that name; the backup's token of that name does not work on this farm. |
| `It expired at <time>.` | The token expired. |
| `Board ID <id> belongs to another board here, with another fingerprint.` | Two different boards got the same ID on the two farms. |
| `eFuse protection stays <on or off> while the board is <leased by token <name> or by the owner, waiting for its cleanup, or tainted, error or unreachable after a lease> (the backup has it <off or on>); import the file again once the board has been cleaned.` | The board's other settings are imported; its protection waits. |
| `LED <setting> is refused on this board (it stays <setting>): <why>` | The chip has no such output pin, or the pin is reserved ([boards](boards-user.md)), with the same reason the board's **Settings** gives. |
| `Its fingerprint is its slot (<slot>:<vid>:<pid>), and this farm has no hub at <hub path>: plugged in here, it is a new board.` | A board known by its slot, from a hub this farm does not have. |
| `A token with ID <id> exists here with another key.` | Two different tokens have the same ID. |
| `This farm has no account to own it.` | A token, imported into a farm without an account. |
| `A simulated board is defined again on each farm (POST /api/v1/sim-boards), not imported.` | A simulated board was added to the file by hand. |
| `Another hub (<vid>:<pid>) is at <path> here; the result holds for the hub it was taken on (<vid>:<pid>).` | The slot's power result was taken with another hub. |

## See also

- [The backup's technical document](backup-technical.md)
- [The web UI](web-ui-user.md#settings)
- [Authentication](auth-user.md): the account and agent tokens
- The specification: [Backup](../spec.md#backup)
