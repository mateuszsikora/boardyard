import { request as httpRequest } from "node:http";
import { type Lease, LeaseSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { itemSelector } from "../../src/args.ts";
import { by, DEFAULT_BOARDS, eventually, type Farm, requestsTo, startFarm } from "../helpers.ts";
import { appFile } from "../images.ts";
import { PyClient } from "../tunnel/py-client.ts";

/** Two ESP32-C6 boards and one ESP32. */
const TWO_C6 = [
  ...DEFAULT_BOARDS.filter((board) => board.chip === "esp32c6"),
  { usbPath: "1-2.1.1", tty: "ttyUSB3", chip: "esp32c6", mac: "7c:df:a1:00:00:04", revision: "v0.2" },
  ...DEFAULT_BOARDS.filter((board) => board.chip === "esp32").slice(0, 1),
];

const portIn = (stderr: string): number | undefined => {
  const match = /rfc2217:\/\/localhost:(\d+)/.exec(stderr);
  return match === null ? undefined : Number(match[1]);
};

/** The JSON body of the lease request `by` sent. */
function leaseRequestBody(result: Awaited<ReturnType<typeof by>>): unknown {
  const [request] = requestsTo(result, "POST", "/api/v1/leases");
  return JSON.parse(String(request?.body));
}

async function leaseTwoC6(farm: Farm): Promise<Lease> {
  const result = await by(farm, ["acquire", "--item", "chip=esp32c6", "--item", "chip=esp32c6", "--json"]);
  return LeaseSchema.parse(JSON.parse(result.stdout));
}

describe("by acquire --item", () => {
  it("leases two C6 boards in one lease, with one tunnel per board", async () => {
    const farm = await startFarm(TWO_C6);
    const result = await by(farm, ["acquire", "--item", "chip=esp32c6", "--item", "chip=esp32c6", "--json"]);
    expect(result.code).toBe(0);
    expect(leaseRequestBody(result)).toEqual({ items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] });
    const lease = LeaseSchema.parse(JSON.parse(result.stdout));
    expect(lease.items.map((item) => item.board.chip)).toEqual(["esp32c6", "esp32c6"]);
    const boardIds = lease.items.map((item) => item.board.id);
    expect(new Set(boardIds).size).toBe(2);
    expect(result.stderr).toContain(
      `Leased ${boardIds[0]} (esp32c6 v0.2), ${boardIds[1]} (esp32c6 v0.2) as ${lease.id}`,
    );

    // Each board gets its own tunnel, chosen with --board.
    const tunnels = boardIds.map((boardId) => {
      let port: number | undefined;
      const done = by(farm, ["attach", lease.id, "--board", boardId], {
        onStderr: (text) => {
          port ??= portIn(text);
        },
      });
      return { boardId, done, port: () => port };
    });
    await eventually(() => tunnels.every((tunnel) => tunnel.port() !== undefined), 5000);
    const ports = tunnels.map((tunnel) => tunnel.port() as number);
    expect(new Set(ports).size).toBe(2);
    const clients = await Promise.all(ports.map((port) => PyClient.open(port)));
    clients.forEach((client, index) => {
      client.write(`to board ${index}`);
    });
    // Each tunnel reaches its own board's serial port.
    const written = (tty: string) => Buffer.from(farm.transports.written(`/dev/${tty}`)).toString();
    await eventually(() => ["ttyUSB2", "ttyUSB3"].every((tty) => /to board \d/.test(written(tty))));
    expect(["ttyUSB2", "ttyUSB3"].map((tty) => written(tty).match(/to board (\d)/)?.[1]).sort()).toEqual(["0", "1"]);

    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const ended = await Promise.all(tunnels.map((tunnel) => tunnel.done));
    expect(ended.map((attached) => attached.code)).toEqual([5, 5]);
  });

  it("names the board and the operation that keep another board of the lease from an operation", async () => {
    const farm = await startFarm(TWO_C6);
    const lease = await leaseTwoC6(farm);
    const [first = "", second = ""] = lease.items.map((item) => item.board.id);
    const release = farm.driver.holdNext("flash");
    const flash = by(farm, ["flash", lease.id, appFile(), "--board", first]);
    await eventually(() => farm.driver.callsOf("flash").length === 1);
    for (const args of [
      ["flash", lease.id, appFile(), "--board", second],
      ["reset", lease.id, "--board", second],
      ["power", lease.id, "cycle", "--board", second],
    ]) {
      const refused = await by(farm, args);
      expect(refused.code).toBe(6);
      expect(refused.stderr).toContain(
        `by: A flash of ${first} is running, and a lease runs one operation at a time.\nhint: Run the operations of a lease one after another, `,
      );
    }
    release();
    expect((await flash).code).toBe(0);
    expect((await by(farm, ["reset", lease.id, "--board", second])).code).toBe(0);
  });

  it("names the board of a flash whose image is still arriving", async () => {
    const farm = await startFarm(TWO_C6);
    const lease = await leaseTwoC6(farm);
    const [first = "", second = ""] = lease.items.map((item) => item.board.id);
    const upload = httpRequest(new URL(`${farm.server.url}/api/v1/leases/${lease.id}/flash`), {
      method: "POST",
      headers: { authorization: "Bearer alice", "content-type": "multipart/form-data; boundary=x" },
    });
    upload.on("error", () => {});
    // `by` sends its fields before the files (imageForm), so the server knows the board from here on.
    upload.write(
      `--x\r\nContent-Disposition: form-data; name="board"\r\n\r\n${first}\r\n--x\r\nContent-Disposition: form-data; name="image"; filename="app.bin"\r\n\r\n`,
    );
    try {
      let refused = await by(farm, ["flash", lease.id, appFile(), "--board", second]);
      for (let tries = 0; tries < 50 && !refused.stderr.includes(first); tries++) {
        refused = await by(farm, ["flash", lease.id, appFile(), "--board", second]);
      }
      expect(refused.code).toBe(6);
      expect(refused.stderr).toContain(`by: A flash of ${first} is running, and a lease runs one operation at a time.`);
    } finally {
      upload.destroy();
    }
  });

  it("sends one --item as a plain selector, and prints only the lease ID on stdout", async () => {
    const farm = await startFarm(TWO_C6);
    const result = await by(farm, ["acquire", "--item", "chip=esp32,allow-efuse-writable"]);
    expect(result.code).toBe(0);
    expect(leaseRequestBody(result)).toEqual({ selector: { chip: "esp32", allowEfuseWritable: true } });
    const [lease] = await farm.leasesOf("alice");
    expect(result.stdout).toBe(`${lease?.id}\n`);
  });

  it("never leases part of the set: with one C6 busy it queues, and --wait 0 leaves nothing behind", async () => {
    const farm = await startFarm(TWO_C6);
    await farm.lease("bob", { chip: "esp32c6" });
    const result = await by(farm, ["acquire", "--item", "chip=esp32c6", "--item", "chip=esp32c6", "--wait", "0"]);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("Every matching board is busy");
    expect(await farm.leasesOf("alice")).toEqual([]);
    expect(requestsTo(result, "DELETE", "/api/v1/tickets/")).toHaveLength(1);
  });

  it("waits for both boards and gets them together", async () => {
    const farm = await startFarm(TWO_C6);
    const held = await farm.lease("bob", { chip: "esp32c6" });
    let released = false;
    const result = await by(farm, ["acquire", "--item", "chip=esp32c6", "--item", "chip=esp32c6", "--json"], {
      onStderr: (text) => {
        if (!released && text.includes("Waiting in the queue: position 1")) {
          released = true;
          void farm.api("DELETE", `/leases/${held.id}`, "bob");
        }
      },
    });
    expect(result.code).toBe(0);
    const lease = LeaseSchema.parse(JSON.parse(result.stdout));
    expect(lease.items).toHaveLength(2);
    expect(lease.items.map((item) => item.board.id)).toContain(held.items[0]?.board.id);
  });

  it("exits 3 when the farm has too few boards for all items at once", async () => {
    const farm = await startFarm(TWO_C6);
    const result = await by(farm, [
      "acquire",
      "--item",
      "chip=esp32c6",
      "--item",
      "chip=esp32c6",
      "--item",
      "chip=esp32c6",
    ]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("The farm has too few boards to serve all 3 items at once.");
  });

  it("refuses a malformed --item with exit 2 before sending anything", async () => {
    const farm = await startFarm(TWO_C6);
    const cases: [string[], string][] = [
      [["--item", "chip=esp32c6", "--chip", "esp32"], "--item cannot be combined with --chip"],
      [
        ["--item", "colour=red"],
        '--item takes chip, family, tag, interface, board and allow-efuse-writable, not "colour"',
      ],
      [["--item", "chip"], "chip needs a value"],
      [["--item", "chip=esp32,chip=esp32c6"], "chip is given twice"],
      [["--item", "board=c6-000001,chip=esp32c6"], "board selects one board by its ID"],
      [["--item", "allow-efuse-writable=yes"], "allow-efuse-writable takes no value"],
      [["--item", "interface=spi"], 'Not a selector (in --item "interface=spi"): interface:'],
      [["--item", "board=c6-000001", "--item", "board=c6-000001"], "--item: A board can be one item only"],
      [Array.from({ length: 9 }, () => ["--item", "chip=esp32c6"]).flat(), "at most 8 boards, not 9 --item"],
    ];
    for (const [args, message] of cases) {
      const result = await by(farm, ["acquire", ...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stderr).toContain(message);
      expect(requestsTo(result, "POST", "/api/v1/leases")).toEqual([]);
    }
  });
});

describe("itemSelector", () => {
  it("reads key=value pairs, repeated tags and a bare allow-efuse-writable", () => {
    expect(itemSelector("chip=esp32c6,tag=psram, tag=bme280@i2c,interface=uart")).toEqual({
      chip: "esp32c6",
      tags: ["psram", "bme280@i2c"],
      interface: "uart",
    });
    expect(itemSelector("board=c6-a1b2c3,allow-efuse-writable")).toEqual({
      boardId: "c6-a1b2c3",
      allowEfuseWritable: true,
    });
    expect(itemSelector("family=sim")).toEqual({ family: "sim" });
  });
});
