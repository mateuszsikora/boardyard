import { expect, it } from "vitest";
import type { DriverCall, DriverTarget } from "../../src/drivers/contract.ts";
import { genericSerialDriver } from "../../src/drivers/generic-serial.ts";

it("refuses a reset, the bootloader and a flash, each naming the capability it lacks", async () => {
  // It refuses before it looks at the board, so it needs no real one.
  const target = {} as DriverTarget;
  const call = {} as DriverCall;
  const missing = (capability: string) => ({ code: "capability_missing", details: { capability } });
  await expect(genericSerialDriver.reset(target, call)).rejects.toMatchObject(missing("reset"));
  await expect(genericSerialDriver.enterBootloader(target, call)).rejects.toMatchObject(missing("bootloader"));
  await expect(genericSerialDriver.flash(target, { parts: [] }, call)).rejects.toMatchObject(missing("flash"));
});
