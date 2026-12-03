// USB topology (plan U5, KTD5): turns a snapshot of the USB tree (hubs, their ports, devices and their ttys) into
// hubs, slots and serial devices. A slot is a port of a USB2 hub that is neither a root hub nor a hub of the host,
// and does not lead to another hub; a device on the USB3 side of a socket is in the slot of its USB2 twin, when
// the kernel's twin link can be trusted. Pure: sysfs.ts reads the snapshot on Linux, and fake-source.ts builds one
// in memory. Documented in docs/features/boards-technical.md.

import type { InterfaceType } from "@boardyard/shared";

/** A port of a hub as `<hub path>:<port>`: `1-2.1:3`, or `usb1:2` on a root hub. A slot ID has this form. */
export type PortRef = string;

/** A hub port as the kernel lists it. */
export type UsbPortNode = {
  port: number;
  /** The port the kernel links to this one as its USB2 or USB3 twin (`peer`); not always right (see trustedTwin). */
  peer: PortRef | null;
  /** `connect_type`: `hotplug`, `hardwired`, `not used` or `unknown`; null when sysfs has no such file. */
  connectType: string | null;
};

/** A USB device as sysfs describes it (`/sys/bus/usb/devices/<path>`). */
export type UsbDeviceNode = {
  /** USB path: `<bus>-<port>(.<port>)*`, e.g. `1-2.1.3`, or `usb<bus>` for a root hub. */
  path: string;
  vid: string;
  pid: string;
  serial: string | null;
  product: string | null;
  manufacturer: string | null;
  /** `bDeviceClass`, two hex digits; `09` is a hub. */
  deviceClass: string;
  /** Link speed in Mbit/s (`speed`): 1.5, 12, 480, 5000 and up; null when sysfs does not say. */
  speed: number | null;
  busnum: number;
  /** Changes every time the device enumerates, so a re-enumeration is never mistaken for the same device. */
  devnum: number;
  /** The ports of a hub; empty for any other device. */
  ports: UsbPortNode[];
};

/** A tty whose device is a USB interface. */
export type TtyNode = {
  /** Kernel name, e.g. `ttyUSB0`; the device node is `/dev/<name>`. */
  name: string;
  /** The USB interface the tty belongs to, `<device path>:<config>.<interface>`, e.g. `1-2.1.3:1.0`. */
  usbInterface: string;
  /** `bInterfaceNumber` of that interface. */
  interfaceNumber: number;
  /** Kernel driver of the interface, e.g. `cp210x` or `cdc_acm`; null when unbound or unknown. */
  driver: string | null;
};

/** Everything topology needs to know about the USB tree at one moment. */
export type UsbSnapshot = { devices: UsbDeviceNode[]; ttys: TtyNode[] };

export const EMPTY_SNAPSHOT: UsbSnapshot = { devices: [], ttys: [] };

/** A hub socket a board can be plugged into. */
export type SlotInfo = {
  /** `<hub path>:<port>`, e.g. `1-2.1:3` (SlotIdSchema). */
  id: string;
  hubPath: string;
  port: number;
  /** The USB3 side of the same socket, `<hub path>:<port>` (e.g. `2-2.1:3`), for uhubctl; null without one. */
  usb3Twin: PortRef | null;
};

/**
 * A hub of the farm: any hub but a root hub, a hub of the host, or the USB3 half of a hub. Identity (VID/PID plus
 * USB path, plan U29) and its slots, of which it may have none (every port leads to another hub).
 */
export type HubInfo = {
  path: string;
  vid: string;
  pid: string;
  product: string | null;
  /** USB path of the hub's USB3 twin (the SuperSpeed half of the same physical hub), if it has one. */
  usb3Twin: string | null;
  slots: SlotInfo[];
};

/** A serial interface of a USB device in a slot: what the board registry (plan U6) receives. */
export type SerialDevice = {
  /**
   * Identifies this appearance of the device: the tty, its interface and the device number. A device that
   * re-enumerates (a native-USB reset) gets a new key even with the same tty.
   */
  key: string;
  slot: string;
  hubPath: string;
  port: number;
  /** USB path of the device, e.g. `1-2.1.3`; on the USB3 side of a hub `2-…`, while `slot` is the USB2 name. */
  usbPath: string;
  interfaceNumber: number;
  interfaceType: InterfaceType;
  vid: string;
  pid: string;
  serial: string | null;
  product: string | null;
  manufacturer: string | null;
  driver: string | null;
  /** Device node, e.g. `/dev/ttyUSB0`. */
  tty: string;
  busnum: number;
  devnum: number;
};

/** A serial interface that is not in any slot, e.g. an adapter in a root port of the host. Not a board. */
export type IgnoredDevice = { tty: string; usbPath: string; vid: string; pid: string; reason: string };

/** A hub that is neither a root hub nor a hub of the farm: a hub of the host, or a USB3 half without a twin. */
export type SkippedHub = { path: string; vid: string; pid: string; reason: string };

export type Topology = {
  /** Hubs of the farm, ordered by path. */
  hubs: HubInfo[];
  /** Every slot of those hubs, ordered by `compareSlotIds`. */
  slots: SlotInfo[];
  /** Serial interfaces in slots, ordered by slot, then tty. */
  devices: SerialDevice[];
  ignored: IgnoredDevice[];
  /** Ordered by path. */
  skippedHubs: SkippedHub[];
};

export const EMPTY_TOPOLOGY: Topology = { hubs: [], slots: [], devices: [], ignored: [], skippedHubs: [] };

/** Device class of a hub. */
export const HUB_CLASS = "09";

/** Speed from which a hub is the SuperSpeed (USB3) half of a physical hub, in Mbit/s. */
const SUPERSPEED_MBPS = 5000;

/** Espressif's built-in USB-Serial/JTAG controller (ESP32-S3, -C3, -C6, …). */
const USB_SERIAL_JTAG = "303a:1001";

/**
 * The product string of the USB-Serial/JTAG controller, which is in the chip. Firmware with its own USB stack
 * (Arduino-ESP32's TinyUSB) may reuse the controller's VID:PID, but names its own product (`ESP32S3_DEV`).
 */
export const USB_SERIAL_JTAG_PRODUCT = "USB JTAG/serial debug unit";

/**
 * USB-UART bridges, `vid:pid`. Most are served by a usb-serial driver (`ttyUSB*`) anyway, but the CH343 and CH9102
 * enumerate as CDC ACM (`ttyACM*`) and are still bridges to a UART.
 */
export const UART_BRIDGES: ReadonlySet<string> = new Set([
  "10c4:ea60", // CP2102, CP2102N, CP2104
  "10c4:ea70", // CP2105
  "10c4:ea71", // CP2108
  "1a86:7523", // CH340
  "1a86:7522", // CH340K
  "1a86:55d3", // CH343
  "1a86:55d4", // CH9102
  "0403:6001", // FT232R
  "0403:6010", // FT2232
  "0403:6011", // FT4232
  "0403:6014", // FT232H
  "0403:6015", // FT231X
  "067b:2303", // PL2303
]);

const DEVICE_PATH = /^(\d+)-(\d+(?:\.\d+)*)$/;
const ROOT_HUB = /^usb(\d+)$/;
const INTERFACE = /^(\d+-\d+(?:\.\d+)*):\d+\.\d+$/;

/** True for a root hub's path, `usb<bus>`. */
export function isRootHub(path: string): boolean {
  return ROOT_HUB.test(path);
}

/** The hub and port a device at `usbPath` is plugged into: `1-2.1.3` → `1-2.1` port 3, `1-2` → `usb1` port 2. */
export function parentPort(usbPath: string): { hub: string; port: number } | null {
  const match = DEVICE_PATH.exec(usbPath);
  if (match === null) return null;
  const [, bus, chain] = match as unknown as [string, string, string];
  const ports = chain.split(".");
  const port = Number(ports.pop());
  return { hub: ports.length === 0 ? `usb${bus}` : `${bus}-${ports.join(".")}`, port };
}

/** The USB path of the device in `port` of `hub`: `usb1` port 2 → `1-2`, `1-2.1` port 3 → `1-2.1.3`. */
export function childPath(hub: string, port: number): string {
  const root = ROOT_HUB.exec(hub);
  return root === null ? `${hub}.${port}` : `${root[1]}-${port}`;
}

/** The device path of a USB interface: `1-2.1.3:1.0` → `1-2.1.3`; null when `name` is not an interface. */
export function interfaceDevice(name: string): string | null {
  return INTERFACE.exec(name)?.[1] ?? null;
}

export function portRef(hub: string, port: number): PortRef {
  return `${hub}:${port}`;
}

/** Splits `<hub>:<port>`. */
export function splitPortRef(ref: PortRef): { hub: string; port: number } {
  const at = ref.lastIndexOf(":");
  return { hub: ref.slice(0, at), port: Number(ref.slice(at + 1)) };
}

/** A slot ID or USB path as bus and port chain plus port: `1-2.1:3` → [1, 2, 1] and 3; null chain for `usb<bus>`. */
function sortKey(id: string): { chain: number[] | null; port: number; text: string } {
  const at = id.lastIndexOf(":");
  const path = at < 0 ? id : id.slice(0, at);
  const match = DEVICE_PATH.exec(path);
  const chain = match === null ? null : [Number(match[1]), ...(match[2] as string).split(".").map(Number)];
  return { chain, port: at < 0 ? 0 : Number(id.slice(at + 1)), text: path };
}

/**
 * Orders slot IDs and USB paths the way a person reads a hub: by hub (bus, then each port number numerically, a
 * hub before the hubs behind it), then by port, so `1-2:4` < `1-2.1:1` < `1-2.1:10`. Root hubs (`usb<bus>`) come
 * last.
 */
export function compareSlotIds(a: string, b: string): number {
  const x = sortKey(a);
  const y = sortKey(b);
  if (x.chain === null || y.chain === null) {
    if (x.chain !== y.chain) return x.chain === null ? 1 : -1;
    if (x.text !== y.text) return x.text < y.text ? -1 : 1;
    return x.port - y.port;
  }
  for (let i = 0; i < Math.min(x.chain.length, y.chain.length); i++) {
    const d = (x.chain[i] as number) - (y.chain[i] as number);
    if (d !== 0) return d;
  }
  return x.chain.length - y.chain.length || x.port - y.port;
}

const TTY_NAME = /^(.*?)(\d*)$/;

/** Orders tty names by prefix, then number: `ttyACM2` before `ttyACM10`, `ttyACM10` before `ttyUSB0`. */
export function compareTtys(a: string, b: string): number {
  const [, pa = "", na = ""] = TTY_NAME.exec(a) ?? [];
  const [, pb = "", nb = ""] = TTY_NAME.exec(b) ?? [];
  if (pa !== pb) return pa < pb ? -1 : 1;
  return (na === "" ? -1 : Number(na)) - (nb === "" ? -1 : Number(nb));
}

/** Why a hub's ports are not slots, as `SkippedHub.reason` and in the log. */
export const HOST_HUB_REASON = "it is a hub of the host, whose sockets are not slots";
export const UNPAIRED_USB3_REASON =
  "it is the USB3 half of a hub whose USB2 half could not be matched, and a USB3 port alone is not a slot";

/**
 * The interface type the board registry stores (InterfaceTypeSchema): Espressif's USB-Serial/JTAG by its ID, unless
 * its product string (sysfs `product`) is another than the controller's, which is firmware with its own USB stack
 * under the same ID; a known USB-UART bridge by its ID, any other usb-serial driver (`ttyUSB*`) as a UART, and the
 * rest (CDC ACM devices such as TinyUSB firmware) as `usb-cdc`. A device without a product string keeps its ID's type.
 */
export function interfaceTypeOf(
  vid: string,
  pid: string,
  ttyName: string,
  product: string | null = null,
): InterfaceType {
  const id = `${vid}:${pid}`;
  if (id === USB_SERIAL_JTAG) {
    return product === null || product === USB_SERIAL_JTAG_PRODUCT ? "usb-serial-jtag" : "usb-cdc";
  }
  if (UART_BRIDGES.has(id) || ttyName.startsWith("ttyUSB")) return "uart";
  return "usb-cdc";
}

/** Builds the topology of `snapshot`. */
export function buildTopology(snapshot: UsbSnapshot): Topology {
  const byPath = new Map(snapshot.devices.map((device) => [device.path, device]));
  const hubAt = (path: string) => {
    const node = byPath.get(path);
    return node?.deviceClass === HUB_CLASS ? node : undefined;
  };
  const superSpeed = (hub: UsbDeviceNode | undefined) => (hub?.speed ?? 0) >= SUPERSPEED_MBPS;
  const portOf = (ref: PortRef) => {
    const { hub, port } = splitPortRef(ref);
    return byPath.get(hub)?.ports.find((p) => p.port === port);
  };
  const parentRef = (path: string) => {
    const parent = parentPort(path);
    return parent === null ? null : portRef(parent.hub, parent.port);
  };

  // The USB2 twin of a port of a SuperSpeed hub, when the kernel's `peer` link can be trusted. The kernel pairs
  // root hub ports itself (ACPI, or by port number), and the ports of any other hub by inheriting the pairing of
  // the port the hub hangs from. So a link between two root hubs is trusted unless the USB2 port leads to a hub of
  // the host, and a link between two other hubs only when both halves have the same vendor and hang from ports
  // that are twins themselves; otherwise it pairs halves of different physical hubs, as on a Raspberry Pi 4, whose
  // USB2 root hub has one port for its on-board hub.
  const trustedTwin = (ssRef: PortRef): PortRef | null => {
    const peer = portOf(ssRef)?.peer ?? null;
    if (peer === null) return null;
    const ss = byPath.get(splitPortRef(ssRef).hub);
    const usb2 = hubAt(splitPortRef(peer).hub);
    if (ss === undefined || usb2 === undefined || superSpeed(usb2)) return null;
    const ssRoot = isRootHub(ss.path);
    if (ssRoot || isRootHub(usb2.path)) {
      if (!ssRoot || !isRootHub(usb2.path)) return null;
      // Root ports paired by number are one socket only when the USB2 port is a socket. When it leads to a hub of
      // the host (the Pi 4's usb1-port1 and its VL805), the USB3 port is a socket of its own, and the hubs behind
      // the two ports are different hubs, however alike their vendors.
      const behind = hubAt(childPath(usb2.path, splitPortRef(peer).port));
      return behind !== undefined && isHostHub(behind) ? null : peer;
    }
    if (ss.vid !== usb2.vid) return null;
    const ssParent = parentRef(ss.path);
    const usb2Parent = parentRef(usb2.path);
    return ssParent !== null && usb2Parent !== null && trustedTwin(ssParent) === usb2Parent ? peer : null;
  };
  // The USB3 twin of a port of a USB2 hub: the peer, when the peer names this port as its trusted twin.
  const usb3TwinOf = (ref: PortRef): PortRef | null => {
    const peer = portOf(ref)?.peer ?? null;
    return peer !== null && superSpeed(byPath.get(splitPortRef(peer).hub)) && trustedTwin(peer) === ref ? peer : null;
  };
  // A hub in a root port that belongs to the computer, like the Raspberry Pi 4's VL805 behind its one-port USB2
  // root hub: the port says `hardwired`, or it is the only port of its root hub and does not say `hotplug`.
  const isHostHub = (node: UsbDeviceNode) => {
    const parent = parentPort(node.path);
    if (parent === null || !isRootHub(parent.hub) || superSpeed(node)) return false;
    const root = byPath.get(parent.hub);
    const connectType = root?.ports.find((p) => p.port === parent.port)?.connectType ?? null;
    return connectType === "hardwired" || (root?.ports.length === 1 && connectType !== "hotplug");
  };
  const leadsToHub = (ref: PortRef) => {
    const twin = usb3TwinOf(ref);
    return [ref, ...(twin === null ? [] : [twin])].some((r) => {
      const { hub, port } = splitPortRef(r);
      return hubAt(childPath(hub, port)) !== undefined;
    });
  };

  const hubs: HubInfo[] = [];
  const skippedHubs: SkippedHub[] = [];
  const hostHubs = new Set<string>();
  const slotsById = new Map<string, SlotInfo>();
  for (const node of snapshot.devices) {
    if (node.deviceClass !== HUB_CLASS || isRootHub(node.path)) continue;
    const ports = [...node.ports].sort((a, b) => a.port - b.port);
    const skip = (reason: string) => skippedHubs.push({ path: node.path, vid: node.vid, pid: node.pid, reason });
    if (superSpeed(node)) {
      // Never slots: boards are USB 2.0 devices, so a USB3 port is at most the other half of a slot.
      if (!ports.some(({ port }) => trustedTwin(portRef(node.path, port)) !== null)) skip(UNPAIRED_USB3_REASON);
      continue;
    }
    if (isHostHub(node)) {
      hostHubs.add(node.path);
      skip(HOST_HUB_REASON);
      continue;
    }
    const slots: SlotInfo[] = [];
    let usb3Twin: string | null = null;
    for (const { port } of ports) {
      const ref = portRef(node.path, port);
      const twin = usb3TwinOf(ref);
      if (twin !== null) usb3Twin ??= splitPortRef(twin).hub;
      if (leadsToHub(ref)) continue;
      const slot = { id: ref, hubPath: node.path, port, usb3Twin: twin };
      slots.push(slot);
      slotsById.set(ref, slot);
    }
    hubs.push({ path: node.path, vid: node.vid, pid: node.pid, product: node.product, usb3Twin, slots });
  }

  /** The slot of the device at `usbPath`, or why it has none. */
  const slotOf = (usbPath: string): SlotInfo | string => {
    let ref = parentRef(usbPath);
    if (ref === null) return "its port is not a slot";
    if (superSpeed(byPath.get(splitPortRef(ref).hub))) {
      const twin = trustedTwin(ref);
      if (twin === null) return "it is on the USB3 side of a hub whose USB2 half could not be matched";
      ref = twin;
    }
    const hub = splitPortRef(ref).hub;
    if (isRootHub(hub)) return "it is not in a hub port";
    if (hostHubs.has(hub)) return "it is in a socket of the host";
    return slotsById.get(ref) ?? "its port is not a slot";
  };

  const devices: SerialDevice[] = [];
  const ignored: IgnoredDevice[] = [];
  for (const tty of snapshot.ttys) {
    const usbPath = interfaceDevice(tty.usbInterface);
    const node = usbPath === null ? undefined : byPath.get(usbPath);
    // Not in the snapshot: the device is half enumerated or half removed; the next scan sees it whole.
    if (usbPath === null || node === undefined) continue;
    const slot = slotOf(usbPath);
    const devicePath = `/dev/${tty.name}`;
    if (typeof slot === "string") {
      ignored.push({ tty: devicePath, usbPath, vid: node.vid, pid: node.pid, reason: slot });
      continue;
    }
    devices.push({
      key: `${tty.usbInterface}/${tty.name}#${node.busnum}.${node.devnum}/${node.vid}:${node.pid}`,
      slot: slot.id,
      hubPath: slot.hubPath,
      port: slot.port,
      usbPath,
      interfaceNumber: tty.interfaceNumber,
      interfaceType: interfaceTypeOf(node.vid, node.pid, tty.name, node.product),
      vid: node.vid,
      pid: node.pid,
      serial: node.serial,
      product: node.product,
      manufacturer: node.manufacturer,
      driver: tty.driver,
      tty: devicePath,
      busnum: node.busnum,
      devnum: node.devnum,
    });
  }

  hubs.sort((a, b) => compareSlotIds(a.path, b.path));
  skippedHubs.sort((a, b) => compareSlotIds(a.path, b.path));
  devices.sort((a, b) => compareSlotIds(a.slot, b.slot) || compareTtys(a.tty, b.tty));
  ignored.sort((a, b) => compareTtys(a.tty, b.tty));
  const slots = hubs.flatMap((hub) => hub.slots).sort((a, b) => compareSlotIds(a.id, b.id));
  return { hubs, slots, devices, ignored, skippedHubs };
}
