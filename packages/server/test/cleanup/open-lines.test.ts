// A board whose UART bridge holds EN low while RTS is asserted (#86), through a running server: the kernel asserts
// DTR and RTS when a tty opens, so the server hears its idle firmware only once it releases them. Cleanup, the
// healthcheck and a lease's recording all open the port and must release them.

import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { boardIdFor } from "../../src/boards/identity.ts";
import { board } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import type { LineState, TransportOpener } from "../../src/serial/transport.ts";
import { eventually, startTestServer } from "../helpers.ts";
import { fakeImages, idleImage } from "./helpers.ts";

const MAC = "7c:df:a1:00:00:86";
const ID = boardIdFor("esp", "esp32s3", { kind: "mac", value: MAC });
const HEARTBEAT = `BOARDYARD-IDLE v1 chip=esp32s3 mac=${MAC} uptime=1 flash=ok sector=1 psram=none identify=off\r\n`;

/**
 * The board's CH340 as a tty: every open asserts both lines, as the kernel does, and the chip prints its idle
 * heartbeat only after RTS is released. `opens` counts the opens, `lines` every change the server made.
 */
function enLowOnRts(state: { opens: number; lines: LineState[] }): TransportOpener {
  return async (options, handlers) => {
    state.opens++;
    let open = true;
    let rts = true;
    const send = (text: string) => setImmediate(() => open && handlers.data(new TextEncoder().encode(text)));
    return {
      path: options.path,
      write: async () => {},
      purge: async () => {},
      setBaud: async () => {},
      setLines: async (lines) => {
        state.lines.push({ ...lines });
        const released = rts && !lines.rts;
        rts = lines.rts;
        if (released) send(`ESP-ROM:esp32s3-20210327\r\n${HEARTBEAT}`);
      },
      close: async () => {
        open = false;
        handlers.closed(null);
      },
    };
  };
}

it("hears the idle firmware of a board whose UART holds it in reset while RTS is asserted", async () => {
  const devices = FakeDeviceSource.uh720();
  const driver = new FakeDriver();
  const usbPath = "1-2.1.3";
  driver.answer(usbPath, { chip: "esp32s3", mac: MAC, flashSize: 16 * 1024 * 1024 });
  devices.plug({ usbPath, vid: "1a86", pid: "7523", tty: "ttyUSB3" });
  const state = { opens: 0, lines: [] as LineState[] };
  const { server } = await startTestServer({
    devices,
    drivers: [driver],
    openTransport: enLowOnRts(state),
    idleImages: fakeImages(),
    pipeline: true,
    healthcheck: false,
  });
  await server.boards.settled();
  driver.flashOf(usbPath).set(idleImage());
  const status = () => server.repo.db.select().from(board).where(eq(board.id, ID)).get()?.status;
  await eventually(() => status() === "free");

  // The healthcheck listens for a heartbeat from the free board; without one it would flash the idle firmware again
  // and, still deaf, put the board in `error`.
  const opens = state.opens;
  await server.healthcheck.check(ID);
  expect(state.opens).toBe(opens + 1);
  expect(state.lines).toEqual([{ dtr: false, rts: false }]);
  expect(driver.callsOf("flash")).toEqual([]);
  expect(status()).toBe("free");

  // A lease that set no lines records the board running.
  const grant = server.engine.requestLease({ kind: "token", name: "laptop-claude" }, { selector: { boardId: ID } });
  if (grant.kind !== "lease") throw new Error("expected a lease");
  const leaseId = grant.lease.id;
  await eventually(async () => {
    const read = await server.recordings.read({ leaseId, boardId: ID, format: "raw" });
    return read.format === "raw" && Buffer.from(read.data, "base64").toString().includes("BOARDYARD-IDLE v1");
  });
  expect(state.lines.at(-1)).toEqual({ dtr: false, rts: false });
});
