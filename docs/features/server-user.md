# Server

The boardyard server is one process that holds the farm's state in a data directory and serves the API and the web UI. It needs no configuration file: every setting has a default, and environment variables change them. It has one account, the owner's, created once on a fresh install, and agents use tokens ([authentication](auth-user.md)).

## Starting the server

From a working copy, after `pnpm install`:

```bash
BOARDYARD_DATA_DIR=./data BOARDYARD_PORT=8080 node packages/server/src/main.ts
```

`boardyard` and `boardyard serve` do the same where the `boardyard` command is installed (the `bin` of `@boardyard/server`). On a farm the server runs in its container image, where `boardyard serve` is the default command and `/data` the data volume ([the install guide](../guides/install.md)). On start the server creates the data directory if needed, migrates its database (with a backup first), creates the secret that signs browser sessions (`auth-secret`) on the first start, and then logs:

```text
boardyard 0.0.0 listening on http://0.0.0.0:8080; admin socket ./data/admin.sock
```

On a new data directory, create the owner account first ([first run](auth-user.md#first-run-creating-the-owner-account)).

The same port serves [the web UI](web-ui-user.md): open `http://<host>:<port>/` in a browser. The container image holds the built web UI; a server run from a working copy serves it once `pnpm --filter @boardyard/web build` has written `packages/web/dist`, and until then every page answers `404` with `The web UI is not built: <path>/packages/web/dist has no index.html.`

On Linux it also watches the USB hubs: every hub and serial device already plugged in is logged before the `listening on` line, and every change after it ([boards and slots](boards-user.md#plugging-and-unplugging-boards)). On another operating system it logs `WARNING: device detection is off: it reads Linux sysfs and udev, and this is darwin` (or the platform's name) and sees no devices.

`SIGTERM` or `SIGINT` (Ctrl+C) stops it cleanly: it logs `SIGTERM: shutting down` (or `SIGINT: …`) and exits 0. Leases and the queue are in the database and come back on the next start.

`curl http://<host>:<port>/healthz` answers `{"status":"ok"}` while the server is up, for a container healthcheck.

The server periodically reclaims space from ended session logs. The owner can inspect usage and adjust the retention limits through `/api/v1/settings/logs`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `BOARDYARD_DATA_DIR` | `/data` | Where the server keeps its database (`boardyard.db`), the backups taken before migrations (`backups/`), the secret that signs browser sessions (`auth-secret`, mode 0600; a new one signs every browser out), the farm's key (`farm-key`, mode 0600; a new one gives the farm a new ID, [authentication](auth-user.md#the-farms-id)), and the admin socket (`admin.sock`). |
| `BOARDYARD_HOST` | `0.0.0.0` | Address the HTTP server listens on; `0.0.0.0` is every IPv4 interface. |
| `BOARDYARD_PORT` | `80` | TCP port of the HTTP server, so `http://boardyard.local` works without a port. Use a port above 1023 to run without root on Linux. `0` picks a free port. |
| `BOARDYARD_EXTRA_HOSTS` | unset | More host names (or IP addresses) the server answers to, separated by commas, e.g. `boardyard.lan`; it always answers to its host name, `boardyard.local`, `localhost` and its addresses ([the names the farm answers to](auth-user.md#the-names-the-farm-answers-to)). |
| `BOARDYARD_TRUSTED_PROXY` | unset | IP addresses of reverse proxies, separated by commas, whose `X-Forwarded-For` and `X-Forwarded-Proto` the server believes ([behind a reverse proxy](auth-user.md#behind-a-reverse-proxy)). |
| `BOARDYARD_IDLE_FIRMWARE_DIR` | `firmware/idle/dist` of the boardyard tree the server runs from | Where cleanup finds the idle firmware images, `boardyard-idle-<chip>.bin`, which `firmware/idle/build.sh` writes. Without the image for a chip, the cleanup of its boards ends in `error` ([cleanup](cleanup-user.md)). |
| `BOARDYARD_TIMESYNC_DIR` | `/run/systemd/timesync` | Where the server looks for systemd-timesyncd's `synchronized` file, which says the clock of the host has synchronized with NTP. Bind-mount the host's `/run/systemd/timesync/` directory there read-only (the directory, not the file, which does not exist before the first synchronization, and never all of `/run/systemd`). After a restart the server waits for the file, at most 15 minutes, before it ends leases whose `maxDuration` ran out while it was down; without the directory it waits 2 minutes ([leases](leases-user.md), "When the server restarts"). systemd-timesyncd declares the directory as its `RuntimeDirectory`, so restarting it (`systemctl restart systemd-timesyncd`, a systemd upgrade) removes the directory and creates a new one. A bind mount made before that keeps showing the removed, empty directory (checked on Raspberry Pi OS with Debian 13), so a server waiting for the file then waits the full 15 minutes and stores the notification; it logs `clock: <dir> was removed on the host (systemd-timesyncd restarted?); its mount shows the clock synchronization again only after the container restarts`. Restart the container after restarting systemd-timesyncd. |
| `UV_THREADPOOL_SIZE` | `16` | Node's worker thread pool, which serial port writes and control calls and file writes use. `boardyard serve` sets 16 when it is unset; a value you set is kept. |

An empty variable counts as unset. Lease settings (`maxDuration`, `ticketTtl`, `leaseLimitPerToken`, `starvationTimeout`) are not environment variables: they are stored in the database and changed with [`boardyard admin settings set`](admin-cli-user.md#changing-the-lease-settings).

## What the server watches on its host

Once a minute the server reads how full the data partition (`BOARDYARD_DATA_DIR`) is and the Raspberry Pi's temperature (`/sys/class/thermal/thermal_zone0/temp`, which a container sees without any mount; on a machine without it, the temperature is not read). When one reaches its threshold, 90% full and 80 °C by default, it stores a notification, which the web UI's notification icon shows. Change the thresholds, or read both values now, in the Settings view of [the web UI](web-ui-user.md#settings), section "Host health".

Once a day, starting a minute after it starts, the server asks GitHub (`https://api.github.com/repos/mateuszsikora/boardyard/releases`) whether a newer boardyard was released, and stores one notification per new release. It sends nothing about the farm: a plain `GET` with the user agent `boardyard/<version>`. Without internet it stores nothing and logs `WARNING: version check: no answer from GitHub Releases (<why>); trying again in a day.` once, until a check answers again. Turn it off in the Settings view, "Host health", "Check GitHub once a day for a new release"; then the server makes no request.

## Other commands

| Command | What it does |
|---|---|
| `boardyard admin <command>` | The owner's commands for the running server: [the admin CLI](admin-cli-user.md). |
| `boardyard openapi` | Prints the server's OpenAPI document. `--out <file>` writes it to a file instead. |
| `boardyard --help` | Prints the commands. |

## When it does not start

The server prints one line starting with `boardyard:` and exits 1:

- a variable it cannot use, for example `boardyard: BOARDYARD_PORT must be a TCP port number from 0 to 65535; got "http".` or `boardyard: BOARDYARD_EXTRA_HOSTS must list host names or IP addresses without a port, separated by commas; got "boardyard.lan:8080".`;
- another server already runs on the same data directory: `boardyard: Another boardyard server answers on <data dir>/admin.sock; stop it first, since one server owns a data directory.` Nothing in the data directory is touched;
- something other than a socket is at `<data dir>/admin.sock`: `boardyard: <path> exists and is not a socket; move it away so the admin socket can be created there.`;
- a database migration that failed, or a database written by a newer boardyard: the message says what happened and where the backup is ([restoring a backup](server-technical.md#restoring-a-backup)).

Anything else (the port already in use, a data directory it may not write) is logged as `ERROR: boardyard could not start` followed by the error, and the server exits 1.

## See also

- [Server runtime and database: technical](server-technical.md)
- [Admin CLI](admin-cli-user.md)
- [Boards and slots](boards-user.md)
- [The API](api-user.md)
- [The web UI](web-ui-user.md)

## Simulated boards

The server starts esp32sim when a lease opens a simulated board. Place initial images in `sim-images/` under the data directory. See [simulated boards](sim-boards-user.md).
