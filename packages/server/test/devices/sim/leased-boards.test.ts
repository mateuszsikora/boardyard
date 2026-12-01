import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { board, lease, simBoard } from "../../../src/db/schema.ts";
import { LeasedSimBoards } from "../../../src/devices/sim/leased-boards.ts";
import * as source from "../../../src/devices/sim/sim-source.ts";
import { resetOnlyCleanup } from "../../../src/leases/cleanup.ts";
import { startServer } from "../../../src/main.ts";
import { tempDir } from "../../db/helpers.ts";
import { setup } from "../../leases/helpers.ts";

it.each(["startup", "crash"])("ends the lease on simulator %s failure", async (failure) => {
  const dataDir = tempDir("sim-failure-");
  const pidFile = join(dataDir, "pid");
  const binary = join(dataDir, "esp32sim");
  // Exercise actual child exit and WebSocket closure without installing ROMs in unit CI.
  const workingSource = `
    const { WebSocketServer } = require(${JSON.stringify(createRequire(import.meta.url).resolve("ws"))});
    const port = Number(process.argv.at(-1));
    const server = new WebSocketServer({host: "127.0.0.1", port});
    server.on("listening", () => console.error("board UI: http://127.0.0.1:" + port + "/"));
    server.on("connection", ws => {
      require("node:fs").appendFileSync(${JSON.stringify(`${pidFile}.connections`)}, "1");
      ws.send(JSON.stringify({t: "board", chip: "esp32"}));
    });
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  `;
  const install = (code: string) => writeFile(binary, `#!${process.execPath}\n${code}`, { mode: 0o755 });
  await install(failure === "startup" ? 'console.error("bad ROM");process.exit(1)' : workingSource);
  vi.stubEnv("PATH", `${dataDir}:${process.env.PATH}`);
  const server = await startServer(
    {
      dataDir,
      host: "127.0.0.1",
      port: 0,
      insecureOpen: true,
      adminSocket: join(dataDir, "admin.sock"),
      idleFirmwareDir: dataDir,
    },
    { cleanup: resetOnlyCleanup() },
  );
  try {
    await mkdir(join(dataDir, "sim-images"));
    await writeFile(join(dataDir, "sim-images", "idle.bin"), "");
    const define = () =>
      fetch(`${server.url}/api/v1/sim-boards`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chip: "esp32", mac: "02:00:00:00:00:01", image: "idle.bin" }),
      });
    const added = await define();
    expect(added.status).toBe(201);
    const { id } = (await added.json()) as { id: string };
    const acquire = () => server.engine.requestLease({ kind: "token", name: "tester" }, { selector: { boardId: id } });
    const result = acquire();
    if (result.kind !== "lease") throw new Error("expected lease");
    await server.recordings.readyPort(result.lease.id, id);
    if (failure === "crash") {
      expect(await readFile(`${pidFile}.connections`, "utf8")).toBe("1");
      const [first, second] = await Promise.all([server.sims.driverPort(id), server.sims.driverPort(id)]);
      expect(first).toMatch(/^rfc2217:/);
      expect(second).toBe(first);
      expect(await readFile(`${pidFile}.connections`, "utf8")).toBe("11");
      process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
    }
    await vi.waitFor(() => expect(server.repo.db.select().from(board).get()).toMatchObject({ status: "error" }));
    expect(server.repo.db.select().from(lease).get()).toMatchObject({ endReason: "board_error" });
    expect(await server.sims.driverPort(id)).toBeUndefined();
    await install(workingSource);
    const statuses: string[] = [];
    server.engine.scheduler.subscribe((event) => {
      if (event.type === "board.status") statuses.push(event.data.status);
    });
    const removed = await fetch(`${server.url}/api/v1/sim-boards/${id}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect((await define()).status).toBe(201);
    await server.engine.settled();
    expect(statuses).toEqual(["offline", "cleaning", "free"]);
    const recovered = acquire();
    if (recovered.kind !== "lease") throw new Error("expected recovered lease");
    const uart = await server.recordings.readyPort(recovered.lease.id, id);
    expect(uart?.state).toBe("open");
    if (!uart) throw new Error("missing UART");
    const marker = vi.spyOn(uart, "mark");
    uart.setLines({ dtr: false, rts: true });
    uart.setLines({ dtr: true, rts: false });
    await vi.waitFor(() => expect(marker).toHaveBeenCalledWith("reset", "bootloader"));
  } finally {
    await server.close();
    vi.unstubAllEnvs();
  }
});

it("shares an in-flight startup and suppresses its failure after release", async () => {
  const { repo, dataDir, addBoard } = await setup();
  const id = addBoard({ id: "sim-unit", family: "sim" });
  repo.db.insert(simBoard).values({ id, chip: "esp32", mac: "02:00:00:00:00:01", image: "idle.bin" }).run();
  const start = Promise.withResolvers<Awaited<ReturnType<typeof source.startSimBoard>>>();
  const spawn = vi.spyOn(source, "startSimBoard").mockReturnValue(start.promise);
  const failed = vi.fn();
  const sims = new LeasedSimBoards(repo.db, dataDir, failed);
  try {
    const open = () => sims.open({ path: `sim:${id}`, baud: 115200 }, { data: vi.fn(), closed: vi.fn() });
    const result = Promise.allSettled([open(), open()]);
    const released = sims.release(id);
    expect(spawn).toHaveBeenCalledTimes(1);
    start.reject(new Error("startup aborted"));
    expect((await result).map((each) => each.status)).toEqual(["rejected", "rejected"]);
    await released;
    expect(failed).not.toHaveBeenCalled();
    expect(await sims.driverPort(id)).toBeUndefined();
  } finally {
    spawn.mockRestore();
  }
});
