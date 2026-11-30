// The driver registry (plan U6, R4): the drivers of the server in order of specificity, the most unambiguous match
// first (docs/spec.md, "Flow after plug-in", step 2), with generic-serial always last, so every tty has a driver
// and a failed probe has a fallback. Documented in docs/features/boards-technical.md.

import type { SerialDevice } from "../devices/topology.ts";
import type { Driver } from "./contract.ts";
import { genericSerialDriver } from "./generic-serial.ts";

export class DriverRegistry {
  readonly #drivers: readonly Driver[];

  /**
   * `drivers`, most specific first, without generic-serial, which the registry adds last. Throws when two drivers
   * share a family, because boards name their driver by family.
   */
  constructor(drivers: readonly Driver[] = []) {
    const all = [...drivers.filter((driver) => driver !== genericSerialDriver), genericSerialDriver];
    const families = new Set<string>();
    for (const driver of all) {
      if (families.has(driver.family)) throw new Error(`DriverRegistry: two drivers for family ${driver.family}`);
      families.add(driver.family);
    }
    this.#drivers = all;
  }

  /** Every driver, in the order they are tried; generic-serial is last. */
  get drivers(): readonly Driver[] {
    return this.#drivers;
  }

  get fallback(): Driver {
    return genericSerialDriver;
  }

  /** The drivers that match `device`, in the order their probes are tried; generic-serial, which matches all, last. */
  driversFor(device: SerialDevice): Driver[] {
    return this.#drivers.filter((driver) => driver.match(device));
  }

  /** The driver of a board's family; undefined for a family no driver of this server handles. */
  byFamily(family: string): Driver | undefined {
    return this.#drivers.find((driver) => driver.family === family);
  }
}
