# Install guide

For the owner who runs a boardyard farm: installing it on a Raspberry Pi (or another Linux host) as a Docker container, updating it, and what the image and the reference `docker-compose.yml` contain. Building and releasing the image is in [the development guide](development.md#releases). The whole path from an empty Pi to an agent that uses the farm, the CLI and its token included, is in [getting started](getting-started.md).

## What you need

- A 64-bit Linux host with USB ports for the hub, such as a Raspberry Pi 4 with Raspberry Pi OS Lite 64-bit (Debian 13). The image exists for `linux/arm64` and `linux/amd64`.
- Docker Engine with the Compose plugin (`docker compose`).
- systemd-timesyncd as the host's NTP client, which Raspberry Pi OS uses by default. With another NTP client, remove the `/run/systemd/timesync` line from `docker-compose.yml` (see [the compose file](#the-compose-file)).

## Before the first start: services that take serial devices

Two host services open new serial devices before the farm can, and break flashing:

- ModemManager probes every new `/dev/ttyACM*` with AT commands for a few seconds, which sends bytes to a board on native USB (USB-Serial/JTAG) and holds the port while esptool wants it. Stop and disable it, since a farm host has no modem: `sudo systemctl disable --now ModemManager`.
- brltty, the braille display daemon, claims USB serial adapters with the CH340/CH341 vendor and product IDs (`1a86:7523`), the bridge of many cheap ESP32 boards, so `/dev/ttyUSB*` disappears right after it appears. Remove it: `sudo apt purge brltty`.

Check with `dpkg -l modemmanager brltty`: the farm's Raspberry Pi 4 with Raspberry Pi OS Lite (Debian 13) has neither, while desktop installations often have both.

## The host name

`by` looks for the farm at `boardyard.local` unless told otherwise ([the CLI](../features/cli-user.md#point-by-at-the-farm)). Raspberry Pi OS runs Avahi, which publishes the host's name to the local network as `<host name>.local`, so naming the Pi `boardyard` is all it takes:

```bash
sudo hostnamectl set-hostname boardyard
```

Or enter `boardyard` as the host name in Raspberry Pi Imager's OS customisation before you write the card. On a card Raspberry Pi Imager wrote, cloud-init sets the host name from the card's `user-data` at boot, but keeps a name changed by hand (its log says `assuming user maintained hostname`).

mDNS reaches only the Pi's own network segment. A laptop in another subnet, or a network that filters multicast, needs the Pi's address instead: `BOARDYARD_SERVER=192.168.1.20`, for example.

## Installing

The image is published to the GitHub Container Registry as `ghcr.io/mateuszsikora/boardyard`, a public package that Docker pulls without a login. In a directory of its own on the host:

1. Download `docker-compose.yml` from the assets of the GitHub Release you want to run (each release's copy names that release's image), and check it against the release's `SHA256SUMS`:

   ```bash
   curl -fsSLO https://github.com/mateuszsikora/boardyard/releases/download/v<version>/docker-compose.yml
   curl -fsSLO https://github.com/mateuszsikora/boardyard/releases/download/v<version>/SHA256SUMS
   sha256sum -c SHA256SUMS --ignore-missing
   ```
2. Optionally, create `.env` next to it, for example with `BOARDYARD_EXTRA_HOSTS=boardyard.lan` when you reach the farm by a name other than its host name, `boardyard.local` or its IP address ([the names the farm answers to](../features/auth-user.md#the-names-the-farm-answers-to)).
3. Start it:

   ```bash
   docker compose up -d
   ```

4. Create the owner account: on a fresh data volume, open `http://boardyard.local` (or `http://<host>`) in a browser, which shows the account creation screen ([the web UI](../features/web-ui-user.md#creating-the-owner-account)); without a browser, send the first-run request with `curl` as [first run](../features/auth-user.md#first-run-creating-the-owner-account) shows. Then create a token for each agent ([agent tokens](../features/auth-user.md#agent-tokens)).

The server listens on the host's port 80, so `http://<host>/healthz` answers `{"status":"ok"}`, and `docker compose ps` shows the container as `healthy` within about 30 seconds. `docker compose logs boardyard` shows the server's log: the hubs and serial devices it found, then `boardyard <version> listening on http://0.0.0.0:80; admin socket /data/admin.sock`. Every API route but `/healthz`, `/api/version`, first run and sign-in needs the owner's session or a token.

A forgotten password is reset on the host with `docker exec -it boardyard boardyard admin reset-password` ([the admin CLI](../features/admin-cli-user.md#resetting-the-owners-password)).

The owner's commands run inside the container ([the admin CLI](../features/admin-cli-user.md)):

```bash
docker exec boardyard boardyard admin status
```

Before the first stable release (1.0), every release is a GitHub prerelease, and its image is tagged only with its exact version, for example `ghcr.io/mateuszsikora/boardyard:0.1.0`. From 1.0 on, an image is also tagged `X.Y`, `X` and `latest`.

## Updating

Leases and the queue survive a restart of the server ([leases](../features/leases-user.md), "When the server restarts"), so the farm can be updated while boards are leased; an agent attached through `by attach` reconnects on its own. On the farm's Raspberry Pi, `docker compose up -d` with a new image kept an active lease on an ESP32, and the board was not reset: the idle firmware's `uptime` went on counting across the restart, and the session log shows a `server restarted` marker where the server was down.

1. Check what is running: `docker exec boardyard boardyard admin status`.
2. Take the `docker-compose.yml` of the new release, or set `BOARDYARD_IMAGE=ghcr.io/mateuszsikora/boardyard:<version>` in `.env`.
3. Pull and recreate the container:

   ```bash
   docker compose pull && docker compose up -d
   ```

The new server migrates the database at startup, after copying it into `backups/` in the data volume ([the server](../features/server-user.md)). A database written by a newer server is refused, so going back to an older image needs that backup ([restoring a backup](../features/server-technical.md#restoring-a-backup)).

## The compose file

`docker-compose.yml` at the repository root is the reference setup. Each part:

| Setting | Why |
|---|---|
| `image: ${BOARDYARD_IMAGE:-ghcr.io/mateuszsikora/boardyard:<version>}` | The release's image; each release sets its own version on this line. `BOARDYARD_IMAGE` in `.env` runs another one, such as an image you built yourself. |
| `restart: unless-stopped` | Starts the farm again after a crash or a reboot of the host, unless you stopped it. |
| `init: true` | Docker's `tini` runs as PID 1 and passes `SIGTERM` to the server, which logs `SIGTERM: shutting down` and exits cleanly. |
| `stop_grace_period: 30s` | How long Docker waits after `SIGTERM` before it kills the server (Docker's default is 10 s), so a slow shutdown, such as closing the database on an SD card, still ends cleanly. Leases survive either way. |
| `network_mode: host` | `udevadm monitor` receives udev's events over the host's netlink socket ([boards](../features/boards-technical.md)), and the server listens on the host's port 80, so `boardyard.local` needs no port. Set `BOARDYARD_PORT` under `environment` for another port. |
| `BOARDYARD_EXTRA_HOSTS` | From `.env`, empty by default: more names the farm answers to (see above). The other variables of [the server](../features/server-user.md#configuration) can be added under `environment` too, for example `BOARDYARD_TRUSTED_PROXY` behind Caddy. |
| `data:/data` | The named volume `boardyard_data`: the database, its backups, session logs, the secret that signs browser sessions (`auth-secret`), the farm's key (`farm-key`) and the admin socket. |
| `/dev:/dev:ro` | Serial devices come and go while the container runs, so the whole `/dev` is visible; the cgroup rules below decide which devices may be opened. |
| `/run/udev:/run/udev:ro` | udev's database, where `udevadm` reads each device's properties (USB serial number, vendor, model). |
| `/run/systemd/timesync:/run/systemd/timesync:ro` | systemd-timesyncd's directory: its `synchronized` file tells the server that the clock is right after a power loss ([the server](../features/server-user.md#configuration), `BOARDYARD_TIMESYNC_DIR`). Docker creates an empty directory on a host without it, and the server would then wait 15 minutes after each restart before it trusts the clock; remove the line there, and it waits 2 minutes. After `systemctl restart systemd-timesyncd`, restart the container too. |
| `device_cgroup_rules` | Which device nodes the container may open, instead of `privileged: true`: `c 188:* rmw` (USB serial bridges, `/dev/ttyUSB*`), `c 166:* rmw` (USB CDC ACM, including Espressif's USB-Serial/JTAG, `/dev/ttyACM*`) and `c 189:* rmw` (USB devices under `/dev/bus/usb`, through which uhubctl switches hub ports for the power verification, [power control](../features/power-user.md#which-slots-can-cut-power), and the server resets a board's USB device that stopped answering, [boards](../features/boards-technical.md#a-usb-device-that-stopped-answering)). Checked on the farm's Raspberry Pi 4 (Debian 13, cgroup v2, Docker 29.10.1, 2026-12-02): with this set and without `privileged`, the container found and probed an ESP32 on a CH340 (`/dev/ttyUSB0`, 188) and an ESP32-C3 on USB-Serial/JTAG (`/dev/ttyACM0`, 166), and `by run` flashed the idle image to each and captured its heartbeats. 189 checked on the same Pi on 2026-12-06: `uhubctl -a 0` and `-a 1` from a container with only this rule and `/dev:/dev:ro` switched a port of the UH720. On 2026-12-22 `USBDEVFS_RESET` from the farm's container, with these rules, reset an ESP32-S3's USB device in 0.4 s. |
| `healthcheck` | Runs `node -e` with a `fetch` of `http://127.0.0.1:${BOARDYARD_PORT:-80}/healthz` inside the container every 30 s (timeout 5 s, 3 retries, 60 s start period). With `BOARDYARD_HOST` set to an address other than `0.0.0.0`, the check cannot reach the server; change its URL too. |
| `logging` | Docker's `json-file` log, rotated at 10 MB with 3 files kept, so the container log cannot fill an SD card. |

## The image

`docker/Dockerfile` builds it on `node:24.23.0-trixie-slim` (Debian 13):

| Path in the image | What it is |
|---|---|
| `/app` | The server: `package.json`, `pnpm-workspace.yaml`, `packages/shared`, `packages/server` (`src` and the `drizzle` migrations) and the production `node_modules`, in the workspace layout, so Node runs the TypeScript sources as in a working copy. |
| `/app/packages/web/dist` | The web UI as `vite build` wrote it (`index.html`, `favicon.svg`, `assets/`), which the server serves on its port ([the web UI](../features/web-ui-user.md)). A build stage of its own makes it, on the build machine's architecture; Vite and the web package's dependencies stay in that stage. |
| `/app/firmware/idle/dist/boardyard-idle-<chip>.bin` | The idle firmware images for esp32, esp32s3, esp32c3 and esp32c6, where the server looks for them by default (`BOARDYARD_IDLE_FIRMWARE_DIR`, [cleanup](../features/cleanup-user.md)). |
| `/opt/esptool` | A Python 3.13 virtual environment with esptool 5.7.0 (`esptool`, `espefuse`), every package pinned by hash in `docker/esptool-requirements.txt` (and its build backend in `docker/esptool-build-requirements.txt`); its `bin` is first on `PATH`. |
| `/usr/bin/udevadm` | From Debian's `udev` package, for device events. |
| `/usr/sbin/uhubctl` | From Debian's `uhubctl` package (2.6.0 in Debian 13), which switches hub ports for the power verification and the `uhubctl` power backend ([the power technical document](../features/power-technical.md)). |
| `/usr/local/bin/boardyard` | `exec node /app/packages/server/src/main.ts "$@"`: the `boardyard` command of [the server](../features/server-user.md). |

The entry point is `boardyard` with the argument `serve`, so `docker run <image> admin status` runs another command instead. The image declares the volume `/data` (the server's default `BOARDYARD_DATA_DIR`) and port 80. It runs as root, which port 80 and the device nodes need ([the decision](../decisions/server.md#the-server-listens-on-port-80-by-default)).

To build an image yourself, put the idle images into `firmware/idle/dist/` first (`firmware/idle/build.sh`, or the `idle-firmware` artifact of a CI run), then, from the repository root:

```bash
docker build -f docker/Dockerfile -t boardyard:dev .
```

Without an image the build stops with `firmware/idle/dist/boardyard-idle-<chip>.bin is missing: run firmware/idle/build.sh before building the image`. Run it with `BOARDYARD_IMAGE=boardyard:dev` in `.env`, and check it with the container smoke test: `BOARDYARD_IMAGE=boardyard:dev pnpm test:smoke` ([the testing guide](testing.md#container)).

## See also

- [The server](../features/server-user.md): its settings and the messages it stops with.
- [Boards and slots](../features/boards-user.md): what the farm does when boards are plugged in.
- [The development guide](development.md#releases): how the image and the releases are built.
- [Host setup](host-setup.md): the hardware watchdog, `/data` on a USB SSD, a read-only root, and usb-serial drivers that keep CH340 boards at 921600 baud from losing bytes (`docker/host/usbserial-read-urbs/`), all optional.
- [The hardware checklist](hardware-checklist.md): the checks of a farm on real hardware, and their results.
