#!/bin/sh
# Copies the part of sysfs that the device layer reads (packages/server/src/devices/sysfs.ts) into OUT_DIR, as a
# tree of attribute files and relative symlinks like packages/server/test/fixtures/sysfs-uh720/sys. Run it on the
# farm host (GNU coreutils: `readlink -f`, `ln -sr`), for example:
#
#   sh capture-sysfs.sh /tmp/sysfs-capture/sys && tar -C /tmp/sysfs-capture -czf sysfs-capture.tgz sys
#
# It copies USB vendor and product IDs, serial numbers and product strings; an ESP chip's native USB reports its
# MAC address as its serial number.
set -eu

SYS=${SYSFS:-/sys}
OUT=${1:?usage: capture-sysfs.sh OUT_DIR}
ATTRS="idVendor idProduct bDeviceClass speed busnum devnum serial product manufacturer maxchild bInterfaceNumber bInterfaceClass connect_type"

# copy_dir SRC: the directory SRC (a real sysfs path) with the attributes above, at the same place under OUT.
copy_dir() {
  dst="$OUT/${1#"$SYS"/}"
  mkdir -p "$dst"
  for a in $ATTRS; do
    if [ -r "$1/$a" ]; then cat "$1/$a" > "$dst/$a" 2>/dev/null || rm -f "$dst/$a"; fi
  done
}

# link NAME TARGET: NAME (a path under OUT) as a relative symlink to TARGET (a real sysfs path).
link() {
  mkdir -p "$(dirname "$1")"
  target="$OUT/${2#"$SYS"/}"
  mkdir -p "$target"
  ln -sfr "$target" "$1"
}

mkdir -p "$OUT/bus/usb/devices" "$OUT/class/tty"
for entry in "$SYS"/bus/usb/devices/*; do
  real=$(readlink -f "$entry")
  copy_dir "$real"
  link "$OUT/bus/usb/devices/$(basename "$entry")" "$real"
  if [ -L "$real/driver" ]; then link "$OUT/${real#"$SYS"/}/driver" "$(readlink -f "$real/driver")"; fi
  # Hub ports and their USB2/USB3 twins.
  for port in "$real"/*:1.0/*-port*; do
    [ -d "$port" ] || continue
    copy_dir "$port"
    if [ -L "$port/peer" ]; then link "$OUT/${port#"$SYS"/}/peer" "$(readlink -f "$port/peer")"; fi
  done
done
for entry in "$SYS"/class/tty/*; do
  real=$(readlink -f "$entry")
  case "$real" in
    */usb[0-9]*) copy_dir "$real"; link "$OUT/class/tty/$(basename "$entry")" "$real" ;;
  esac
done
# git keeps no empty directory, so a tty directory without attributes, or a driver directory, would vanish from a
# commit and leave its links dangling.
find "$OUT" -type d -empty -exec touch {}/.keep \;
