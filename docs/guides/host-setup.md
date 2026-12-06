# Host setup

For the owner who wants more from the Raspberry Pi under the farm than [the install guide](install.md) asks for: the author's own setup of the host, none of it required. The farm runs without any of it; each part makes the host survive a hang, a power loss or years of log writes better. The farm's own Raspberry Pi has only its SD card: it uses the timesync directory, the watchdog, which Raspberry Pi OS enables by itself, and the usb-serial drivers with more read urbs, and neither an SSD nor a read-only root. The commands are for Raspberry Pi OS Lite 64-bit (Debian 13) and need `sudo`.

## The timesync directory

The server learns that the host's clock is right from the file `synchronized` that systemd-timesyncd creates in `/run/systemd/timesync/` after its first synchronization with NTP ([the server](../features/server-user.md#configuration), `BOARDYARD_TIMESYNC_DIR`). The reference `docker-compose.yml` already mounts that directory, read-only:

```yaml
    volumes:
      - /run/systemd/timesync:/run/systemd/timesync:ro
```

With `docker run`, the same is `-v /run/systemd/timesync:/run/systemd/timesync:ro`. Mount the directory, not the file, which does not exist before the first synchronization, and never all of `/run/systemd`, which holds systemd's sockets (plan KTD3). On a host with another NTP client, which has no such directory, remove the line: the server then waits 2 minutes after a restart before it trusts the clock.

systemd-timesyncd removes the directory when it stops and creates a new one when it starts, so after `systemctl restart systemd-timesyncd`, or an upgrade of systemd, the container shows the removed, empty directory until it restarts. Restart the container afterwards: `docker compose restart` ([the hardware checklist](hardware-checklist.md#11-restarting-systemd-timesyncd)).

## The hardware watchdog

The Raspberry Pi's hardware watchdog reboots the Pi when systemd stops answering it, for example after a kernel hang; after the reboot `restart: unless-stopped` starts the farm again. Raspberry Pi OS enables it already: `/usr/lib/systemd/system.conf.d/40-rpi-enable-watchdog.conf` sets `RuntimeWatchdogSec=1m` (reboot after a minute without an answer) and `RebootWatchdogSec=2m` (force a reboot that hangs for two minutes). Check it:

```sh
systemctl show -p RuntimeWatchdogUSec -p WatchdogDevice
```

On the farm's Raspberry Pi 4 it prints `WatchdogDevice=/dev/watchdog0` and `RuntimeWatchdogUSec=1min`. Where it prints `RuntimeWatchdogUSec=0`, another distribution for example, create `/etc/systemd/system.conf.d/watchdog.conf`:

```ini
[Manager]
RuntimeWatchdogSec=1m
RebootWatchdogSec=2m
```

and apply it with `sudo systemctl daemon-reexec`.

The watchdog watches the kernel and systemd, not the server. A server that hangs without exiting turns the container `unhealthy` ([the compose file](install.md#the-compose-file)), and Docker does not restart a container for that, only when it exits.

## `/data` on a USB SSD

The data volume holds the database and the session logs ([serial session logs](../features/serial-logs-user.md)). Seven boards printing at 921600 baud write about 650 KB/s of logs, about 56 GB a day while they print, and every lease change waits until the database's write is on the medium (`synchronous=FULL`). An SD card takes far fewer writes than an SSD before it wears out, and is slower at small synchronous ones. A USB SSD in one of the Pi's blue USB 3 sockets takes those writes instead.

1. Format the SSD and mount it, for example at `/mnt/ssd`, with a line in `/etc/fstab` that names it by `UUID=` (from `lsblk -f`) and has the option `nofail`, so the Pi still boots without it.
2. Stop the farm and copy the volume onto it:

   ```sh
   docker compose down
   sudo mkdir -p /mnt/ssd/boardyard
   docker run --rm --entrypoint cp -v boardyard_data:/from:ro -v /mnt/ssd/boardyard:/to <image> -a /from/. /to/
   ```

   `<image>` is the farm's image (`docker compose images`); any image with `cp` does.
3. Next to `docker-compose.yml`, create `docker-compose.override.yml`, which Compose reads with it, so the release's file stays as it is:

   ```yaml
   services:
     boardyard:
       volumes:
         - /mnt/ssd/boardyard:/data
   ```

   Its `/data` replaces the named volume: `docker compose config` shows `source: /mnt/ssd/boardyard` for `target: /data`.
4. `docker compose up -d`, and once the farm runs, remove the old volume: `docker volume rm boardyard_data`.

To keep Docker's images and container logs off the card too, move Docker's whole data directory instead of the volume: `"data-root": "/mnt/ssd/docker"` in `/etc/docker/daemon.json`, then restart Docker. The read-only root below needs that.

## A read-only root

With the root file system read-only, a power loss cannot damage the system: whatever the host writes goes to RAM and is gone at the next boot. Raspberry Pi OS does this with the package `overlayroot` and the kernel option `overlayroot=tmpfs`, which is what `raspi-config`'s overlay file system option sets. With that option overlayroot makes every file system of `/etc/fstab` read-only, not only `/`, so the file system that holds the farm's data would lose its writes too; the option `recurse=0` keeps the other file systems writable.

So a read-only root needs a writable file system apart from `/` for Docker's data directory: a USB SSD as above, or a second partition on the SD card. Raspberry Pi OS grows the root partition over the whole card at its first boot (on the farm's Pi, `mmcblk0p2` takes 59.2 GB of a 59.7 GB card), so a second partition means shrinking the root partition from another computer, which this guide does not cover. So set it by hand rather than with `raspi-config`:

```sh
sudo apt install overlayroot
grep -q overlayroot= /boot/firmware/cmdline.txt || sudo sed -i 's/^/overlayroot=tmpfs:recurse=0 /' /boot/firmware/cmdline.txt
sudo reboot
```

The `grep` keeps a second run from adding the option twice. If `cmdline.txt` already has another `overlayroot=` option, from `raspi-config` for example, the `sed` does nothing: turn that one off first with `sudo raspi-config nonint do_overlayfs 1` and a reboot.

Only the root file system goes to RAM; the other file system stays writable. So the farm's data survives a reboot only when Docker's data directory is there (`data-root`, see above), with the database, the session logs, the images and the container logs. With only the SD card's root partition, do not turn this on: the volume would live in RAM, fill it, and be gone, leases and logs included, at each boot. The host's own journal (`journalctl`) is lost at each boot either way.

With the overlay on, changes to the host do not last. Turn it off before `apt upgrade` or any change of the host's configuration, and on again after. The boot partition stays writable with `recurse=0`, so turning it off is removing the option and a reboot:

```sh
sudo sed -i 's/overlayroot=tmpfs:recurse=0 //' /boot/firmware/cmdline.txt
sudo reboot
```

Do not use `raspi-config nonint do_overlayfs 1` for that: it removes only `overlayroot=tmpfs` followed by a space, so it leaves `overlayroot=tmpfs:recurse=0` in place, says the overlay is disabled, and after the reboot the overlay is still on. systemd-timesyncd's record of the time, `/var/lib/systemd/timesync/clock`, is lost with the overlay too, so after a power loss the clock starts further behind until NTP synchronizes it, which the server allows for (plan KTD3).

Nobody has tried the read-only root on the farm's Pi, which has only its SD card; the commands follow `raspi-config` and the documentation in overlayroot's `/etc/overlayroot.conf`.

## CH340 boards at high baud rates

An ESP32 board on a CH340 at 921600 baud loses a few bytes now and then while the Pi is busy with network traffic through a Docker bridge network, such as log reads through a reverse proxy in its own container ([the seven-board test](../../test/perf/seven-boards.md#results)). Linux's CH340 driver, `ch341`, keeps two reads of 32 bytes queued, about 0.7 ms at that rate, and the Raspberry Pi 4 hands finished USB transfers back on one core, which that traffic can keep busy for longer. The patches in `docker/host/usbserial-read-urbs/` (`read-urbs.patch`) let the usb-serial core queue up to 32 reads per port, and `ch341` queues 32, 1 KiB, about 11 ms at 921600 baud; with them the CH340 boards of the test lost nothing.

They change a structure that every usb-serial driver uses, so `docker/host/usbserial-read-urbs/` is a DKMS package that builds all of them, 53 modules on Raspberry Pi OS's kernel 6.18, and installs them in `/lib/modules/<kernel>/updates/dkms/`, where they take the place of the kernel's own. Its `prepare.sh` fetches the drivers the kernel was built from and applies the patches: on Raspberry Pi OS the commit of `https://github.com/raspberrypi/linux` that the kernel package's changelog names (`Linux commit: …` in `/usr/share/doc/linux-image-<kernel>/changelog.Debian.gz`; `USBSERIAL_READ_URBS_RPI` names another repository), elsewhere the stable tag `v<x.y.z>` of `uname -r` from a mirror of the stable tree, `https://github.com/gregkh/linux` (`USBSERIAL_READ_URBS_MIRROR` names another). For the farm's kernel, 6.18.50 of Raspberry Pi OS (commit `cff533aec2fa`), the drivers are the same as those of the stable tag `v6.18.50`, file for file, and the rebuilt modules differ from the kernel's own only by the patches. The kernel's headers are needed, `linux-headers-$(uname -r)`, which the farm's Raspberry Pi already had. From a checkout of the repository:

```bash
sudo apt install dkms
sudo cp -r docker/host/usbserial-read-urbs /usr/src/usbserial-read-urbs-3
sudo dkms add usbserial-read-urbs/3
sudo dkms install usbserial-read-urbs/3
sudo reboot
```

Check it: `dkms status` prints `usbserial-read-urbs/3, 6.18.50+rpt-rpi-v8, aarch64: installed (Original modules exist)`, `/sbin/modinfo -n ch341` prints `/lib/modules/6.18.50+rpt-rpi-v8/updates/dkms/ch341.ko.xz`, and the kernel log has `usbserial: loading out-of-tree module taints kernel.`, which is expected.

When apt installs a new kernel, DKMS builds the package for it, so the build fetches that kernel's sources and needs the network. When the patches no longer apply or the build fails, the new kernel keeps its own drivers, and the CH340 losses come back; `dkms status` then shows no `installed` line for that kernel. `sudo dkms remove usbserial-read-urbs/3 --all` and a reboot bring the kernel's own drivers back. The package's version is `PACKAGE_VERSION` in `dkms.conf` and the end of its `/usr/src` directory's name; after an update of the package, remove the old version before adding the new one, for example `sudo dkms remove usbserial-read-urbs/2 --all`. Version 1 queued 16 reads; version 3 has the patches as sent for the kernel and refuses to build for a kernel whose usbserial is built in (`CONFIG_USB_SERIAL=y`), since the rebuilt drivers would then run under the kernel's own usbserial: `prepare.sh` then stops with `usbserial-read-urbs: /lib/modules/<kernel>/build/.config does not build usbserial as a module (CONFIG_USB_SERIAL=m)`, and without the kernel's headers with `usbserial-read-urbs: /lib/modules/<kernel>/build/.config is missing; install the kernel's headers (linux-headers-<kernel>)`.

`dkms.conf` lists the modules it installs (`modules=`), the 53 of Raspberry Pi OS's kernel 6.18. A kernel that builds other usb-serial modules needs another list: a listed module the kernel does not build would fail the build, and a module it builds that is not listed would stay the kernel's own, built against the other structure, and fail to load. So `prepare.sh` compares the list with the `CONFIG_USB_SERIAL_*=m` options of the kernel's `.config` and stops with `usbserial-read-urbs: the modules in dkms.conf are not the ones /lib/modules/<kernel>/build/.config builds; set modules= to:` and the list to set. The package itself has been installed only on Raspberry Pi OS's kernel 6.18; on the x86 laptop of the test, the same patches were built by hand for Ubuntu's kernel 7.0. On a host with Secure Boot, the kernel loads only signed modules: DKMS signs them with its own key, which has to be enrolled (MOK) first, or the patched usbserial, and with it every usb-serial driver, does not load.

## Avahi and Docker's bridge

Avahi publishes the host name on every interface, Docker's bridge `docker0` included, and answers each query with the addresses of the interface it came in on. On the farm's Pi, `getent hosts <host name>.local` run on the Pi itself answers `172.17.0.1`, the bridge's address, but an mDNS query sent out of its network interface (`wlan0`) got only the Pi's LAN address, both with `docker0` down and with a container on the bridge bringing it up. A laptop in the Pi's subnet therefore gets the LAN address for `boardyard.local`, and Avahi needs no change.

## See also

- [The install guide](install.md): what the farm needs, the compose file and updates.
- [The hardware checklist](hardware-checklist.md): the checks run on this host at the end of each milestone.
