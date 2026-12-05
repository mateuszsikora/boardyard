#!/bin/sh
# PRE_BUILD of the usbserial-read-urbs DKMS package (dkms.conf; docs/guides/host-setup.md, "CH340 boards at high baud
# rates"). Fetches the usb-serial drivers of the kernel's own version (the stable tag of its first three numbers, from
# a mirror of the stable tree), applies read-urbs.patch and leaves them in src/ for the build. Any failure, such as a
# kernel whose sources the patch no longer applies to, fails the build, and the kernel's own drivers stay in use.
set -eu

kernelver=$1
version=${kernelver%%[+-]*}
tag=v${version%.0}
mirror=${USBSERIAL_READ_URBS_MIRROR:-https://github.com/gregkh/linux}

rm -rf linux src
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" --filter=blob:none --sparse "$mirror" linux
git -C linux sparse-checkout set --no-cone /drivers/usb/serial/ /include/linux/usb/serial.h
(cd linux && patch --quiet --forward -p1 < ../read-urbs.patch)

mkdir src
cp linux/drivers/usb/serial/* src/
cp linux/include/linux/usb/serial.h src/serial.h
# Every driver must see the patched struct usb_serial_port, not the one in the kernel's headers.
sed -i 's|#include <linux/usb/serial.h>|#include "serial.h"|' src/*.c src/*.h
rm -rf linux
