import type { PowerAction, PowerState } from "@boardyard/shared";
import type { slot } from "../db/schema.ts";
import { fakePower } from "./fake.ts";
import { noPower } from "./none.ts";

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

export const hasPerPortPower = (port: PowerSlot | null | undefined) =>
  port?.powerBackend === "fake" && port.powerVerdict === "per-port";

export const backendFor = (port: PowerSlot): SlotBackend => (hasPerPortPower(port) ? fakePower : noPower);
