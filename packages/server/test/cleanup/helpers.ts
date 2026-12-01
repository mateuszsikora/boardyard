// Shared helpers of the cleanup tests (plan U15): partition tables and idle images built in memory, boards that
// answer on their console like the idle firmware, and a lease engine with the real cleanup pipeline on the fake
// driver.

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { BoardActions } from "../../src/cleanup/board-actions.ts";
import { FreeBoardHealthcheck } from "../../src/cleanup/healthcheck.ts";
import type { ConsoleOpener } from "../../src/cleanup/idle-console.ts";
import type { IdleImages } from "../../src/cleanup/idle-firmware.ts";
import { type CleanupBoards, CleanupPipeline } from "../../src/cleanup/pipeline.ts";
import type { FakeClock } from "../../src/clock.ts";
import { board, boardHealth } from "../../src/db/schema.ts";
import type { SerialDevice } from "../../src/devices/topology.ts";
import { withDeadline } from "../../src/drivers/contract.ts";
import { type FakeChip, FakeDriver } from "../../src/drivers/fake.ts";
import type { SerialTransport, TransportHandlers } from "../../src/serial/transport.ts";
import { MemoryLogger } from "../helpers.ts";
import { type BoardSpec, flush, setup } from "../leases/helpers.ts";

export const MB = 1024 * 1024;

/** One entry of a partition table to build. */
export type Entry = { label: string; type: number; subtype: number; offset: number; size: number };

/** The partitions of firmware/idle/partitions.csv. */
export const IDLE_PARTITIONS: Entry[] = [
  { label: "nvs", type: 1, subtype: 2, offset: 0x9000, size: 0x6000 },
  { label: "factory", type: 0, subtype: 0, offset: 0x10000, size: 0x80000 },
  { label: "selftest", type: 1, subtype: 0xff, offset: 0x90000, size: 0x10000 },
];

/** An ESP-IDF partition table: 32-byte entries, the MD5 entry ESP-IDF adds by default, and 0xFF after them. */
export function partitionTable(entries: readonly Entry[], options: { md5?: boolean } = {}): Uint8Array {
  const bytes = new Uint8Array(0xc00).fill(0xff);
  const view = new DataView(bytes.buffer);
  entries.forEach((entry, i) => {
    const at = i * 32;
    bytes.set([0xaa, 0x50, entry.type, entry.subtype], at);
    view.setUint32(at + 4, entry.offset, true);
    view.setUint32(at + 8, entry.size, true);
    bytes.fill(0, at + 12, at + 28);
    bytes.set(Buffer.from(entry.label, "latin1").subarray(0, 16), at + 12);
    view.setUint32(at + 28, 0, true);
  });
  if (options.md5 !== false) {
    const at = entries.length * 32;
    bytes.set([0xeb, 0xeb], at);
    bytes.set(createHash("md5").update(bytes.subarray(0, at)).digest(), at + 16);
  }
  return bytes;
}

/** A merged idle image like `boardyard-idle-<chip>.bin`: a bootloader at 0x0, the table, the app at 0x10000. */
export function idleImage(): Uint8Array {
  const image = new Uint8Array(0x11000).fill(0xff);
  image.fill(0xe9, 0, 0x100);
  image.set(partitionTable(IDLE_PARTITIONS), 0x8000);
  image.fill(0xa1, 0x10000, 0x11000);
  return image;
}

/** Idle images for the four chips, in memory. */
export const fakeImages = (chips = ["esp32", "esp32s3", "esp32c3", "esp32c6"]): IdleImages => ({
  supports: (chip) => chip !== null && chips.includes(chip),
  image: async (chip) => {
    if (!chips.includes(chip)) throw new Error(`no idle firmware image for ${chip}`);
    return idleImage();
  },
});

/** How a board's idle firmware behaves on its console. */
export type IdleBehaviour = {
  /** Whether it prints heartbeats at all. */
  alive: boolean;
  flash: "ok" | "fail";
  sector: number;
  psramMb: number | null;
  identify: "on" | "off";
  /** Whether commands get an answer and a heartbeat; false keeps a caller waiting. */
  answers: boolean;
};

/**
 * Boards that answer on their console like the idle firmware: each open prints one heartbeat, and each command
 * gets `OK` (or the firmware's `ERR`) and a heartbeat with the new state. Commands are recorded.
 */
export class FakeIdleConsoles {
  readonly behaviour = new Map<string, IdleBehaviour>();
  readonly commands: { boardId: string; line: string }[] = [];
  readonly macs = new Map<string, string>();
  opens = 0;
  /** Consoles open now. */
  openNow = 0;

  set(boardId: string, mac: string, change: Partial<IdleBehaviour> = {}): IdleBehaviour {
    const now = this.behaviour.get(boardId) ?? {
      alive: true,
      flash: "ok",
      sector: 3,
      psramMb: null,
      identify: "off",
      answers: true,
    };
    const next = { ...now, ...change };
    this.behaviour.set(boardId, next);
    this.macs.set(boardId, mac);
    return next;
  }

  #line(boardId: string): string {
    const b = this.behaviour.get(boardId);
    if (b === undefined) return "";
    const psram = b.psramMb === null ? "none" : `${b.psramMb}MB`;
    return `BOARDYARD-IDLE v1 chip=esp32c6 mac=${this.macs.get(boardId)} uptime=5 flash=${b.flash} sector=${b.sector} psram=${psram} identify=${b.identify}\r\n`;
  }

  opener(boardId: string): ConsoleOpener {
    return async (handlers: TransportHandlers): Promise<SerialTransport> => {
      this.opens++;
      this.openNow++;
      let open = true;
      const say = (text: string): void => {
        setImmediate(() => {
          if (open) handlers.data(new TextEncoder().encode(text));
        });
      };
      if (this.behaviour.get(boardId)?.alive === true) say(`garbage from the ROM\r\n${this.#line(boardId)}`);
      return {
        path: `console:${boardId}`,
        write: async (data) => {
          const line = new TextDecoder().decode(data).trim();
          this.commands.push({ boardId, line });
          const b = this.behaviour.get(boardId);
          if (b === undefined || !b.alive || !b.answers) return;
          if (/led=none/.test(line)) return say("ERR led=none: this board has no LED to blink\r\n");
          if (line.startsWith("identify on")) b.identify = "on";
          else if (line === "identify off") b.identify = "off";
          say(`OK\r\n${this.#line(boardId)}`);
        },
        purge: async () => {},
        setBaud: async () => {},
        setLines: async () => {},
        close: async () => {
          if (open) this.openNow--;
          open = false;
          handlers.closed(null);
        },
      };
    };
  }
}

/** The USB path of a board in these tests: one per board ID. */
export const pathOf = (boardId: string) => `usb-${boardId}`;

const device = (boardId: string): SerialDevice => ({
  key: `key-${boardId}`,
  slot: "1-2:1",
  hubPath: "1-2",
  port: 1,
  usbPath: pathOf(boardId),
  interfaceNumber: 0,
  interfaceType: "uart",
  vid: "10c4",
  pid: "ea60",
  serial: null,
  product: null,
  manufacturer: null,
  driver: null,
  tty: `/dev/tty-${boardId}`,
  busnum: 1,
  devnum: 1,
});

/**
 * A lease engine whose cleanup is the real pipeline: ESP boards on the fake driver, consoles from
 * FakeIdleConsoles, and idle images in memory.
 */
export async function cleanupFarm(options: { images?: IdleImages } = {}) {
  const base = await setup({ start: false });
  const driver = new FakeDriver();
  const consoles = new FakeIdleConsoles();
  const logger = new MemoryLogger();
  const replaced: string[] = [];
  /** Boards whose cleanup started, in order. */
  const began: string[] = [];
  const images = options.images ?? fakeImages();
  const boards: CleanupBoards = {
    operate: (boardId, operation, timeoutMs, run, signal) =>
      withDeadline(
        base.clock,
        operation,
        timeoutMs,
        (call) => run(driver, { port: `/dev/tty-${boardId}`, device: device(boardId) }, call),
        signal,
      ),
    console: (boardId) => consoles.opener(boardId),
    begin: async (boardId) => {
      began.push(boardId);
      await healthcheck.release(boardId);
      return async () => {};
    },
    replaced: (boardId) => {
      replaced.push(boardId);
      base.engine.setBoardStatus(boardId, "offline");
    },
  };
  const pipeline = new CleanupPipeline({
    repo: base.repo,
    engine: base.engine,
    boards,
    images,
    clock: base.clock,
    logger,
  });
  base.engine.setCleanupHandler(pipeline);
  const healthcheck = new FreeBoardHealthcheck({
    repo: base.repo,
    engine: base.engine,
    pipeline,
    boards,
    images,
    present: () => true,
    clock: base.clock,
    logger,
  });
  base.engine.start();
  const actions = new BoardActions({
    repo: base.repo,
    engine: base.engine,
    pipeline,
    healthcheck,
    boards,
    images,
    clock: base.clock,
  });

  let macs = 0;
  /** An ESP32-C6 with a MAC, a flash size, an eFuse baseline, a health row and a heartbeat that works. */
  const addEsp = (spec: BoardSpec & { flashSize?: number; chipAnswer?: Partial<FakeChip> }) => {
    const id = base.addBoard(spec);
    const mac = `7c:df:a1:00:00:${(++macs).toString(16).padStart(2, "0")}`;
    const flashSize = spec.flashSize ?? 4 * MB;
    base.repo.db
      .update(board)
      .set({ fingerprintValue: mac, flashSize, efuseBaseline: { mac, WR_DIS: "0x00000000" } })
      .where(eq(board.id, id))
      .run();
    base.repo.db.insert(boardHealth).values({ boardId: id, scope: "fingerprint", since: base.clock.now() }).run();
    driver.answer(pathOf(id), {
      chip: spec.chip ?? "esp32c6",
      mac,
      flashSize,
      efuse: { mac, WR_DIS: "0x00000000" },
      ...spec.chipAnswer,
    });
    consoles.set(id, mac);
    return { id, mac };
  };

  /** Resolves once every cleanup has ended, moving the fake clock a second at a time while one waits on it. */
  const settle = async () => {
    let done = false;
    const settled = base.engine.settled().then(() => {
      done = true;
    });
    for (let i = 0; i < 1000 && !done; i++) {
      await flush();
      if (!done) base.clock.advance(1000);
    }
    await settled;
  };

  /** Resolves `promise`, moving the fake clock a second at a time while it waits on it, then settles cleanups. */
  const drive = async <T>(promise: Promise<T>): Promise<T> => {
    let done = false;
    const watched = promise.finally(() => {
      done = true;
    });
    watched.catch(() => {});
    for (let i = 0; i < 1000 && !done; i++) {
      await flush();
      if (!done) base.clock.advance(1000);
    }
    const value = await watched;
    await settle();
    return value;
  };

  const lease = (boardId: string) => {
    const outcome = base.engine.requestLease({ kind: "token", name: "laptop-claude" }, { selector: { boardId } });
    if (outcome.kind !== "lease") throw new Error("expected a lease");
    return outcome.lease.id;
  };
  const release = async (leaseId: string) => {
    base.engine.releaseLease({ kind: "token", name: "laptop-claude" }, leaseId);
    await settle();
  };
  const health = (boardId: string) => {
    const row = base.repo.db.select().from(boardHealth).where(eq(boardHealth.boardId, boardId)).get();
    expect(row).toBeDefined();
    return row as typeof boardHealth.$inferSelect;
  };
  const flash = (boardId: string) => driver.flashOf(pathOf(boardId));
  const ops = () => driver.calls.map((call) => call.op);

  return {
    ...base,
    clock: base.clock as FakeClock,
    driver,
    consoles,
    logger,
    pipeline,
    healthcheck,
    actions,
    replaced,
    began,
    addEsp,
    settle,
    drive,
    lease,
    release,
    health,
    flash,
    ops,
  };
}
