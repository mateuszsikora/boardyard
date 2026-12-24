import {
  BoardDetailSchema,
  BoardListSchema,
  ErrorBodySchema,
  LeaseSchema,
  NoMatchingBoardDetailsSchema,
  TicketSchema,
} from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { Client } from "../../src/client.ts";
import { Interrupted } from "../../src/context.ts";
import { by, eventually, jsonResponse, requestsTo, startFarm } from "../helpers.ts";

describe("by acquire", () => {
  it("prints a lease object with --json and exits 0", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--json"]);
    expect(result.code).toBe(0);
    const lease = LeaseSchema.parse(JSON.parse(result.stdout));
    expect(lease.items[0]?.board.chip).toBe("esp32c6");
    expect(lease.owner).toEqual({ kind: "token", name: "alice" });
    expect(result.stderr).toContain(`Leased ${lease.items[0]?.board.id} (esp32c6 v0.2) as ${lease.id}`);
    // The request carried an idempotency key, and the version was checked first.
    expect(result.requests[0]?.path).toBe("/api/version");
  });

  it("prints only the lease ID on stdout without --json", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32"]);
    expect(result.code).toBe(0);
    const [lease] = await farm.leasesOf("alice");
    expect(result.stdout).toBe(`${lease?.id}\n`);
  });

  it("exits 3 for a chip no board has and prints the chips that can be leased and the closest boards (AE3)", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32h2"]);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("by: ");
    expect(result.stderr).toContain("chips that can be leased: esp32, esp32c6");
    expect(result.stderr).toContain("closest boards:");
    expect(result.stderr).toMatch(/chip is esp32c6, not esp32h2/);
    const json = await by(farm, ["acquire", "--chip", "esp32h2", "--json"]);
    expect(json.code).toBe(3);
    expect(ErrorBodySchema.parse(JSON.parse(json.stdout)).error.code).toBe("no_matching_board");
  });

  it("exits 3 for an unplugged board asked for by ID, naming it under its own heading", async () => {
    const farm = await startFarm();
    const { body } = await farm.api("GET", "/boards", "alice");
    const c6 = BoardListSchema.parse(body).boards.find((board) => board.chip === "esp32c6");
    if (c6 === undefined) throw new Error("no C6 board");
    farm.devices.unplug("1-2.4");
    await eventually(
      async () =>
        BoardDetailSchema.parse((await farm.api("GET", `/boards/${c6.id}`, "alice")).body).status === "offline",
    );
    const result = await by(farm, ["acquire", "--board", c6.id]);
    expect(result.code).toBe(3);
    expect(result.stderr).toMatch(
      new RegExp(
        `by: Board ${c6.id} is offline \\(last seen \\S+Z\\); a request does not wait for an offline board\\.`,
      ),
    );
    expect(result.stderr).toMatch(
      new RegExp(
        `boards that match but cannot be leased now:\n  ${c6.id} \\(offline, last seen \\S+Z\\): The board is unplugged\\.\n`,
      ),
    );
    expect(result.stderr).toContain("chips that can be leased: esp32\n");
    expect(result.stderr).toContain("hint: details.unavailable names the boards");
    expect(result.stderr).not.toContain("relax the selector");
  });

  it("says how many matching boards it leaves out of the list", async () => {
    const plugs = ["1-2.2", "1-2.3", "1-2.4", "1-2.1.1"].map((usbPath, n) => ({
      usbPath,
      tty: `ttyUSB${n}`,
      chip: "esp32",
      mac: `7c:df:a1:00:00:0${n}`,
    }));
    const farm = await startFarm(plugs);
    for (const { usbPath } of plugs) farm.devices.unplug(usbPath);
    await eventually(async () =>
      BoardListSchema.parse((await farm.api("GET", "/boards", "alice")).body).boards.every(
        (board) => board.status === "offline",
      ),
    );
    const result = await by(farm, ["acquire", "--chip", "esp32"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("4 matching boards are offline");
    expect(result.stderr.match(/The board is unplugged\./g)).toHaveLength(3);
    expect(result.stderr).toContain("\n  and 1 more; by boards lists every board\n");
  });

  it("takes a chip the way Espressif writes it, in --chip and --item", async () => {
    const farm = await startFarm();
    const flag = await by(farm, ["acquire", "--chip", "ESP32-C6", "--json"]);
    expect(LeaseSchema.parse(JSON.parse(flag.stdout)).items[0]?.selector).toEqual({ chip: "esp32c6" });
    const item = await by(farm, ["acquire", "--item", "chip=ESP32", "--json"]);
    expect(LeaseSchema.parse(JSON.parse(item.stdout)).items[0]?.selector).toEqual({ chip: "esp32" });
  });

  it("exits 2 for an --idle-timeout out of its bounds, naming the flag and the bounds as durations", async () => {
    const farm = await startFarm();
    const long = await by(farm, ["acquire", "--chip", "esp32", "--idle-timeout", "2h"]);
    expect(long.code).toBe(2);
    expect(long.stderr).toContain("by: --idle-timeout takes 10s to 30m, not 2h; a lease that may stay idle longer");
    const short = await by(farm, ["acquire", "--chip", "esp32", "--idle-timeout", "5"]);
    expect(short.stderr).toContain("by: --idle-timeout takes 10s to 30m, not 5.\n");
    const until = await by(farm, ["acquire", "--chip", "esp32", "--until", "4h", "--idle-timeout", "2h"]);
    expect(until.code).toBe(2);
    expect(until.stderr).toContain("not 2h; leave it out: with --until, the lease does not end when it is idle.\n");
    expect([...long.requests, ...short.requests, ...until.requests]).toEqual([]);
  });

  it("exits 2 for a malformed selector before sending anything", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--board", "c6-a1b2c3", "--chip", "esp32"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--board");
    expect(result.requests).toEqual([]);
  });

  it("exits 4 with --wait 0 when every matching board is busy, leaving no ticket", async () => {
    const farm = await startFarm();
    await farm.lease("bob", { chip: "esp32c6" });
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--wait", "0"]);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("Every matching board is busy");
    expect(requestsTo(result, "DELETE", "/api/v1/tickets/")).toHaveLength(1);
  });

  it("waits with --wait --json: positions go to stderr and stdout holds one lease object", async () => {
    const farm = await startFarm();
    const held = await farm.lease("bob", { chip: "esp32c6" });
    let released = false;
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--wait", "--json"], {
      onStderr: (text) => {
        if (!released && text.includes("Waiting in the queue: position 1")) {
          released = true;
          void farm.api("DELETE", `/leases/${held.id}`, "bob");
        }
      },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(
      new RegExp(`Waiting in the queue: position 1 \\(ticket [\\w-]+\\)\\. ${held.items[0]?.board.id} is leased\\.\n`),
    );
    // One JSON object and nothing else.
    const lease = LeaseSchema.parse(JSON.parse(result.stdout));
    expect(lease.items[0]?.board.id).toBe(held.items[0]?.board.id);
    expect(lease.claimedAt).not.toBeNull();
    expect(requestsTo(result, "POST", "/api/v1/tickets/").length).toBeGreaterThan(0);
  });

  it("exits 4 when --wait runs out, and leaves no ticket or lease behind", async () => {
    const farm = await startFarm();
    await farm.lease("bob", { chip: "esp32c6" });
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--wait", "1s"]);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("No board was granted within 1 s; the ticket was cancelled.");
    const ticketId = /ticket ([\w-]+)\)/.exec(result.stderr)?.[1] ?? "";
    const ticket = TicketSchema.parse((await farm.api("GET", `/tickets/${ticketId}`, "alice")).body);
    expect(ticket.state).toBe("cancelled");
    expect((await farm.leasesOf("alice")).filter((lease) => lease.ended === null)).toEqual([]);
  });

  it("releases a lease granted while it cancels its ticket", async () => {
    const farm = await startFarm();
    const held = await farm.lease("bob", { chip: "esp32c6" });
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--wait", "1s"], {
      intercept: async (request) => {
        if (request.method !== "DELETE" || !request.path.startsWith("/api/v1/tickets/")) return undefined;
        // The board frees up and the ticket is granted just before the cancel reaches the server.
        const id = request.path.split("/").pop() ?? "";
        await farm.api("DELETE", `/leases/${held.id}`, "bob");
        await eventually(async () => {
          const ticket = TicketSchema.parse((await farm.api("GET", `/tickets/${id}`, "alice")).body);
          return ticket.state === "granted";
        }, 5000);
        return undefined;
      },
    });
    expect(result.code).toBe(4);
    expect(result.stderr).toMatch(/Released lease [\w-]+, granted while the ticket was being cancelled\./);
    const leases = await farm.leasesOf("alice");
    expect(leases).toHaveLength(1);
    expect(leases[0]?.ended?.reason).toBe("released");
  });

  it("exits 3 with no_matching_board when its ticket ends unsatisfiable", { timeout: 15_000 }, async () => {
    const farm = await startFarm();
    await farm.lease("bob", { chip: "esp32c6" });
    let unplugged = false;
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--wait", "--json"], {
      onStderr: (text) => {
        if (!unplugged && text.includes("Waiting in the queue")) {
          unplugged = true;
          // The only C6 leaves the farm; the ticket ends once its board has been gone for 60 s, which the ticker
          // runs through in about 3 s while the heartbeats keep the ticket.
          farm.devices.unplug("1-2.4");
        }
      },
    });
    expect(result.code).toBe(3);
    const body = ErrorBodySchema.parse(JSON.parse(result.stdout));
    expect(body.error.code).toBe("no_matching_board");
    expect(result.stderr).toContain("No board is left for chip=esp32c6; the request ends soon unless one comes back.");
    // The board that went away is named, so the agent can tell the user it is unplugged.
    expect(NoMatchingBoardDetailsSchema.parse(body.error.details).unavailable).toMatchObject([{ status: "offline" }]);
    expect(result.stderr).toContain("boards that match but cannot be leased now:");
  });

  it("exits 1 with server_unreachable when nothing answers, saying on stderr that it tries again", async () => {
    const result = await by({ server: { url: "http://127.0.0.1:9" } }, ["acquire", "--chip", "esp32", "--json"]);
    expect(result.code).toBe(1);
    const problem = "The server at http://127.0.0.1:9 could not be reached: connect ECONNREFUSED 127.0.0.1:9";
    expect(result.stderr.split("\n").slice(0, 3)).toEqual([
      `${problem}; trying again (2 of 3).`,
      `${problem}; trying again (3 of 3).`,
      `by: ${problem}.`,
    ]);
    expect(ErrorBodySchema.parse(JSON.parse(result.stdout)).error.code).toBe("server_unreachable");
  });
});

describe("the version check", () => {
  const OUTDATED = { server: "9.0.0", apis: ["v1"], clients: { min: "9.0.0", below: "9.1.0-0" } };

  it.each([
    [["boards"]],
    [["acquire", "--chip", "esp32"]],
    [["flash", "lease1", "package.json", "--offset", "0x10000"]],
    [["reset", "lease1"]],
    [["power", "lease1", "cycle"]],
    [["release", "lease1"]],
    [["run", "--chip", "esp32", "package.json", "--offset", "0x10000"]],
  ])("makes `by %s` exit 7 against a server outside its range", async (args) => {
    const farm = await startFarm();
    const result = await by(farm, [...args, "--json"], {
      intercept: (request) => (request.path === "/api/version" ? jsonResponse(200, OUTDATED) : undefined),
    });
    expect(result.code).toBe(7);
    expect(ErrorBodySchema.parse(JSON.parse(result.stdout)).error.code).toBe("client_outdated");
    expect(result.stderr).toContain("the server 9.0.0 supports clients from 9.0.0");
    expect(result.stderr).toContain(
      "hint: Install the by of the server's version: npm install -g boardyard@9.0.0 (on npm from 0.2.0),",
    );
    expect(result.requests.map((request) => request.path)).toEqual(["/api/version"]);
  });

  it("refuses a server that does not serve API v1", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["boards"], {
      intercept: (request) =>
        request.path === "/api/version"
          ? jsonResponse(200, { server: "0.0.0", apis: ["v2"], clients: { min: "0.0.0", below: "0.1.0-0" } })
          : undefined,
    });
    expect(result.code).toBe(7);
  });
});

describe("the token", () => {
  it("is asked for before any request that needs one when by has none", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["boards"], { env: { BOARDYARD_TOKEN: "" } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `by: by has no token for the farm at ${new URL(farm.server.url).origin}, and the farm answers only with one.`,
    );
    expect(result.stderr).toContain("hint: Run: by login (an agent asks its user to). In CI, set BOARDYARD_TOKEN");
    expect(result.requests.map((request) => request.path)).toEqual(["/api/version"]);
    const json = await by(farm, ["acquire", "--chip", "esp32", "--json"], { env: { BOARDYARD_TOKEN: "" } });
    expect(ErrorBodySchema.parse(JSON.parse(json.stdout)).error).toMatchObject({ code: "unauthorized" });
    expect(json.requests.map((request) => request.path)).toEqual(["/api/version"]);
  });

  it("is asked for before a WebSocket or an event subscription is opened", () => {
    const client = new Client({
      server: new URL("http://farm.test/"),
      token: null,
      version: "0.0.0",
      signal: new AbortController().signal,
    });
    expect(() => client.webSocket("openTunnel", { params: { id: "lease1" } })).toThrow(
      "by has no token for the farm at http://farm.test, and the farm answers only with one.",
    );
    expect(() => client.subscribe({ onEvent: () => {} })).toThrow("by has no token for the farm");
  });
});

describe("by acquire interrupted", () => {
  it("gives its ticket back and exits 143 on SIGTERM while waiting", async () => {
    const farm = await startFarm();
    await farm.lease("bob", { chip: "esp32c6" });
    const controller = new AbortController();
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--json"], {
      signal: controller.signal,
      onStderr: (text) => {
        if (text.includes("Waiting in the queue") && !controller.signal.aborted) {
          controller.abort(new Interrupted("SIGTERM"));
        }
      },
    });
    expect(result.code).toBe(143);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("by: interrupted by SIGTERM");
    const ticketId = /ticket ([\w-]+)\)/.exec(result.stderr)?.[1] ?? "";
    const ticket = TicketSchema.parse((await farm.api("GET", `/tickets/${ticketId}`, "alice")).body);
    expect(ticket.state).toBe("cancelled");
  });

  it("releases a lease whose request was answered after Ctrl+C", async () => {
    const farm = await startFarm();
    const controller = new AbortController();
    let first = true;
    const result = await by(farm, ["acquire", "--chip", "esp32"], {
      signal: controller.signal,
      intercept: async (request) => {
        if (request.method !== "POST" || request.path !== "/api/v1/leases" || !first) return undefined;
        first = false;
        // The server creates the lease, and Ctrl+C arrives before its answer does.
        await fetch(new URL(request.path, farm.server.url), {
          method: "POST",
          headers: request.headers,
          body: request.body ?? null,
        });
        controller.abort(new Interrupted("SIGINT"));
        return new Promise<Response>(() => {});
      },
    });
    expect(result.code).toBe(130);
    expect(result.stderr).toMatch(/Released lease [\w-]+, granted to the interrupted request\./);
    const creates = requestsTo(result, "POST", "/api/v1/leases");
    expect(creates).toHaveLength(2);
    expect(creates[1]?.headers["Idempotency-Key"]).toBe(creates[0]?.headers["Idempotency-Key"]);
    const leases = await farm.leasesOf("alice");
    expect(leases).toHaveLength(1);
    expect(leases[0]?.ended?.reason).toBe("released");
  });
});
