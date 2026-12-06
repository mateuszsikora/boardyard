import type { InterfaceType } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { ConsoleOpener } from "../../src/cleanup/idle-console.ts";
import type { FakeClock } from "../../src/clock.ts";
import { slot } from "../../src/db/schema.ts";
import type { SerialDevice } from "../../src/devices/topology.ts";
import { backendFor, hasPerPortPower } from "../../src/power/backend.ts";
import { type PortSwitch, PortSwitchUnavailable } from "../../src/power/uhubctl.ts";
import { PowerVerifier, type VerifyOutcome } from "../../src/power/verification.ts";
import type { SerialTransport } from "../../src/serial/transport.ts";
import { fakeImages } from "../cleanup/helpers.ts";
import { MemoryLogger } from "../helpers.ts";
import { flush, setup } from "../leases/helpers.ts";

/** How the hub behaves when a port is switched off. */
type Hub = "keeps-vbus" | "per-port" | "ganged" | "no-switching" | "declares-ganged" | "unseen";

/**
 * Boards that print the idle heartbeat with their uptime on the fake clock, in slots of hub `1-2`, and a port switch
 * that cuts their power or not, as `hub` says.
 */
function world(clock: FakeClock, hub: Hub) {
  const bootAt = new Map<string, number>();
  const powered = new Map<string, boolean>();
  const slots = new Map<string, string>();
  const resetsOnOpen = new Set<string>();
  const types = new Map<string, InterfaceType>();
  /** Boards whose USB does not reconnect after their port comes back on, unless they lost power. */
  const strands = new Set<string>();
  const switched: string[] = [];
  let removed: (device: SerialDevice) => void = () => {};
  /** Called on every console open, with the board's ID and how many opens it had before. */
  let opened: (id: string, count: number) => void = () => {};
  const opens = new Map<string, number>();
  /** Called right after a port is switched off. */
  let afterOff: () => void | Promise<void> = () => {};
  const uptime = (id: string) => Math.floor((clock.monotonic() - (bootAt.get(id) ?? 0)) / 1000);
  const add = (id: string, slotId: string) => {
    slots.set(id, slotId);
    bootAt.set(id, clock.monotonic() - 3_600_000);
    powered.set(id, true);
  };
  const opener =
    (id: string): ConsoleOpener =>
    async (handlers) => {
      if (powered.get(id) !== true) throw new Error("no such tty");
      const count = opens.get(id) ?? 0;
      opens.set(id, count + 1);
      opened(id, count);
      if (resetsOnOpen.has(id)) bootAt.set(id, clock.monotonic());
      let open = true;
      setImmediate(() => {
        if (open)
          handlers.data(
            new TextEncoder().encode(
              `BOARDYARD-IDLE v1 chip=esp32c6 mac=${macOf(id)} uptime=${uptime(id)} flash=ok sector=3 psram=none\r\n`,
            ),
          );
      });
      return {
        path: `console:${id}`,
        write: async () => {},
        purge: async () => {},
        setBaud: async () => {},
        setLines: async () => {},
        close: async () => {
          open = false;
          handlers.closed(null);
        },
      } satisfies SerialTransport;
    };
  const ports: PortSwitch = {
    async describe() {
      if (hub === "unseen") return null;
      return hub === "declares-ganged" ? "ganged" : "ppps";
    },
    async set(address, state) {
      switched.push(`${address.hubPath}:${address.port} ${state}`);
      if (state === "off") await afterOff();
      if (hub === "no-switching") throw new PortSwitchUnavailable(`hub ${address.hubPath} cannot switch`);
      if (hub === "keeps-vbus") {
        for (const [id, slotId] of slots)
          if (strands.has(id) && slotId === `${address.hubPath}:${address.port}`) powered.set(id, false);
        return state;
      }
      const affected = [...slots].filter(
        ([, slotId]) => hub === "ganged" || slotId === `${address.hubPath}:${address.port}`,
      );
      for (const [id, slotId] of affected) {
        powered.set(id, state === "on");
        if (state === "on") bootAt.set(id, clock.monotonic());
        else if (slotId !== `${address.hubPath}:${address.port}`) removed(deviceIn(slotId));
      }
      return state;
    },
  };
  return {
    add,
    slots,
    types,
    strands,
    resetsOnOpen,
    switched,
    ports,
    opener,
    uptime,
    onRemoved(listener: (device: SerialDevice) => void) {
      removed = listener;
    },
    removed: (device: SerialDevice) => removed(device),
    onOpened(listener: (id: string, count: number) => void) {
      opened = listener;
    },
    onAfterOff(listener: () => void | Promise<void>) {
      afterOff = listener;
    },
  };
}

/** `c6-0000ab` → `7c:df:a1:00:00:ab`. */
const macOf = (id: string) => `7c:df:a1:${(id.slice(-6).match(/../g) ?? []).join(":")}`;

const deviceIn = (slotId: string): SerialDevice => {
  const port = Number(slotId.split(":")[1]);
  return {
    key: `key-${slotId}`,
    slot: slotId,
    hubPath: "1-2",
    port,
    usbPath: `1-2.${port}`,
    interfaceNumber: 0,
    interfaceType: "uart",
    vid: "1a86",
    pid: "7523",
    serial: null,
    product: null,
    manufacturer: null,
    driver: null,
    tty: `/dev/ttyUSB${port}`,
    busnum: 1,
    devnum: port,
  };
};

async function farm(hub: Hub) {
  const base = await setup();
  const clock = base.clock as FakeClock;
  const boards = world(clock, hub);
  const logger = new MemoryLogger();
  /** Boards whose console the verifier holds now. */
  const consoles = new Set<string>();
  /** Consoles an identify holds, until its promise resolves. */
  const busy = new Map<string, Promise<void>>();
  const verifier = new PowerVerifier({
    repo: base.repo,
    engine: base.engine,
    ports: boards.ports,
    boards: {
      interfacesOf: (id) => {
        const slotId = boards.slots.get(id);
        return slotId === undefined
          ? []
          : [{ slot: slotId, type: boards.types.get(id) ?? "uart", usbPath: deviceIn(slotId).usbPath }];
      },
      console: (id) => boards.opener(id),
      withConsole: async (id, use) => {
        // An identify that holds the console keeps it until it ends.
        await busy.get(id);
        consoles.add(id);
        try {
          return await use(new AbortController().signal);
        } finally {
          consoles.delete(id);
        }
      },
      busy: () => () => {},
    },
    images: fakeImages(),
    clock,
    logger,
  });
  boards.onRemoved((device) => verifier.deviceRemoved(device));
  const addBoard = (id: string, port: number) => {
    base.addBoard({ id, port });
    boards.add(id, `1-2:${port}`);
    return `1-2:${port}`;
  };
  const slotRow = (slotId: string) => base.repo.db.select().from(slot).where(eq(slot.id, slotId)).get();
  /** Resolves `promise`, moving the fake clock a second at a time while it waits. */
  const drive = async <T>(promise: Promise<T>): Promise<T> => {
    let done = false;
    const watched = promise.finally(() => {
      done = true;
    });
    for (let i = 0; i < 200 && !done; i++) {
      await flush();
      if (!done) clock.advance(1000);
    }
    return watched;
  };
  return { ...base, clock, boards, verifier, logger, addBoard, slotRow, drive, consoles, busy };
}

describe("power verification", () => {
  it("gives a slot whose hub keeps VBUS on verdict none, and the board back to the pool", async () => {
    const f = await farm("keeps-vbus");
    const slotId = f.addBoard("c6-000001", 1);
    const outcome = await f.drive(f.verifier.verify(slotId));
    expect(outcome).toEqual<VerifyOutcome>({ kind: "verdict", verdict: "none" });
    expect(f.boards.switched).toEqual(["1-2:1 off", "1-2:1 on"]);
    expect(f.slotRow(slotId)).toMatchObject({ powerBackend: "none", powerVerdict: "none", powerState: "unknown" });
    expect(f.slotRow(slotId)?.powerVerdictAt).not.toBeNull();
    expect(f.boardRow("c6-000001").status).toBe("free");
    const statuses = f.events.filter((event) => event.type === "board.status").map((event) => event.data.status);
    expect(statuses).toEqual(["probing", "free"]);
    expect(f.events.find((event) => event.type === "slot.power")?.data).toEqual({
      slotId,
      power: { backend: "none", verdict: "none", state: "unknown" },
    });
  });

  it("gives a slot whose board restarted verdict per-port and the uhubctl backend, which has real power", async () => {
    const f = await farm("per-port");
    const slotId = f.addBoard("c6-000002", 1);
    f.addBoard("c6-000003", 2);
    const outcome = await f.drive(f.verifier.verify(slotId));
    expect(outcome).toEqual<VerifyOutcome>({ kind: "verdict", verdict: "per-port" });
    const row = f.slotRow(slotId);
    expect(row).toMatchObject({ powerBackend: "uhubctl", powerVerdict: "per-port", powerState: "on" });
    expect(hasPerPortPower(row)).toBe(true);
    if (row === undefined) throw new Error("no slot");
    expect(backendFor(row, f.boards.ports).emulated).toBe(false);
  });

  it("gives a slot whose test dropped a board in another port verdict ganged, without real power", async () => {
    const f = await farm("ganged");
    const slotId = f.addBoard("c6-000004", 1);
    f.addBoard("c6-000005", 2);
    const outcome = await f.drive(f.verifier.verify(slotId));
    expect(outcome).toEqual<VerifyOutcome>({ kind: "verdict", verdict: "ganged" });
    expect(f.slotRow(slotId)).toMatchObject({ powerBackend: "uhubctl", powerVerdict: "ganged" });
    expect(hasPerPortPower(f.slotRow(slotId))).toBe(false);
  });

  it("gives verdict none to a hub that says it switches its ports only together, without switching it", async () => {
    const f = await farm("declares-ganged");
    const slotId = f.addBoard("c6-000006", 1);
    expect(await f.drive(f.verifier.verify(slotId))).toEqual<VerifyOutcome>({ kind: "verdict", verdict: "none" });
    expect(f.boards.switched).toEqual([]);
    expect(f.boardRow("c6-000006").status).toBe("free");
  });

  it("stores no verdict when the switch cannot see or reach the hub: that is the host's problem", async () => {
    const unseen = await farm("unseen");
    const slotId = unseen.addBoard("c6-000010", 1);
    expect(await unseen.drive(unseen.verifier.verify(slotId))).toEqual<VerifyOutcome>({
      kind: "inconclusive",
      reason: "the port switch cannot see hub 1-2",
    });
    expect(unseen.boards.switched).toEqual([]);
    const unreachable = await farm("no-switching");
    const other = unreachable.addBoard("c6-000011", 1);
    expect((await unreachable.drive(unreachable.verifier.verify(other))).kind).toBe("inconclusive");
    expect(unreachable.slotRow(other)?.powerVerdict).toBe("unverified");
    expect(unreachable.events.some((event) => event.type === "slot.power")).toBe(false);
  });

  it("tests no hub with a busy board under it, and holds the free ones during a test", async () => {
    const f = await farm("keeps-vbus");
    const slotId = f.addBoard("c6-000012", 1);
    f.addBoard("c6-000013", 2);
    f.engine.setBoardStatus("c6-000013", "leased");
    expect(await f.drive(f.verifier.verify(slotId))).toEqual<VerifyOutcome>({
      kind: "skipped",
      reason: "board c6-000013 under hub 1-2 is leased",
    });
    expect(f.boards.switched).toEqual([]);
    f.engine.setBoardStatus("c6-000013", "free");
    const during: string[] = [];
    let held: string[] = [];
    f.boards.onAfterOff(() => {
      during.push(f.boardRow("c6-000012").status, f.boardRow("c6-000013").status);
      held = [...f.consoles].sort();
    });
    expect((await f.drive(f.verifier.verify(slotId))).kind).toBe("verdict");
    expect(during).toEqual(["probing", "probing"]);
    // The neighbour's console is held too, so no healthcheck probe resets it during the test.
    expect(held).toEqual(["c6-000012", "c6-000013"]);
    expect(f.consoles.size).toBe(0);
    expect(f.boardRow("c6-000013").status).toBe("free");
    expect(f.boardRow("c6-000013").statusDetail).toBeNull();
  });

  it("leaves a held board alone after the test when the registry probes it meanwhile", async () => {
    const f = await farm("keeps-vbus");
    const slotId = f.addBoard("c6-00001a", 1);
    f.addBoard("c6-00001b", 2);
    // The neighbour went away and came back during the test, and the registry probes it now.
    f.boards.onAfterOff(() => f.engine.setBoardStatus("c6-00001b", "probing"));
    expect((await f.drive(f.verifier.verify(slotId))).kind).toBe("verdict");
    expect(f.boardRow("c6-00001b").status).toBe("probing");
    expect(f.boardRow("c6-00001a").status).toBe("free");
  });

  it("counts for ganged switching only a device that went away while the port was off", async () => {
    const f = await farm("per-port");
    const slotId = f.addBoard("c6-000014", 1);
    f.addBoard("c6-000015", 2);
    // A neighbour that re-enumerates before the switch (the control read) is not the hub's doing.
    f.boards.onOpened((id, count) => {
      if (id === "c6-000014" && count === 1) f.boards.removed(deviceIn("1-2:2"));
    });
    expect(await f.drive(f.verifier.verify(slotId))).toEqual<VerifyOutcome>({ kind: "verdict", verdict: "per-port" });
  });

  it("switches the port back on when the server stops during a test, and stores nothing", async () => {
    const f = await farm("keeps-vbus");
    const slotId = f.addBoard("c6-000016", 1);
    let stopping: Promise<void> | undefined;
    f.boards.onAfterOff(() => {
      expect(f.slotRow(slotId)?.powerState).toBe("off");
      stopping = f.verifier.stop();
    });
    const outcome = await f.drive(f.verifier.verify(slotId));
    await stopping;
    expect(outcome.kind).toBe("inconclusive");
    expect(f.boards.switched).toEqual(["1-2:1 off", "1-2:1 on"]);
    expect(f.slotRow(slotId)).toMatchObject({ powerVerdict: "unverified", powerState: "unknown" });
    expect(f.logger.lines.some((line) => line.message.includes("plug it in again"))).toBe(false);
  });

  it("stops before switching anything when the server stops while a held console is busy", async () => {
    const f = await farm("keeps-vbus");
    const slotId = f.addBoard("c6-00001c", 1);
    f.addBoard("c6-00001d", 2);
    let identifyEnds = () => {};
    f.busy.set(
      "c6-00001d",
      new Promise<void>((resolve) => {
        identifyEnds = resolve;
      }),
    );
    const outcome = f.verifier.verify(slotId);
    await flush();
    await f.verifier.stop();
    expect((await f.drive(outcome)).kind).toBe("inconclusive");
    identifyEnds();
    await flush();
    expect(f.boards.switched).toEqual([]);
    expect(f.boardRow("c6-00001d").status).toBe("free");
  });

  it("switches on after a restart a port a test left off", async () => {
    const f = await farm("keeps-vbus");
    const slotId = f.addBoard("c6-000017", 1);
    f.repo.db.update(slot).set({ powerState: "off" }).where(eq(slot.id, slotId)).run();
    await f.verifier.recover();
    expect(f.boards.switched).toEqual(["1-2:1 on"]);
    expect(f.slotRow(slotId)?.powerState).toBe("unknown");
  });

  it("keeps a re-checked slot from taking its hub's verdict while its own test waits", async () => {
    const f = await farm("keeps-vbus");
    const tested = f.addBoard("c6-000018", 1);
    await f.drive(f.verifier.verify(tested));
    expect(f.slotRow(tested)?.powerVerdict).toBe("none");
    const young = f.addBoard("c6-000019", 2);
    f.boards.resetsOnOpen.add("c6-000019");
    f.verifier.recheck(young);
    f.verifier.start();
    for (let i = 0; i < 300; i++) {
      await flush();
      f.clock.advance(1000);
    }
    // Young twice: no verdict of its own, and none taken from slot 1-2:1 either.
    expect(f.slotRow(young)?.powerVerdict).toBe("unverified");
    expect(f.logger.lines.map((line) => line.message)).toContain(
      "power verification of slot 1-2:2 under c6-000019: no verdict, the board restarts when its port opens, or keeps restarting",
    );
    await f.verifier.stop();
  });

  it("waits once for a board that started a moment ago, then gives no verdict, and never switches the port", async () => {
    const f = await farm("keeps-vbus");
    const slotId = f.addBoard("c6-000007", 1);
    f.boards.resetsOnOpen.add("c6-000007");
    expect(await f.drive(f.verifier.verify(slotId))).toEqual<VerifyOutcome>({
      kind: "skipped",
      reason: "board c6-000007 started 0 s ago",
    });
    expect(await f.drive(f.verifier.verify(slotId))).toEqual<VerifyOutcome>({
      kind: "inconclusive",
      reason: "the board restarts when its port opens, or keeps restarting",
    });
    expect(f.boards.switched).toEqual([]);
    expect(f.slotRow(slotId)?.powerVerdict).toBe("unverified");
    expect(f.boardRow("c6-000007").status).toBe("free");
  });

  it("tests no slot whose board is leased, or that has no board", async () => {
    const f = await farm("keeps-vbus");
    const slotId = f.addBoard("c6-000008", 1);
    f.engine.setBoardStatus("c6-000008", "leased");
    expect((await f.drive(f.verifier.verify(slotId))).kind).toBe("skipped");
    f.boards.slots.delete("c6-000008");
    expect(await f.drive(f.verifier.verify(slotId))).toEqual<VerifyOutcome>({
      kind: "skipped",
      reason: `no board is plugged into slot ${slotId}`,
    });
    expect(f.boards.switched).toEqual([]);
  });

  it("checks a slot again on request: back to unverified at once, then the verdict", async () => {
    const f = await farm("keeps-vbus");
    const slotId = f.addBoard("c6-000009", 1);
    await f.drive(f.verifier.verify(slotId));
    expect(f.slotRow(slotId)?.powerVerdict).toBe("none");
    expect(f.verifier.recheck(slotId)).toEqual({ backend: "none", verdict: "unverified", state: "unknown" });
    expect(f.slotRow(slotId)?.powerVerdict).toBe("unverified");
    for (let i = 0; i < 30 && f.slotRow(slotId)?.powerVerdict === "unverified"; i++) {
      await flush();
      f.clock.advance(1000);
    }
    expect(f.slotRow(slotId)?.powerVerdict).toBe("none");
    expect(f.boards.switched).toEqual(["1-2:1 off", "1-2:1 on", "1-2:1 off", "1-2:1 on"]);
    await f.verifier.stop();
  });

  it("refuses to check an unknown slot or one without a board it can test", async () => {
    const f = await farm("keeps-vbus");
    expect(() => f.verifier.recheck("9-9:9")).toThrow(expect.objectContaining({ code: "not_found" }));
    const slotId = f.addBoard("c6-00000a", 1);
    f.boards.slots.delete("c6-00000a");
    expect(() => f.verifier.recheck(slotId)).toThrow(expect.objectContaining({ code: "board_unavailable" }));
  });

  it("tests one slot per hub on its own, under the board with USB-Serial/JTAG, and gives the others its verdict", async () => {
    const f = await farm("keeps-vbus");
    f.addBoard("esp32-00000b", 1);
    const jtag = f.addBoard("c6-00000c", 2);
    f.boards.types.set("c6-00000c", "usb-serial-jtag");
    f.addBoard("esp32-00000d", 3);
    f.verifier.start();
    for (let i = 0; i < 200 && f.slotRow("1-2:3")?.powerVerdict === "unverified"; i++) {
      await flush();
      f.clock.advance(1000);
    }
    expect(f.boards.switched).toEqual([`${jtag} off`, `${jtag} on`]);
    for (const slotId of ["1-2:1", "1-2:2", "1-2:3"]) expect(f.slotRow(slotId)?.powerVerdict).toBe("none");
    expect(f.events.filter((event) => event.type === "slot.power")).toHaveLength(3);
    await f.verifier.stop();
  });

  it("stops testing a hub on its own once a board did not come back, and says to plug it in again", async () => {
    const f = await farm("keeps-vbus");
    const lost = f.addBoard("c6-00000e", 1);
    f.boards.types.set("c6-00000e", "usb-serial-jtag");
    f.boards.strands.add("c6-00000e");
    f.addBoard("esp32-00000f", 2);
    f.verifier.start();
    for (let i = 0; i < 400; i++) {
      await flush();
      f.clock.advance(1000);
    }
    expect(f.boards.switched).toEqual([`${lost} off`, `${lost} on`]);
    expect(f.slotRow("1-2:1")?.powerVerdict).toBe("unverified");
    expect(f.slotRow("1-2:2")?.powerVerdict).toBe("unverified");
    expect(f.logger.lines.map((line) => line.message)).toContain(
      "power verification: no more automatic tests on hub 1-2; if c6-00000e stays offline, plug it in again",
    );
    await f.verifier.stop();
  });
});
