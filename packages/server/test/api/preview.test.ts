// `WS /api/v1/boards/:id/preview` (plan U25): the owner's read-only serial preview, against the real server with
// the fake device source, driver and transports.

import { once } from "node:events";
import { type PreviewFrame, PreviewFrameSchema } from "@boardyard/shared";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { board } from "../../src/db/schema.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import { eventually, startTestServer } from "../helpers.ts";
import { ALICE, bearerResolver } from "./helpers.ts";

const TTY = "/dev/ttyACM0";

async function setup() {
  const devices = FakeDeviceSource.uh720();
  const usbPath = "1-2.2";
  const mac = "7c:df:a1:00:00:01";
  devices.plug({ usbPath, vid: "303a", pid: "1001", tty: "ttyACM0", serial: mac.toUpperCase() });
  const driver = new FakeDriver().answer(usbPath, { chip: "esp32c6", mac });
  const transports = new FakeTransports();
  const { server } = await startTestServer({
    devices,
    drivers: [driver],
    openTransport: transports.open,
    resolve: bearerResolver,
    healthcheck: false,
  });
  await server.boards.settled();
  const boardId = server.repo.db.select({ id: board.id }).from(board).get()?.id;
  return { server, transports, devices, usbPath, boardId };
}

/** Opens the preview of `boardId` as `name` and collects its frames. */
function open(url: string, boardId: string, name = "owner") {
  // An owner session's upgrade needs the page's own Origin (the CSRF check).
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/api/v1/boards/${boardId}/preview`, {
    headers: { authorization: `Bearer ${name}`, origin: url },
  });
  const frames: PreviewFrame[] = [];
  ws.on("message", (data) => frames.push(PreviewFrameSchema.parse(JSON.parse(String(data)))));
  const text = () =>
    frames
      .filter((frame) => frame.type === "data")
      .map((frame) => frame.text)
      .join("");
  const sources = () => frames.filter((frame) => frame.type === "source");
  return { ws, frames, text, sources };
}

async function refused(url: string, path: string, name: string) {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}${path}`, {
    headers: { authorization: `Bearer ${name}`, origin: url },
  });
  const [, response] = await once(ws, "unexpected-response");
  response.resume();
  return { status: response.statusCode as number, code: response.headers["x-boardyard-error"] };
}

it("shows a leased board's bytes from the lease's port, and opening it does not move the lease's idle deadline", async () => {
  const { server, transports } = await setup();
  const grant = server.engine.requestLease(ALICE, { selector: { chip: "esp32c6" } });
  if (grant.kind !== "lease") throw new Error("expected a lease");
  const leaseId = grant.lease.id;
  const boardId = grant.lease.items[0]?.boardId as string;
  await server.recordings.readyPort(leaseId, boardId);
  const before = server.engine.getLease(leaseId)?.idleExpiresAt;

  const preview = open(server.url, boardId);
  await once(preview.ws, "open");
  await eventually(() => preview.sources().length === 1);
  expect(preview.sources()[0]).toEqual({ type: "source", source: "lease", reason: null });
  // Activity would move the deadline by the time since the grant, at least this long.
  await new Promise((resolve) => setTimeout(resolve, 100));
  // A multibyte character split across two reads arrives whole.
  const bytes = new TextEncoder().encode("I (31) boot: ESP-IDF µ\n");
  transports.emit(TTY, bytes.subarray(0, bytes.length - 2));
  transports.emit(TTY, bytes.subarray(bytes.length - 2));
  await eventually(() => preview.text() === "I (31) boot: ESP-IDF µ\n");
  const data = preview.frames.find((frame) => frame.type === "data");
  expect(data?.type === "data" && Number.isNaN(Date.parse(data.at))).toBe(false);

  // The deadline is computed from the monotonic clock on every read, so it may differ by a millisecond.
  const after = server.engine.getLease(leaseId)?.idleExpiresAt;
  expect(Math.abs(Date.parse(after ?? "") - Date.parse(before ?? ""))).toBeLessThan(25);
  expect(server.engine.getLease(leaseId)?.claimedAt).toBe(grant.lease.claimedAt);
  // Nothing went to the board.
  expect(transports.written(TTY)).toHaveLength(0);
  preview.ws.send("reset");
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(transports.written(TTY)).toHaveLength(0);

  const closed = once(preview.ws, "close");
  preview.ws.close();
  await closed;
  await eventually(() => server.preview.feeds === 0);
});

it("reads a free board's console, gives it up to a lease, and follows the lease's port", async () => {
  const { server, transports, boardId } = await setup();
  if (boardId === undefined) throw new Error("expected a board");
  const preview = open(server.url, boardId);
  await once(preview.ws, "open");
  await eventually(() => preview.sources().length === 1);
  expect(preview.sources()[0]).toEqual({ type: "source", source: "console", reason: null });
  expect(transports.isOpen(TTY)).toBe(true);
  transports.emit(TTY, "BOARDYARD-IDLE v1 chip=esp32c6\r\n");
  await eventually(() => preview.text().includes("BOARDYARD-IDLE"));

  // A second viewer of the same board shares the feed and hears its source at once.
  const second = open(server.url, boardId);
  await once(second.ws, "open");
  await eventually(() => second.sources().length === 1);
  expect(second.sources()[0]).toMatchObject({ source: "console" });
  expect(server.preview.feeds).toBe(1);

  const grant = server.engine.requestLease(ALICE, { selector: { chip: "esp32c6" } });
  if (grant.kind !== "lease") throw new Error("expected a lease");
  await eventually(() => preview.sources().length === 2);
  expect(preview.sources()[1]).toEqual({ type: "source", source: "lease", reason: null });
  await server.recordings.readyPort(grant.lease.id, boardId);
  transports.emit(TTY, "app_main\n");
  await eventually(() => second.text().includes("app_main"));
  for (const each of [preview, second]) each.ws.close();
});

it("says why there is nothing to show for an unplugged board", async () => {
  const { server, devices, usbPath, boardId } = await setup();
  if (boardId === undefined) throw new Error("expected a board");
  devices.unplug(usbPath);
  await eventually(() => !server.boards.isPresent(boardId), 15_000);
  const preview = open(server.url, boardId);
  await once(preview.ws, "open");
  await eventually(() => preview.sources().length === 1);
  expect(preview.sources()[0]).toEqual({ type: "source", source: "none", reason: "absent" });
  preview.ws.close();
}, 20_000);

it("refuses an unknown board and agent tokens, and closes with 1001 at shutdown", async () => {
  const { server, boardId } = await setup();
  if (boardId === undefined) throw new Error("expected a board");
  expect(await refused(server.url, "/api/v1/boards/c6-ffffff/preview", "owner")).toEqual({
    status: 404,
    code: "not_found",
  });
  expect(await refused(server.url, `/api/v1/boards/${boardId}/preview`, "alice")).toEqual({
    status: 403,
    code: "forbidden",
  });
  const preview = open(server.url, boardId);
  await once(preview.ws, "open");
  const closed = once(preview.ws, "close");
  await server.close();
  const [code] = await closed;
  expect(code).toBe(1001);
});
