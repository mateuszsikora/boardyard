import { BoardSchema } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { boardViews } from "../../src/api/boards.ts";
import { boardSettings } from "../../src/db/schema.ts";
import { LEASE_SETTINGS } from "../../src/leases/settings.ts";
import { AGENT, OTHER, OWNER, setup } from "../leases/helpers.ts";

describe("GET /boards views", () => {
  it("shows the holder, the queue length and why a board cannot be granted", async () => {
    const { engine, repo, addBoard } = await setup();
    addBoard({ id: "c6-aaaaaa", tags: ["psram"] });
    addBoard({ id: "serial-bbbbbb", family: "generic-serial", chip: null });
    addBoard({ id: "c6-cccccc" });
    const granted = engine.requestLease(OTHER, { selector: { boardId: "c6-aaaaaa" } });
    const labelled = engine.requestLease(OTHER, { selector: { boardId: "c6-cccccc" }, label: "uart-tout-c6" });
    if (labelled.kind !== "lease") throw new Error("expected a lease");
    if (granted.kind !== "lease") throw new Error("expected a lease");
    engine.requestLease(OTHER, { selector: { chip: "esp32c6" } });

    const [esp, other, serial] = boardViews(repo.db, engine);
    for (const view of [esp, other, serial]) expect(BoardSchema.safeParse(view).success).toBe(true);
    expect(esp).toMatchObject({
      id: "c6-aaaaaa",
      status: "leased",
      unavailableReason: { code: "leased" },
      tags: ["psram"],
      queueLength: 1,
      holder: { leaseId: granted.lease.id, owner: OTHER, mode: "normal", label: null },
      capabilities: { reset: true, flash: true, power: false, power_cycle: "emulated", efuse_writable: false },
      power: { backend: "none", verdict: "unverified", state: "unknown" },
      interfaces: [{ type: "uart", slot: "1-2:1", present: true, tty: null }],
      health: { flashWear: { estimatedPercent: 0, ratedCycles: 100000, lowerBound: true } },
    });
    expect(other?.holder).toMatchObject({ leaseId: labelled.lease.id, label: "uart-tout-c6" });
    expect(serial).toMatchObject({
      id: "serial-bbbbbb",
      status: "free",
      holder: null,
      queueLength: 0,
      capabilities: { reset: false, flash: false, power_cycle: "none" },
      health: { flashWear: null, odometer: { leases: 0, scope: "fingerprint" } },
    });

    repo.db.update(boardSettings).set({ excluded: true }).where(eq(boardSettings.boardId, "serial-bbbbbb")).run();
    expect(boardViews(repo.db, engine)[2]?.unavailableReason).toMatchObject({ code: "disabled" });
  });

  it("shows the cleanup the pipeline will run: the setting, none, or a reset for another family", async () => {
    const { engine, repo, addBoard } = await setup();
    addBoard({ id: "c6-aaaaaa" });
    addBoard({ id: "other-bbbbbb", family: "other", chip: null });
    addBoard({ id: "serial-cccccc", family: "generic-serial", chip: null });
    const set = (id: string, cleanup: "full" | "reset") =>
      repo.db.update(boardSettings).set({ cleanup }).where(eq(boardSettings.boardId, id)).run();
    set("c6-aaaaaa", "reset");
    set("other-bbbbbb", "full");
    expect(boardViews(repo.db, engine).map((view) => [view.id, view.cleanup])).toEqual([
      ["c6-aaaaaa", "reset"],
      ["other-bbbbbb", "reset"],
      ["serial-cccccc", null],
    ]);
  });

  it("gives an unreachable board the hint of its interface", async () => {
    const { engine, repo, addBoard } = await setup();
    addBoard({ id: "c6-aaaaaa", status: "unreachable", interfaces: ["usb-serial-jtag"] });
    addBoard({ id: "esp32-bbbbbb", chip: "esp32", status: "unreachable", recoverable: true });

    const [native, uart] = boardViews(repo.db, engine);
    expect(native?.unavailableReason).toEqual({
      code: "unreachable",
      message: "The board does not respond; hold BOOT and press reset on it.",
    });
    expect(uart?.unavailableReason).toEqual({
      code: "unreachable",
      message:
        "The board does not enter download mode; release EN and GPIO0 (or whatever holds them), then retry the " +
        "board. Only a board without auto-reset needs BOOT held while it resets.",
    });
  });

  it("shows a free board reserved for a starving ticket as reserved", async () => {
    const { engine, repo, addBoard, clock, cleanup } = await setup();
    addBoard({ id: "c6-aaaaaa" });
    addBoard({ id: "c6-bbbbbb" });
    const lease = engine.requestLease(AGENT, { selector: { chip: "esp32c6" }, idleTimeout: 1800 });
    engine.requestLease(AGENT, { selector: { chip: "esp32c6" }, idleTimeout: 1800 });
    engine.requestLease(OWNER, { items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] });
    if (lease.kind !== "lease") throw new Error("expected a lease");
    clock.advance(LEASE_SETTINGS.starvationTimeout.default * 1000);
    engine.releaseLease(AGENT, lease.lease.id);
    cleanup.finish("c6-aaaaaa");
    await engine.settled();

    const [reserved] = boardViews(repo.db, engine);
    expect(reserved).toMatchObject({
      id: "c6-aaaaaa",
      status: "free",
      unavailableReason: {
        code: "reserved",
        message: "The board is reserved for a multi-item request that has waited too long.",
      },
    });
  });
});
