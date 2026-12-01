// The odometer follows the fingerprint (plan KTD24): a board with a MAC keeps it in another slot, while a board
// with a weak, slot-bound fingerprint is a new board there, with a new odometer.

import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { BoardRegistry } from "../../src/boards/registry.ts";
import { board, boardHealth } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { DriverRegistry } from "../../src/drivers/registry.ts";
import { MemoryLogger } from "../helpers.ts";
import { setup } from "../leases/helpers.ts";

async function farm() {
  const base = await setup();
  const fake = new FakeDriver();
  const registry = new BoardRegistry({
    repo: base.repo,
    engine: base.engine,
    drivers: new DriverRegistry([fake]),
    clock: base.clock,
    logger: new MemoryLogger(),
  });
  const source = FakeDeviceSource.uh720();
  await source.start((e) => registry.handle(e));
  registry.reconcile();
  const move = async (from: string, to: string, plug: Parameters<FakeDeviceSource["plug"]>[0]) => {
    source.unplug(from);
    await registry.settled();
    base.clock.advance(60_000);
    await registry.settled();
    source.plug({ ...plug, usbPath: to });
    await registry.settled();
  };
  const health = () => base.repo.db.select().from(boardHealth).all();
  return { ...base, fake, registry, source, move, health };
}

describe("the odometer", () => {
  it("stays with a board whose fingerprint is its MAC when it moves to another slot", async () => {
    const f = await farm();
    const plug = { usbPath: "1-2.1.3", vid: "10c4", pid: "ea60", serial: "0001", tty: "ttyUSB0" };
    f.fake.answer("1-2.1.3", { chip: "esp32c6", mac: "7c:df:a1:00:00:07" });
    f.fake.answer("1-2.1.4", { chip: "esp32c6", mac: "7c:df:a1:00:00:07" });
    f.source.plug(plug);
    await f.registry.settled();
    const [first] = f.health();
    expect(first?.scope).toBe("fingerprint");
    f.repo.db.update(boardHealth).set({ leases: 3, cleanups: 3 }).run();

    await f.move("1-2.1.3", "1-2.1.4", plug);
    const rows = f.health();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ boardId: first?.boardId, leases: 3, cleanups: 3 });
    expect(
      f.repo.db
        .select()
        .from(board)
        .where(eq(board.id, first?.boardId ?? ""))
        .get()?.lastSlotId,
    ).toBe("1-2.1:4");
  });

  it("starts a new one for a board with a slot-bound fingerprint in another slot", async () => {
    const f = await farm();
    // An FTDI bridge without a serial number: a generic-serial board known by its slot alone.
    const plug = { usbPath: "1-2.1.3", vid: "0403", pid: "6001", tty: "ttyUSB0" };
    f.source.plug(plug);
    await f.registry.settled();
    const [first] = f.health();
    expect(first?.scope).toBe("slot");
    f.repo.db.update(boardHealth).set({ leases: 5 }).run();

    await f.move("1-2.1.3", "1-2.1.4", plug);
    const rows = f.health();
    expect(rows).toHaveLength(2);
    const second = rows.find((row) => row.boardId !== first?.boardId);
    expect(second).toMatchObject({ scope: "slot", leases: 0 });
  });
});
