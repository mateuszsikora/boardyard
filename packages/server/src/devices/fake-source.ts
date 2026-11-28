// A device source for tests (plan U5, KTD15): a USB tree held in memory that a test changes with `plug`, `unplug`
// and `addHub`. Every change goes through the same TopologyTracker as the Linux source, so the events are the
// ones a real scan would produce; they are delivered synchronously, before the method returns. Documented in
// docs/features/boards-technical.md.

import type { Logger } from "../log.ts";
import { type DeviceSource, deliver, type SourceListener, TopologyTracker } from "./source.ts";
import {
  HUB_CLASS,
  parentPort,
  type Topology,
  type TtyNode,
  type UsbDeviceNode,
  type UsbSnapshot,
} from "./topology.ts";

/** A device to plug in. Defaults: no serial, full speed (12 Mbit/s), one tty on interface 0. */
export type FakePlug = {
  usbPath: string;
  vid: string;
  pid: string;
  serial?: string | null;
  product?: string | null;
  manufacturer?: string | null;
  speed?: number;
  /** Device class; default `00` (defined per interface). */
  deviceClass?: string;
  /** Shorthand for `ttys: [{ name: tty, interfaceNumber: 0 }]`. */
  tty?: string;
  ttys?: { name: string; interfaceNumber: number; driver?: string | null }[];
  /** Kernel driver of the tty's interface when `tty` is used; default `cdc_acm` for `ttyACM*`, else null. */
  driver?: string | null;
};

/**
 * A hub to add: its ports are numbered 1 to `ports`. `twin` links each port N to port N of that hub, as the kernel
 * does; `peers` sets or removes the link of single ports instead.
 */
export type FakeHub = {
  path: string;
  vid: string;
  pid: string;
  ports: number;
  speed?: number;
  product?: string | null;
  /** The other half of the same physical hub (USB2 ↔ USB3); every port N is linked to its port N. */
  twin?: string;
  /** Per-port `peer` links, `{ 1: "usb2:1" }`; null removes the link `twin` would give. */
  peers?: Record<number, string | null>;
  /** `connect_type` of every port; default null, as on a host whose firmware does not describe its ports. */
  connectType?: string | null;
};

export class FakeDeviceSource implements DeviceSource {
  readonly #devices = new Map<string, UsbDeviceNode>();
  readonly #ttys = new Map<string, TtyNode>();
  readonly #tracker: TopologyTracker;
  readonly #logger: Logger | undefined;
  readonly #nextDevnum = new Map<number, number>();
  #listener: SourceListener | undefined;

  constructor(options: { logger?: Logger } = {}) {
    this.#logger = options.logger;
    this.#tracker = new TopologyTracker(options.logger);
  }

  /**
   * A host with a USB2 root hub `usb1` and a USB3 root hub `usb2` (four twin ports each) and a TP-Link UH720 in
   * root port 2: Realtek `0bda:5411` at `1-2` and `1-2.1` (in port 1 of `1-2`), and their USB3 halves `0bda:0411`
   * at `2-2` and `2-2.1`. Its slots are `1-2:2..4` and `1-2.1:1..4`, as in the spec's port map.
   */
  static uh720(options: { logger?: Logger } = {}): FakeDeviceSource {
    const source = new FakeDeviceSource(options);
    source.addHub({ path: "usb1", vid: "1d6b", pid: "0002", ports: 4, speed: 480, twin: "usb2" });
    source.addHub({ path: "usb2", vid: "1d6b", pid: "0003", ports: 4, speed: 5000, twin: "usb1" });
    source.addHub({ path: "1-2", vid: "0bda", pid: "5411", ports: 4, speed: 480, twin: "2-2", product: "USB2.1 Hub" });
    source.addHub({ path: "2-2", vid: "0bda", pid: "0411", ports: 4, speed: 5000, twin: "1-2", product: "USB3.2 Hub" });
    source.addHub({ path: "1-2.1", vid: "0bda", pid: "5411", ports: 4, speed: 480, twin: "2-2.1" });
    source.addHub({ path: "2-2.1", vid: "0bda", pid: "0411", ports: 4, speed: 5000, twin: "1-2.1" });
    return source;
  }

  get topology(): Topology {
    return this.#tracker.topology;
  }

  /** The USB tree as it is now. */
  snapshot(): UsbSnapshot {
    return { devices: [...this.#devices.values()], ttys: [...this.#ttys.values()] };
  }

  async start(listener: SourceListener): Promise<void> {
    this.#listener = listener;
    this.#tracker.reset();
    this.#publish();
  }

  async stop(): Promise<void> {
    this.#listener = undefined;
  }

  /** Adds a hub (a root hub when `path` is `usb<bus>`). */
  addHub(hub: FakeHub): void {
    const ports = Array.from({ length: hub.ports }, (_, i) => ({
      port: i + 1,
      peer:
        hub.peers?.[i + 1] !== undefined
          ? (hub.peers[i + 1] ?? null)
          : hub.twin === undefined
            ? null
            : `${hub.twin}:${i + 1}`,
      connectType: hub.connectType ?? null,
    }));
    this.#devices.set(hub.path, {
      path: hub.path,
      vid: hub.vid,
      pid: hub.pid,
      serial: null,
      product: hub.product ?? null,
      manufacturer: null,
      deviceClass: HUB_CLASS,
      speed: hub.speed ?? 480,
      busnum: busOf(hub.path),
      devnum: this.#devnum(busOf(hub.path)),
      ports,
    });
    this.#publish();
  }

  /** Plugs a device in. Plugging into a path that is taken replaces what was there, as a re-enumeration does. */
  plug(spec: FakePlug): void {
    if (parentPort(spec.usbPath) === null) throw new Error(`FakeDeviceSource: not a USB path: ${spec.usbPath}`);
    this.#remove(spec.usbPath);
    const bus = busOf(spec.usbPath);
    this.#devices.set(spec.usbPath, {
      path: spec.usbPath,
      vid: spec.vid,
      pid: spec.pid,
      serial: spec.serial ?? null,
      product: spec.product ?? null,
      manufacturer: spec.manufacturer ?? null,
      deviceClass: spec.deviceClass ?? "00",
      speed: spec.speed ?? 12,
      busnum: bus,
      devnum: this.#devnum(bus),
      ports: [],
    });
    const ttys =
      spec.ttys ??
      (spec.tty === undefined
        ? []
        : [
            {
              name: spec.tty,
              interfaceNumber: 0,
              driver: spec.driver ?? (spec.tty.startsWith("ttyACM") ? "cdc_acm" : null),
            },
          ]);
    for (const tty of ttys) {
      this.#ttys.set(tty.name, {
        name: tty.name,
        usbInterface: `${spec.usbPath}:1.${tty.interfaceNumber}`,
        interfaceNumber: tty.interfaceNumber,
        driver: tty.driver ?? null,
      });
    }
    this.#publish();
  }

  /** Unplugs the device at `usbPath` and everything behind it (a hub takes its devices along). */
  unplug(usbPath: string): void {
    this.#remove(usbPath);
    this.#publish();
  }

  #remove(usbPath: string): void {
    const under = (path: string) => path === usbPath || path.startsWith(`${usbPath}.`);
    for (const path of [...this.#devices.keys()]) if (under(path)) this.#devices.delete(path);
    for (const [name, tty] of [...this.#ttys]) {
      if (under(tty.usbInterface.slice(0, tty.usbInterface.indexOf(":")))) this.#ttys.delete(name);
    }
  }

  #devnum(bus: number): number {
    const next = (this.#nextDevnum.get(bus) ?? 0) + 1;
    this.#nextDevnum.set(bus, next);
    return next;
  }

  #publish(): void {
    const listener = this.#listener;
    if (listener === undefined) return;
    deliver(this.#tracker.apply(this.snapshot()), listener, this.#logger);
  }
}

function busOf(path: string): number {
  return Number(/^usb(\d+)$/.exec(path)?.[1] ?? path.slice(0, path.indexOf("-")));
}
