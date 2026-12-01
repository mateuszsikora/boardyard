import type { SlotBackend } from "./backend.ts";

/** Each switch takes effect immediately on the simulated slot. */
export const fakePower: SlotBackend = {
  emulated: false,
  async apply(action, context) {
    if (action === "cycle") {
      context.changed("off");
      await context.wait(2000);
      context.changed("on");
    } else {
      context.changed(action);
    }
  },
};
