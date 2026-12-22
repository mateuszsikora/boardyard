// Device event sources (plan U5, KTD5): the contract every source implements, the normalized events, and the
// tracker that turns successive USB snapshots into those events. The Linux source (linux-source.ts) and the fake
// one (fake-source.ts) both feed snapshots through a TopologyTracker, so a scan at startup, a hotplug event and a
// test produce the same events. Documented in docs/features/boards-technical.md.

import type { Logger } from "../log.ts";
import {
  buildTopology,
  EMPTY_TOPOLOGY,
  type HubInfo,
  type IgnoredDevice,
  type SerialDevice,
  type SkippedHub,
  type Topology,
  type UsbSnapshot,
} from "./topology.ts";

/** A serial interface appeared in a slot, or went away. */
export type DeviceEvent = { type: "added"; device: SerialDevice } | { type: "removed"; device: SerialDevice };

/**
 * A hub of the farm (any hub but a root hub, a hub of the host, or a USB3 half) appeared, or went away. A hub whose
 * identity or slots change is removed, then added.
 */
export type HubEvent = { type: "hub-added"; hub: HubInfo } | { type: "hub-removed"; hub: HubInfo };

export type SourceEvent = DeviceEvent | HubEvent;

export type SourceListener = (event: SourceEvent) => void;

export interface DeviceSource {
  /**
   * Starts watching. The events of the first scan (`hub-added` for every hub, then `added` for every device
   * present) reach `listener` before the promise resolves; later ones as the USB tree changes. A listener that
   * throws is logged and does not stop the source. A stopped source can be started again, and its first scan then
   * reports everything present once more.
   */
  start(listener: SourceListener): Promise<void>;
  /** Stops watching; no event reaches the listener after the promise resolves. */
  stop(): Promise<void>;
  /** The topology after the last scan. */
  readonly topology: Topology;
  /**
   * Scans now and delivers the events since the last scan before it resolves, for a source that reports changes
   * only after a delay (the Linux source's settle time). A source that delivers every change at once has none.
   * Resolves false when the scan could not read the devices, so the topology may be stale.
   */
  scan?(): Promise<boolean>;
}

const hubKey = (hub: HubInfo) =>
  JSON.stringify([hub.path, hub.vid, hub.pid, hub.usb3Twin, hub.slots.map((s) => [s.id, s.usb3Twin])]);

/**
 * The events that turn `before` into `after`, in the order a consumer can apply them: removed devices, removed
 * hubs, added hubs, added devices. So a device's hub is known before the device, and a slot is empty before a new
 * device arrives in it.
 */
export function diffTopology(before: Topology, after: Topology): SourceEvent[] {
  const events: SourceEvent[] = [];
  const afterDevices = new Set(after.devices.map((d) => d.key));
  const beforeDevices = new Set(before.devices.map((d) => d.key));
  const afterHubs = new Set(after.hubs.map(hubKey));
  const beforeHubs = new Set(before.hubs.map(hubKey));
  for (const device of before.devices) if (!afterDevices.has(device.key)) events.push({ type: "removed", device });
  for (const hub of before.hubs) if (!afterHubs.has(hubKey(hub))) events.push({ type: "hub-removed", hub });
  for (const hub of after.hubs) if (!beforeHubs.has(hubKey(hub))) events.push({ type: "hub-added", hub });
  for (const device of after.devices) if (!beforeDevices.has(device.key)) events.push({ type: "added", device });
  return events;
}

/** `10c4:ea60`, with the serial when there is one. */
const ids = (d: { vid: string; pid: string; serial?: string | null }) =>
  `${d.vid}:${d.pid}${d.serial === null || d.serial === undefined ? "" : `, serial ${d.serial}`}`;

/** The server log line of an event, e.g. `device added: slot 1-2.1:3, /dev/ttyUSB0, 10c4:ea60, uart (…)`. */
export function describeEvent(event: SourceEvent): string {
  switch (event.type) {
    case "added":
    case "removed": {
      const d = event.device;
      return (
        `device ${event.type}: slot ${d.slot}, ${d.tty}, ${ids(d)}, ${d.interfaceType} ` +
        `(USB ${d.usbPath}, interface ${d.interfaceNumber}${d.driver === null ? "" : `, driver ${d.driver}`})`
      );
    }
    case "hub-added":
    case "hub-removed": {
      const h = event.hub;
      const twin = h.usb3Twin === null ? "" : `, USB3 twin ${h.usb3Twin}`;
      const slots = h.slots.length === 0 ? "no slots" : `slots ${h.slots.map((s) => s.id).join(", ")}`;
      return `hub ${event.type === "hub-added" ? "added" : "removed"}: ${h.path}, ${ids(h)}${twin}, ${slots}`;
    }
  }
}

/** The log line of a hub whose ports are not slots although it is not a root hub. */
export function describeSkipped(hub: SkippedHub): string {
  return `hub skipped: ${hub.path}, ${hub.vid}:${hub.pid}, because ${hub.reason}`;
}

/** The log line of a serial interface that is not a board because it is in no slot. */
export function describeIgnored(device: IgnoredDevice): string {
  return `device ignored: ${device.tty}, ${device.vid}:${device.pid} at USB path ${device.usbPath}, because ${device.reason}`;
}

/**
 * Holds the current topology. `apply` builds the topology of a new snapshot, logs each serial interface it ignores
 * and each hub it skips the first time it sees it, and returns the events since the previous snapshot. `reset`
 * forgets the topology, so the next `apply` reports everything as new.
 */
export class TopologyTracker {
  #topology: Topology = EMPTY_TOPOLOGY;
  readonly #logger: Logger | undefined;

  constructor(logger?: Logger) {
    this.#logger = logger;
  }

  get topology(): Topology {
    return this.#topology;
  }

  reset(): void {
    this.#topology = EMPTY_TOPOLOGY;
  }

  apply(snapshot: UsbSnapshot): SourceEvent[] {
    const next = buildTopology(snapshot);
    const seenHubs = new Set(this.#topology.skippedHubs.map((h) => `${h.path}|${h.vid}:${h.pid}|${h.reason}`));
    for (const hub of next.skippedHubs) {
      if (!seenHubs.has(`${hub.path}|${hub.vid}:${hub.pid}|${hub.reason}`)) this.#logger?.info(describeSkipped(hub));
    }
    const seen = new Set(this.#topology.ignored.map((d) => `${d.tty}|${d.usbPath}|${d.reason}`));
    for (const device of next.ignored) {
      if (!seen.has(`${device.tty}|${device.usbPath}|${device.reason}`)) this.#logger?.info(describeIgnored(device));
    }
    const events = diffTopology(this.#topology, next);
    this.#topology = next;
    return events;
  }
}

/** Calls `listener` with each event; one that throws is logged, and the rest are still delivered. */
export function deliver(events: readonly SourceEvent[], listener: SourceListener, logger: Logger | undefined): void {
  for (const event of events) {
    try {
      listener(event);
    } catch (error) {
      logger?.error("device event listener failed:", error);
    }
  }
}
