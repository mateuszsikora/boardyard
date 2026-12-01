import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FlashResultSchema, LeaseRequestResultSchema } from "@boardyard/shared";
import { afterEach, expect, it, vi } from "vitest";
import { STEP_TIMEOUTS } from "../../../src/cleanup/pipeline.ts";
import { systemClock } from "../../../src/clock.ts";
import { SIM_DEADLINE_FACTOR } from "../../../src/devices/sim/leased-boards.ts";
import type { DriverCall } from "../../../src/drivers/contract.ts";
import { FakeDriver } from "../../../src/drivers/fake.ts";
import { flashTimeoutMs } from "../../../src/leases/board-operations.ts";
import { tempDir } from "../../db/helpers.ts";
import { startTestServer } from "../../helpers.ts";
import { fakeEsp32simSource, installEsp32sim } from "./fake-esp32sim.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

// esptool on a simulated board goes through pyserial's RFC2217 client, about 0.2 s a command: `flash-id` alone
// takes about 30 s there, the whole fingerprint step of a USB board. The simulator's driver calls get longer deadlines.
it("gives the driver calls of a simulated board's lease and cleanup longer deadlines", async () => {
  const dataDir = tempDir("sim-deadlines-");
  await installEsp32sim(dataDir, fakeEsp32simSource());
  vi.stubEnv("PATH", `${dataDir}:${process.env.PATH}`);
  const driver = new FakeDriver();
  const budgets: Record<string, number> = {};
  // The server runs on this clock, so a call's deadline minus its now is the budget the call got.
  const clock = systemClock;
  const budget = (op: string, call: DriverCall) => {
    budgets[op] = call.deadline - clock.monotonic();
  };
  const probe = driver.probe.bind(driver);
  driver.probe = (target, call) => {
    budget("probe", call);
    return probe(target, call);
  };
  const flash = driver.flash.bind(driver);
  driver.flash = (target, image, call, options) => {
    budget("flash", call);
    return flash(target, image, call, options);
  };
  const { server } = await startTestServer({ dataDir, clock, drivers: [driver], pipeline: true, healthcheck: false });
  await mkdir(join(dataDir, "sim-images"));
  await writeFile(join(dataDir, "sim-images", "idle.bin"), "");
  const defined = await fetch(`${server.url}/api/v1/sim-boards`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chip: "esp32", mac: "02:00:00:00:00:01", image: "idle.bin" }),
  });
  expect(defined.status).toBe(201);
  const { id } = (await defined.json()) as { id: string };
  driver.answer(id, { chip: "esp32", mac: "02:00:00:00:00:01" });
  const acquired = await fetch(`${server.url}/api/v1/leases`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ selector: { boardId: id } }),
  });
  expect(acquired.status).toBe(201);
  const grant = LeaseRequestResultSchema.parse(await acquired.json());
  if (grant.kind !== "lease") throw new Error("expected a lease");
  await server.recordings.readyPort(grant.lease.id, id);

  const image = new Uint8Array(64 * 1024);
  const form = new FormData();
  form.append("image", new Blob([image]), "app.bin");
  form.append("offset", "0x10000");
  const flashed = await fetch(`${server.url}/api/v1/leases/${grant.lease.id}/flash`, { method: "POST", body: form });
  const flashBody = await flashed.text();
  expect(flashed.status, flashBody).toBe(200);
  FlashResultSchema.parse(JSON.parse(flashBody));

  const released = await fetch(`${server.url}/api/v1/leases/${grant.lease.id}`, { method: "DELETE" });
  expect(released.status).toBe(200);
  await server.engine.settled();
  expect(driver.callsOf("probe")).toHaveLength(1);

  const slack = 5_000;
  expect(budgets.flash).toBeGreaterThan(SIM_DEADLINE_FACTOR * flashTimeoutMs(image.length) - slack);
  expect(budgets.probe).toBeGreaterThan(SIM_DEADLINE_FACTOR * STEP_TIMEOUTS.fingerprint - slack);
  expect(budgets.probe).toBeLessThanOrEqual(SIM_DEADLINE_FACTOR * STEP_TIMEOUTS.fingerprint);
});
