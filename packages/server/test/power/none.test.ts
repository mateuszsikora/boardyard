import { expect, it, vi } from "vitest";
import { slot } from "../../src/db/schema.ts";
import { noPower } from "../../src/power/none.ts";
import { setup } from "../leases/helpers.ts";

it("resets for cycle and refuses off and on without touching the board", async () => {
  const { addBoard, repo } = await setup();
  addBoard({ id: "c6-aaaaaa" });
  const port = repo.db.select().from(slot).get();
  if (!port) throw new Error("missing slot");
  const ctx = { signal: new AbortController().signal, reset: vi.fn(async () => {}), changed: vi.fn(), wait: vi.fn() };
  for (const action of ["off", "on"] as const) {
    await expect(noPower.apply(action, ctx, port)).rejects.toMatchObject({
      code: "capability_missing",
      details: { capability: "power" },
    });
  }
  await noPower.apply("cycle", ctx, port);
  expect(ctx.reset).toHaveBeenCalledTimes(1);
  expect(ctx.changed).toHaveBeenCalledExactlyOnceWith("unknown");
});
