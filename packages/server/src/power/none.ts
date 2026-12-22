import { BoardyardError } from "@boardyard/shared";
import type { SlotBackend } from "./backend.ts";

export const noPower: SlotBackend = {
  emulated: true,
  async apply(action, context) {
    if (action !== "cycle") throw new BoardyardError("capability_missing", { details: { capability: "power" } });
    await context.reset();
    context.changed("unknown");
  },
};
