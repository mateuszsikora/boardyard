#!/bin/sh
# PRE_BUILD of the usbserial-read-urbs DKMS package (dkms.conf; docs/guides/host-setup.md, "CH340 boards at high baud
# rates"). Fetches the usb-serial drivers the kernel was built from, applies read-urbs.patch and leaves them in src/ for
# the build. On Raspberry Pi OS that is the Raspberry Pi kernel commit its package's changelog names ("Linux commit:");
# elsewhere, the stable tag of the kernel's first three numbers. Any failure, such as a kernel whose sources the patch
# no longer applies to, fails the build, and the kernel's own drivers stay in use.
set -eu

kernelver=$1
# The patched usbserial has to replace the kernel's: a built-in one (CONFIG_USB_SERIAL=y) would stay in use, with the
# other struct usb_serial_port, under the rebuilt drivers.
config=/lib/modules/$kernelver/build/.config
if [ ! -r "$config" ]; then
  echo "usbserial-read-urbs: $config is missing; install the kernel's headers (linux-headers-$kernelver)" >&2
  exit 1
fi
if ! grep -q '^CONFIG_USB_SERIAL=m$' "$config"; then
  echo "usbserial-read-urbs: $config does not build usbserial as a module (CONFIG_USB_SERIAL=m)" >&2
  exit 1
fi
changelog=/usr/share/doc/linux-image-$kernelver/changelog.Debian.gz
commit=$(zcat "$changelog" 2>/dev/null | sed -n '1,/^ -- /s/.*Linux commit: \([0-9a-f]\{40\}\).*/\1/p' | head -n 1 || true)
if [ -n "$commit" ]; then
  repository=${USBSERIAL_READ_URBS_RPI:-https://github.com/raspberrypi/linux}
  ref=$commit
else
  version=${kernelver%%[+-]*}
  repository=${USBSERIAL_READ_URBS_MIRROR:-https://github.com/gregkh/linux}
  ref=refs/tags/v${version%.0}
fi
echo "usbserial-read-urbs: drivers of $repository $ref"

rm -rf linux src
git init --quiet linux
git -C linux remote add origin "$repository"
git -C linux sparse-checkout set --no-cone /drivers/usb/serial/ /include/linux/usb/serial.h
git -C linux fetch --quiet --depth 1 --filter=blob:none origin "$ref"
git -C linux -c advice.detachedHead=false checkout --quiet FETCH_HEAD
(cd linux && patch --quiet --forward -p1 < ../read-urbs.patch)

mkdir src
cp linux/drivers/usb/serial/* src/
cp linux/include/linux/usb/serial.h src/serial.h
# Every driver must see the patched struct usb_serial_port, not the one in the kernel's headers.
sed -i 's|#include <linux/usb/serial.h>|#include "serial.h"|' src/*.c src/*.h
rm -rf linux

# dkms.conf lists the modules to install, and they must be the ones this kernel builds as modules: a listed one it does
# not build fails the build late, and one it builds that is not listed would stay the kernel's own, built against the
# other struct usb_serial_port, and fail to load.
listed=$(sed -n '/^modules="/,/"$/p' dkms.conf | sed 's/^modules=//; s/"//g' | tr -s ' \n' '\n' | sed '/^$/d' | sort)
# shellcheck disable=SC2016 # the $( is the Makefile's, not the shell's
built=$(sed -n 's/^obj-\$(\(CONFIG_[A-Z0-9_]*\))[[:space:]]*+=[[:space:]]*\([A-Za-z0-9_-]*\)\.o[[:space:]]*$/\1 \2/p' src/Makefile |
  while read -r option module; do
    if grep -q "^$option=m$" "$config"; then echo "$module"; fi
  done | sort)
if [ "$listed" != "$built" ]; then
  echo "usbserial-read-urbs: the modules in dkms.conf are not the ones $config builds; set modules= to:" >&2
  echo "$built" | tr '\n' ' ' >&2
  echo >&2
  exit 1
fi
