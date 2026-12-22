import { BoardyardError, type PowerAction, type PowerState } from "@boardyard/shared";
import type { slot } from "../db/schema.ts";
import { fakePower } from "./fake.ts";
import { noPower } from "./none.ts";
import { type PortSwitch, uhubctlPower } from "./uhubctl.ts";

export type PowerSlot = typeof slot.$inferSelect;
export type PowerContext = {
  signal: AbortSignal;
  reset(): Promise<void>;
  changed(state: PowerState): void;
  wait(ms: number): Promise<void>;
};

export interface SlotBackend {
  readonly emulated: boolean;
  apply(action: PowerAction, context: PowerContext, slot: PowerSlot): Promise<void>;
}

/** Real power on the slot: a fake or uhubctl backend whose verification found per-port switching. */
export const hasPerPortPower = (port: PowerSlot | null | undefined) =>
  (port?.powerBackend === "fake" || port?.powerBackend === "uhubctl") && port.powerVerdict === "per-port";

/**
 * Whether the board in the slot gets `capabilities.power`: real power on the slot, and for a `uhubctl` slot a server
 * that can switch hub ports (`switchesPorts`), since without one every action is `capability_missing`.
 */
export const hasRealPower = (port: PowerSlot | null | undefined, switchesPorts: boolean) =>
  hasPerPortPower(port) && (port?.powerBackend !== "uhubctl" || switchesPorts);

/**
 * A `uhubctl` slot on a server without a port switch (a backup from another farm, a server without uhubctl): it has
 * no way to switch, so every action is `capability_missing`, refused before a lease's power operation starts.
 */
export const unreachablePower: SlotBackend = {
  emulated: false,
  async apply() {
    throw new BoardyardError("capability_missing", { details: { capability: "power" } });
  },
};

/**
 * The slot's backend: fake, or uhubctl through `ports`, with real power; `unreachablePower` for a uhubctl slot when
 * there is no `ports`; else `none`, which emulates a cycle by a reset. Without `ports` no hub port is ever switched.
 */
export const backendFor = (port: PowerSlot, ports?: PortSwitch): SlotBackend => {
  if (!hasPerPortPower(port)) return noPower;
  if (port.powerBackend !== "uhubctl") return fakePower;
  return ports === undefined ? unreachablePower : uhubctlPower(ports);
};
