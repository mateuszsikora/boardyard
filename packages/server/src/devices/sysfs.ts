// Reads a UsbSnapshot from Linux sysfs (plan U5, KTD5): USB devices and hub ports from /sys/bus/usb/devices, and
// the ttys that belong to a USB interface from /sys/class/tty. Only reads; the container mounts /sys read-only.
// Documented in docs/features/boards-technical.md.

import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import {
  HUB_CLASS,
  interfaceDevice,
  type TtyNode,
  type UsbDeviceNode,
  type UsbPortNode,
  type UsbSnapshot,
} from "./topology.ts";

/** Where sysfs is mounted. */
export const SYSFS_ROOT = "/sys";

const DEVICE_NAME = /^(usb\d+|\d+-\d+(?:\.\d+)*)$/;
const PORT_NAME = /^(.+)-port(\d+)$/;

/** The trimmed content of an attribute file, or null when it is missing or unreadable (the device went away). */
async function attribute(dir: string, name: string): Promise<string | null> {
  try {
    return (await readFile(join(dir, name), "utf8")).trim();
  } catch {
    return null;
  }
}

async function list(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/** `<hub>-port<N>` (the name of a port directory, also the target of a `peer` link) as `<hub>:<N>`. */
function portName(name: string): { hub: string; port: number } | null {
  const match = PORT_NAME.exec(name);
  return match === null ? null : { hub: match[1] as string, port: Number(match[2]) };
}

/**
 * The ports of a hub: the `<path>-port<N>` directories in its interface directory (`<path>:1.0`, or
 * `<bus>-0:1.0` for a root hub), each with the port its `peer` link names and its `connect_type`.
 */
async function readPorts(dir: string, path: string): Promise<UsbPortNode[]> {
  const ports: UsbPortNode[] = [];
  for (const iface of (await list(dir)).filter((name) => name.endsWith(":1.0"))) {
    for (const entry of await list(join(dir, iface))) {
      const own = portName(entry);
      if (own === null || own.hub !== path) continue;
      let peer: string | null = null;
      try {
        const target = portName(basename(await readlink(join(dir, iface, entry, "peer"))));
        if (target !== null) peer = `${target.hub}:${target.port}`;
      } catch {
        // No peer link: the port has no twin.
      }
      ports.push({ port: own.port, peer, connectType: await attribute(join(dir, iface, entry), "connect_type") });
    }
  }
  return ports.sort((a, b) => a.port - b.port);
}

async function readDevice(dir: string, path: string): Promise<UsbDeviceNode | null> {
  const [vid, pid, deviceClass, speed, busnum, devnum, serial, product, manufacturer] = await Promise.all(
    ["idVendor", "idProduct", "bDeviceClass", "speed", "busnum", "devnum", "serial", "product", "manufacturer"].map(
      (name) => attribute(dir, name),
    ),
  );
  if (vid == null || pid == null || busnum == null || devnum == null) return null;
  const node: UsbDeviceNode = {
    path,
    vid: vid.toLowerCase(),
    pid: pid.toLowerCase(),
    serial: serial ?? null,
    product: product ?? null,
    manufacturer: manufacturer ?? null,
    deviceClass: (deviceClass ?? "00").toLowerCase(),
    speed: speed == null || Number.isNaN(Number(speed)) ? null : Number(speed),
    busnum: Number(busnum),
    devnum: Number(devnum),
    ports: [],
  };
  if (node.deviceClass === HUB_CLASS) node.ports = await readPorts(dir, path);
  return node;
}

/** A tty whose sysfs path runs through a USB interface, with that interface's number and driver. */
async function readTty(classDir: string, name: string): Promise<TtyNode | null> {
  let target: string;
  try {
    target = await realpath(join(classDir, name));
  } catch {
    return null;
  }
  const segments = target.split(sep);
  const at = segments.findLastIndex((segment) => interfaceDevice(segment) !== null);
  if (at < 0) return null;
  const ifaceDir = segments.slice(0, at + 1).join(sep);
  const number = await attribute(ifaceDir, "bInterfaceNumber");
  let driver: string | null = null;
  try {
    driver = basename(await readlink(join(ifaceDir, "driver")));
  } catch {
    // Unbound interface.
  }
  return {
    name,
    usbInterface: segments[at] as string,
    interfaceNumber: number === null ? 0 : Number.parseInt(number, 16),
    driver,
  };
}

/**
 * Reads the USB tree under `sysRoot`. Entries that vanish while they are read (a board unplugged during the scan)
 * are left out; a missing `bus/usb` (no USB at all, or not Linux) gives an empty snapshot.
 */
export async function readSysfs(sysRoot: string = SYSFS_ROOT): Promise<UsbSnapshot> {
  const busDir = join(sysRoot, "bus", "usb", "devices");
  const classDir = join(sysRoot, "class", "tty");
  const [deviceNames, ttyNames] = await Promise.all([list(busDir), list(classDir)]);
  const [devices, ttys] = await Promise.all([
    Promise.all(deviceNames.filter((n) => DEVICE_NAME.test(n)).map((n) => readDevice(join(busDir, n), n))),
    Promise.all(ttyNames.map((n) => readTty(classDir, n))),
  ]);
  return {
    devices: devices.filter((d): d is UsbDeviceNode => d !== null),
    ttys: ttys.filter((t): t is TtyNode => t !== null),
  };
}
