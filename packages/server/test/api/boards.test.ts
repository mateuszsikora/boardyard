import { BoardSchema } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { boardViews } from "../../src/api/boards.ts";
import { boardSettings } from "../../src/db/schema.ts";
import { OTHER, setup } from "../leases/helpers.ts";

describe("GET /boards views", () => {
  it("shows the holder, the queue length and why a board cannot be granted", async () => {
    const { engine, repo, addBoard } = await setup();
    addBoard({ id: "c6-aaaaaa", tags: ["psram"] });
    addBoard({ id: "serial-bbbbbb", family: "generic-serial", chip: null });
    const granted = engine.requestLease(OTHER, { selector: { boardId: "c6-aaaaaa" } });
    if (granted.kind !== "lease") throw new Error("expected a lease");
    engine.requestLease(OTHER, { selector: { chip: "esp32c6" } });

    const [esp, serial] = boardViews(repo.db, engine);
    for (const view of [esp, serial]) expect(BoardSchema.safeParse(view).success).toBe(true);
    expect(esp).toMatchObject({
      id: "c6-aaaaaa",
      status: "leased",
      unavailableReason: { code: "leased" },
      tags: ["psram"],
      queueLength: 1,
      holder: { leaseId: granted.lease.id, owner: OTHER, mode: "normal" },
      capabilities: { reset: true, flash: true, power: false, power_cycle: "emulated", efuse_writable: false },
      power: { backend: "none", verdict: "unverified", state: "unknown" },
      interfaces: [{ type: "uart", slot: "1-2:1", present: true, tty: null }],
      health: { flashWear: { estimatedPercent: 0, ratedCycles: 100000, lowerBound: true } },
    });
    expect(serial).toMatchObject({
      id: "serial-bbbbbb",
      status: "free",
      holder: null,
      queueLength: 0,
      capabilities: { reset: false, flash: false, power_cycle: "none" },
      health: { flashWear: null, odometer: { leases: 0, scope: "fingerprint" } },
    });

    repo.db.update(boardSettings).set({ excluded: true }).where(eq(boardSettings.boardId, "serial-bbbbbb")).run();
    expect(boardViews(repo.db, engine)[1]?.unavailableReason).toMatchObject({ code: "disabled" });
  });
});
