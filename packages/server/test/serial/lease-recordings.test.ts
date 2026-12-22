import { LeaseRequestResultSchema, LeaseSchema } from "@boardyard/shared";
import { afterEach, expect, it, vi } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { FakeDeviceSource } from "../../src/devices/fake-source.ts";
import type { UsbReset } from "../../src/devices/usb-reset.ts";
import { FakeDriver } from "../../src/drivers/fake.ts";
import { FakeTransports } from "../../src/serial/fake-transport.ts";
import { logCapOf } from "../../src/serial/lease-recordings.ts";
import { readLog } from "../../src/serial/log-reader.ts";
import { SqliteSegmentIndex } from "../../src/serial/segment-index.ts";
import { eventually, startTestServer, TEST_PRINCIPAL } from "../helpers.ts";

const tty = "/dev/ttyACM0";

async function start(
  transports: Pick<FakeTransports, "open">,
  options: { dataDir?: string; clock?: FakeClock; usbReset?: UsbReset } = {},
) {
  const devices = FakeDeviceSource.uh720();
  const usbPath = "1-2.2";
  const mac = "7c:df:a1:00:00:01";
  devices.plug({ usbPath, vid: "303a", pid: "1001", tty: "ttyACM0", serial: mac.toUpperCase() });
  const drivers = [new FakeDriver().answer(usbPath, { chip: "esp32c6", mac })];
  const result = await startTestServer({
    ...options,
    devices,
    drivers,
    openTransport: transports.open,
  });
  await result.server.boards.settled();
  return { ...result, devices };
}

async function grantLease(url: string) {
  const response = await fetch(`${url}/api/v1/leases`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ selector: { chip: "esp32c6" } }),
  });
  expect(response.status).toBe(201);
  const grant = LeaseRequestResultSchema.parse(await response.json());
  if (grant.kind !== "lease") throw new Error("expected a lease");
  const boardId = grant.lease.items[0]?.board.id;
  if (!boardId) throw new Error("missing board");
  return { leaseId: grant.lease.id, boardId };
}

afterEach(() => vi.restoreAllMocks());

async function failFirstInsert() {
  const transports = new FakeTransports();
  const clock = new FakeClock();
  const { server } = await start(transports, { clock });
  const add = vi.spyOn(SqliteSegmentIndex.prototype, "add").mockImplementationOnce(() => {
    throw new Error("SQLITE_BUSY");
  });
  const { leaseId, boardId } = await grantLease(server.url);
  const read = () => server.recordings.read({ leaseId, boardId, format: "raw" });
  expect(await read()).toMatchObject({ data: "", cursor: "c_0" });
  expect(add).toHaveBeenCalledTimes(1);
  expect(transports.isOpen(tty)).toBe(false);
  return { server, clock, transports, add, leaseId, boardId, read };
}

it("cancels the pending recording retry when the HTTP lease ends", async () => {
  const { server, clock, transports, add, leaseId, read } = await failFirstInsert();
  expect((await fetch(`${server.url}/api/v1/leases/${leaseId}`, { method: "DELETE" })).ok).toBe(true);
  clock.advance(5000);
  await read();
  expect(add).toHaveBeenCalledTimes(1);
  expect(transports.calls).toEqual([]);
});

it.each(["the lease", "the server"] as const)("cancels a USB reset under way when %s ends (#194)", async (ends) => {
  let signal: AbortSignal | undefined;
  const usbReset: UsbReset = (_device, given) => {
    signal = given;
    // As the real one: it ends early only when it is cancelled.
    return new Promise((resolve) => given?.addEventListener("abort", () => resolve("unchanged"), { once: true }));
  };
  const open = () => Promise.reject(new Error(`Input/output error, cannot open ${tty}`));
  const { server } = await start({ open }, { usbReset });
  const { leaseId, boardId } = await grantLease(server.url);
  await eventually(() => signal !== undefined);
  expect(signal?.aborted).toBe(false);
  if (ends === "the server") await server.close();
  else {
    expect((await fetch(`${server.url}/api/v1/leases/${leaseId}`, { method: "DELETE" })).ok).toBe(true);
    await server.recordings.released(boardId);
  }
  expect(signal?.aborted).toBe(true);
});

it.each(["timer", "device arrival"] as const)(
  "starts recording the same lease after a failed first segment insert on %s",
  async (trigger) => {
    const { server, clock, transports, add, leaseId, boardId, read } = await failFirstInsert();
    if (trigger === "device arrival") {
      const device = server.boards.preferredInterface(boardId);
      if (!device) throw new Error("missing interface");
      server.recordings.interfaceChanged(boardId, device, true);
    } else {
      clock.advance(1000);
    }
    await read();
    expect(server.recordings.port(leaseId, boardId)?.state).toBe("open");
    transports.emit(tty, "recovered\n");
    clock.advance(1000);
    expect(await read()).toMatchObject({ data: Buffer.from("recovered\n").toString("base64") });
    expect(add).toHaveBeenCalledTimes(2);
    expect(transports.calls.filter((c) => c.op === "open")).toHaveLength(1);
  },
);

it("records an HTTP lease without a tunnel, resumes after a restart and finalizes on release", async () => {
  const transports = new FakeTransports();
  const first = await start(transports);
  const { leaseId, boardId } = await grantLease(first.server.url);
  await eventually(() => transports.isOpen(tty));
  const port = first.server.recordings.port(leaseId, boardId);
  expect(port?.setBaud(230400)).toBe(true);
  expect(port?.setLines({ dtr: true, rts: false })).toBe(true);
  await port?.settled();
  transports.emit(tty, "before reboot\n");
  const lease = LeaseSchema.parse(await (await fetch(`${first.server.url}/api/v1/leases/${leaseId}`)).json());
  const since = lease.items[0]?.logCursor;
  if (!since) throw new Error("missing log cursor");
  expect(since).not.toBe("c_0");
  expect(await first.server.recordings.read({ leaseId, boardId, since, format: "raw" })).toMatchObject({ data: "" });
  await first.server.close();
  expect(transports.isOpen(tty)).toBe(false);
  const { server, dataDir, devices } = await start(transports, { dataDir: first.dataDir });
  await eventually(() => transports.isOpen(tty));
  expect(transports.calls.filter((c) => c.op === "lines")).toEqual([]);
  expect(transports.calls.slice(-1)).toEqual([{ path: tty, op: "open", baud: 230400 }]);
  transports.emit(tty, "after reboot\n");
  devices.unplug("1-2.2");
  await eventually(() => !transports.isOpen(tty));
  devices.plug({
    usbPath: "1-2.2",
    vid: "cafe",
    pid: "4001",
    ttys: [{ name: "ttyACM3", interfaceNumber: 2, driver: "cdc_acm" }],
  });
  await eventually(() => transports.isOpen("/dev/ttyACM3"));
  transports.emit("/dev/ttyACM3", "firmware CDC\n");
  const release = await fetch(`${server.url}/api/v1/leases/${leaseId}`, { method: "DELETE" });
  expect(release.ok).toBe(true);
  const index = new SqliteSegmentIndex(server.repo.db);
  await eventually(() => index.list(leaseId, boardId).every((s) => s.endedAt !== null));
  expect(transports.isOpen(tty)).toBe(false);
  const options = { index, dataDir, leaseId, boardId, format: "lines" as const, ended: true };
  const all = await readLog(options);
  const after = await readLog({ ...options, since });
  const entries = [
    expect.objectContaining({ marker: "restart" }),
    expect.objectContaining({ text: "after reboot" }),
    expect.objectContaining({ marker: "interface_changed", detail: "/dev/ttyACM0 disconnected" }),
    expect.objectContaining({ marker: "interface_changed", detail: "/dev/ttyACM3 (usb-cdc)" }),
    expect.objectContaining({ text: "firmware CDC" }),
  ];
  expect(all).toMatchObject({
    entries: [
      expect.objectContaining({ marker: "baud" }),
      expect.objectContaining({ text: "before reboot" }),
      ...entries,
    ],
  });
  expect(after).toMatchObject({ entries });
});

it("opens the lease's port only once the healthcheck has given the board's console back", async () => {
  const transports = new FakeTransports();
  const { server } = await start(transports);
  let giveBack = () => {};
  const release = vi
    .spyOn(server.healthcheck, "release")
    .mockImplementation(() => new Promise<void>((resolve) => (giveBack = resolve)));
  const { leaseId, boardId } = await grantLease(server.url);
  await eventually(() => release.mock.calls.some(([id]) => id === boardId));
  // The console (a check, identify, the owner's preview) still closes: the tty stays shut.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(transports.isOpen(tty)).toBe(false);
  giveBack();
  expect((await server.recordings.readyPort(leaseId, boardId))?.state).toBe("open");
  expect(transports.isOpen(tty)).toBe(true);
});

it("caps the log of a long lease with logs.longLeaseMaxBytes, read at each use, and no other lease's", async () => {
  const transports = new FakeTransports();
  const { server } = await start(transports);
  const { leaseId } = await grantLease(server.url);
  expect(logCapOf(server.repo, leaseId)).toBeUndefined();
  server.engine.releaseLease(TEST_PRINCIPAL.owner, leaseId);
  await server.engine.settled();
  const response = await fetch(`${server.url}/api/v1/leases`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      selector: { chip: "esp32c6" },
      mode: "long",
      until: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  });
  const grant = LeaseRequestResultSchema.parse(await response.json());
  if (grant.kind !== "lease") throw new Error("expected a lease");
  const cap = logCapOf(server.repo, grant.lease.id);
  expect(cap?.()).toBe(1_000_000_000);
  server.repo.setSetting("logs.longLeaseMaxBytes", 5_000_000, new Date());
  expect(cap?.()).toBe(5_000_000);
});
