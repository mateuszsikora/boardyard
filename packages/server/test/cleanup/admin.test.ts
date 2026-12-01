// The owner's board commands end to end: `boardyard admin board …` over the admin socket of a running server, with
// an ESP board on the fake driver whose tty answers like the idle firmware.

import { EXIT_CODES } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { runAdmin } from "../../src/admin/cli.ts";
import { boardIdFor } from "../../src/boards/identity.ts";
import { board, boardHealth, event } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import type { TransportOpener } from "../../src/serial/transport.ts";
import { eventually, startTestServer } from "../helpers.ts";
import { fakeImages, idleImage } from "./helpers.ts";

const MAC = "7c:df:a1:00:00:2a";
const ID = boardIdFor("esp", "esp32c6", { kind: "mac", value: MAC });

async function admin(dataDir: string, ...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runAdmin(args, {
    env: { BOARDYARD_DATA_DIR: dataDir },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

/** A tty that behaves like the idle firmware: a heartbeat when opened and after each command. */
function idleTty(state: { alive: boolean; identify: "on" | "off"; commands: string[] }): TransportOpener {
  return async (_options, handlers) => {
    let open = true;
    const heartbeat = () =>
      setImmediate(() => {
        if (!open || !state.alive) return;
        const line = `BOARDYARD-IDLE v1 chip=esp32c6 mac=${MAC} uptime=9 flash=ok sector=1 psram=none identify=${state.identify}\r\n`;
        handlers.data(new TextEncoder().encode(line));
      });
    heartbeat();
    return {
      path: "tty",
      write: async (data) => {
        const line = new TextDecoder().decode(data).trim();
        state.commands.push(line);
        state.identify = line.startsWith("identify on") ? "on" : "off";
        setImmediate(() => open && handlers.data(new TextEncoder().encode("OK\r\n")));
        heartbeat();
      },
      purge: async () => {},
      setBaud: async () => {},
      setLines: async () => {},
      close: async () => {
        open = false;
        handlers.closed(null);
      },
    };
  };
}

async function farm(dataDir?: string) {
  const devices = FakeDeviceSource.uh720();
  const driver = new FakeDriver();
  const state = { alive: true, identify: "off" as "on" | "off", commands: [] as string[] };
  const usbPath = "1-2.1.3";
  driver.answer(usbPath, { chip: "esp32c6", mac: MAC, flashSize: 4 * 1024 * 1024 });
  devices.plug({ usbPath, vid: "10c4", pid: "ea60", serial: "0001", tty: "ttyUSB0" });
  const started = await startTestServer({
    ...(dataDir === undefined ? {} : { dataDir }),
    devices,
    drivers: [driver],
    openTransport: idleTty(state),
    idleImages: fakeImages(),
    pipeline: true,
    healthcheck: false,
  });
  await started.server.boards.settled();
  driver.flashOf(usbPath).set(idleImage());
  const status = () => started.server.repo.db.select().from(board).where(eq(board.id, ID)).get()?.status;
  await eventually(() => status() === "free");
  return { ...started, driver, state, status };
}

describe("boardyard admin board", () => {
  it("identify c6-… --seconds 30 makes the heartbeat report identify=on, and --off stops it", async () => {
    const { dataDir, state } = await farm();
    const on = await admin(dataDir, "board", "identify", ID, "--seconds", "30");
    expect(on).toEqual({
      code: EXIT_CODES.ok,
      stdout: `Board ${ID} is blinking (led=auto) in slot 1-2.1:3.\n`,
      stderr: "",
    });
    const off = await admin(dataDir, "board", "identify", ID, "--off");
    expect(off.stdout).toBe(`Board ${ID} stopped blinking.\n`);
    expect(state.commands).toEqual(["identify on 30 led=auto", "identify off"]);
  });

  it("refuses identify on a leased board and names its slot", async () => {
    const { dataDir, server } = await farm();
    server.engine.requestLease({ kind: "token", name: "laptop-claude" }, { selector: { boardId: ID } });
    const refused = await admin(dataDir, "board", "identify", ID);
    expect(refused.code).toBe(EXIT_CODES.board_error);
    expect(refused.stderr).toContain(
      `Board ${ID} cannot blink: it is leased, and only a free board blinks. (board_unavailable)`,
    );
    expect(refused.stderr).toContain("hint: It is in slot 1-2.1:3");
  });

  it("checks the options before it asks the server", async () => {
    const { dataDir } = await farm();
    expect((await admin(dataDir, "board", "identify", ID, "--seconds", "0")).stderr).toContain(
      "--seconds must be a whole number from 1 to 600; got 0.",
    );
    expect((await admin(dataDir, "board", "identify", ID, "--off", "--seconds", "5")).code).toBe(EXIT_CODES.usage);
    expect((await admin(dataDir, "board", "clean", ID, "--mode", "erase")).stderr).toContain(
      "--mode must be full, reset or idle; got erase.",
    );
    expect((await admin(dataDir, "board", "retry", ID, "--off")).stderr).toContain(
      "--off is not an option of this command.",
    );
    expect((await admin(dataDir, "status", "--off")).code).toBe(EXIT_CODES.usage);
    expect((await admin(dataDir, "board", "retry")).code).toBe(EXIT_CODES.usage);
  });

  it("retry on an error board re-runs probing and cleanup", async () => {
    const { dataDir, server, driver, status } = await farm();
    server.engine.setBoardStatus(ID, "error", "no_heartbeat");
    driver.calls.length = 0;
    const retried = await admin(dataDir, "board", "retry", ID);
    expect(retried).toEqual({
      code: EXIT_CODES.ok,
      stdout: `Board ${ID} is cleaning: probing and cleanup started.\n`,
      stderr: "",
    });
    await eventually(() => status() === "free");
    expect(driver.calls.map((call) => call.op)).toEqual([
      "probe",
      "readEfuse",
      "readFlash",
      "eraseRegion",
      "eraseRegion",
      "flash",
    ]);
    const health = server.repo.db.select().from(boardHealth).where(eq(boardHealth.boardId, ID)).get();
    expect(health?.cleanups).toBe(1);
  });

  it("disable, enable, clean and flash-test go through the socket", async () => {
    const { dataDir, status } = await farm();
    expect((await admin(dataDir, "board", "disable", ID)).stdout).toBe(
      `Board ${ID} is excluded from the pool (disabled).\n`,
    );
    expect((await admin(dataDir, "board", "enable", ID)).stdout).toBe(`Board ${ID} is in the pool (free).\n`);
    expect((await admin(dataDir, "board", "clean", ID, "--mode", "idle")).stdout).toBe(
      `Board ${ID} is cleaning: cleanup started.\n`,
    );
    await eventually(() => status() === "free");
    const tested = await admin(dataDir, "board", "flash-test", ID);
    expect(tested.code).toBe(EXIT_CODES.ok);
    expect(tested.stdout).toBe(`Board ${ID} passed the deep flash test over 651264 bytes; it is free.\n`);
  });

  it("runs a cleanup a restart left once the first device scan finds the board, without an error first", async () => {
    const first = await farm();
    await first.server.close();
    const { openDatabase } = await import("../../src/db/client.ts");
    const opened = await openDatabase({ dataDir: first.dataDir });
    opened.db.update(board).set({ status: "cleaning", needsCleanup: true }).where(eq(board.id, ID)).run();
    opened.close();

    const second = await farm(first.dataDir);
    expect(second.status()).toBe("free");
    const statuses = second.server.repo.db
      .select()
      .from(event)
      .all()
      .flatMap((row) => (row.type === "board.status" ? [(row.data as { status: string }).status] : []));
    expect(statuses).not.toContain("error");
    // The second server's fake flash starts erased, so this cleanup finds no table and erases it all.
    expect(second.driver.calls.map((call) => call.op)).toEqual(expect.arrayContaining(["readEfuse", "flash"]));
    expect(second.driver.calls.some((call) => call.op === "erase" || call.op === "eraseRegion")).toBe(true);
  });
});
