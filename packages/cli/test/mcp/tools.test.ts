// The tools of `by mcp` (plan U33) against the real server with the fake driver: an MCP client of the official SDK
// talks to createMcpServer() over an in-memory transport, and every answer is also checked against the tool's output
// schema, which tools/list leaves out. The session measures the agent's activity with the server's fake clock.

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { EspResetDetector } from "@boardyard/server/src/tunnel/esp-reset-detector.ts";
import { createToken, firstRun, call as rawCall } from "@boardyard/server/test/auth/helpers.ts";
import {
  BoardyardError,
  type ErrorDetail,
  ErrorDetailSchema,
  EventListSchema,
  FlashResultSchema,
  LeaseListSchema,
  LeaseSchema,
  type LogRead,
  PowerResultSchema,
  ResetResultSchema,
  TicketSchema,
  TokenListSchema,
} from "@boardyard/shared";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Client, type FetchLike } from "../../src/client.ts";
import { CONFIG_PATH, readConfigFile } from "../../src/config.ts";
import { type Context, Interrupted } from "../../src/context.ts";
import { httpFetch } from "../../src/http.ts";
import { CLIENT_VERSION } from "../../src/main.ts";
import { type BoardyardMcp, createMcpServer, TOOLS } from "../../src/mcp/server.ts";
import { AcquireResultSchema, MyLeasesSchema } from "../../src/mcp/tools/leases.ts";
import { ReadSerialResultSchema, WriteSerialResultSchema } from "../../src/mcp/tools/serial.ts";
import { TunnelResultSchema } from "../../src/mcp/tools/tunnels.ts";
import { Output } from "../../src/output.ts";
import { limitCapture } from "../../src/serial-log.ts";
import {
  BANNER,
  by,
  DEFAULT_BOARDS,
  eventually,
  type Farm,
  FIRST_BOOT,
  startFarm,
  tempDir,
  WARM_BOOT,
} from "../helpers.ts";
import { appFile, appImage, oversizedFile } from "../images.ts";

const open: BoardyardMcp[] = [];
afterEach(async () => {
  for (const mcp of open.splice(0)) await mcp.close();
});

const realSleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `check` every 20 ms until it returns a value, and fails after `timeoutMs`. */
async function until<T>(check: () => Promise<T | undefined> | T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await realSleep(20);
  }
}

/**
 * An agent connected to a new `by mcp` of the token `as`, with what the server wrote to stderr. `home` makes it read
 * its token again from that home's config.toml, as `by mcp` does with a token from the file. Each one is its own
 * agent session, as `by mcp` is without BOARDYARD_SESSION, unless `session` names one.
 */
async function agent(
  farm: Farm,
  as: string | null = "alice",
  fetch?: FetchLike,
  home?: string,
  session: string = randomUUID(),
) {
  const notes: string[] = [];
  const controller = new AbortController();
  const ctx: Context = {
    client: new Client({
      server: new URL(`${farm.server.url}/`),
      token: as,
      version: CLIENT_VERSION,
      agentSession: session,
      signal: controller.signal,
      onNote: (text) => notes.push(text),
      ...(fetch === undefined ? {} : { fetch }),
      ...(home === undefined
        ? {}
        : {
            tokenSource: "config" as const,
            reloadToken: async () => (await readConfigFile(join(home, CONFIG_PATH), process.platform))?.token ?? null,
          }),
    }),
    out: new Output({ stdout: () => {}, stderr: (text) => notes.push(text) }, false),
    signal: controller.signal,
    cwd: process.cwd(),
    heartbeatCapMs: 200,
    cleanupTimeoutMs: 10_000,
    childStdio: "pipe",
    tunnel: { delays: [50, 100, 200] },
  };
  const mcp = createMcpServer(ctx, { version: CLIENT_VERSION, now: () => farm.clock.now().getTime() });
  open.push(mcp);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverSide);
  const client = new McpClient({ name: "test-agent", version: "1.0.0" });
  await client.connect(clientSide);
  /** Calls a tool that must succeed, and parses its structured content with `schema`. */
  async function call<S extends z.ZodType>(
    name: string,
    args: Record<string, unknown>,
    schema: S,
  ): Promise<z.output<S>> {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual(result.structuredContent);
    // Parsing drops a field the tool's output schema does not declare, so equality finds one.
    expect(TOOLS.find((tool) => tool.name === name)?.output.parse(result.structuredContent)).toEqual(
      result.structuredContent,
    );
    return schema.parse(result.structuredContent);
  }

  /** Calls a tool that must fail, and returns its error body. */
  async function fail(name: string, args: Record<string, unknown>): Promise<ErrorDetail> {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    return z.object({ error: ErrorDetailSchema }).parse(JSON.parse(text)).error;
  }

  return { mcp, client, call, fail, notes, ctx };
}

/** The ticket as the server has it, read as its owner without a heartbeat. */
async function ticketOf(farm: Farm, id: string, as = "alice") {
  return TicketSchema.parse((await farm.api("GET", `/tickets/${id}`, as)).body);
}

describe("by mcp: the tool list", () => {
  it("lists the tools of KTD19 with object schemas for their input, and no output schemas", async () => {
    const farm = await startFarm();
    const { client } = await agent(farm);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_boards",
      "get_board",
      "get_events",
      "acquire",
      "wait_ticket",
      "get_lease",
      "list_my_leases",
      "renew",
      "release",
      "flash",
      "reset",
      "power",
      "read_serial",
      "write_serial",
      "open_tunnel",
      "close_tunnel",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool).not.toHaveProperty("outputSchema");
    }
    // What an agent's context carries for the whole session; with output schemas it was 208 KB.
    expect(JSON.stringify(tools).length).toBeLessThan(32_000);
    const acquire = tools.find((tool) => tool.name === "acquire");
    expect(acquire?.description).toContain("Build your firmware BEFORE you acquire");
    expect(acquire?.description).toContain("up to 30 minutes");
    expect(acquire?.description).toContain("never renews a lease in the background");
    expect(acquire?.description).toContain("call `renew` before a long build");
    expect(acquire?.description).toContain("pass `until` for a long lease");
    expect(acquire?.inputSchema.properties).toHaveProperty("until");
    expect(TOOLS).toHaveLength(tools.length);
  });

  it("answers bad arguments and unknown tools with an invalid_request error body", async () => {
    const farm = await startFarm();
    const { fail } = await agent(farm);
    const bad = await fail("read_serial", { leaseId: "l_1", maxBytes: 0 });
    expect(bad).toMatchObject({ code: "invalid_request", retryable: false });
    expect(bad.message).toContain("maxBytes");
    const unknown = await fail("frobnicate", {});
    expect(unknown.code).toBe("invalid_request");
    const pattern = await fail("read_serial", { leaseId: "l_1", since: "c_1", untilPattern: "(" });
    expect(pattern.message).toContain("untilPattern is not a regular expression");
  });
});

describe("by mcp: the size of a capture", () => {
  const TTY = "/dev/ttyUSB0";
  /** 2000 lines of 30 characters and their line endings: 64,000 bytes. */
  const CHATTER = Array.from({ length: 2000 }, (_, i) => `chatter ${String(i).padStart(22, "0")}`);

  /** A lease of the ESP32, whose firmware prints `text` after its boot log on every reset. */
  async function chattyLease(
    farm: Farm,
    call: Awaited<ReturnType<typeof agent>>["call"],
    text: string | Uint8Array = `${CHATTER.join("\r\n")}\r\n`,
  ): Promise<string> {
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const detector = new EspResetDetector();
    farm.transports.listen((event) => {
      if (event.path !== TTY || event.op !== "lines" || detector.change(event.lines) !== "run") return;
      farm.transports.emit(TTY, text);
    });
    return LeaseSchema.parse(lease).id;
  }

  const linesOf = (log: LogRead | undefined) =>
    log?.format === "lines" ? log.entries.flatMap((entry) => (entry.kind === "line" ? [entry.text] : [])) : [];
  const bytesOf = (lines: string[]) => lines.reduce((sum, line) => sum + line.length + 1, 0);

  it.each([
    ["flash", () => ({ image: appFile() }), FlashResultSchema],
    ["reset", () => ({}), ResetResultSchema],
    ["power", () => ({ action: "cycle" }), PowerResultSchema],
  ] as const)("%s returns the first 8192 bytes and the cursor for the rest", async (tool, args, schema) => {
    const farm = await startFarm();
    const { call } = await agent(farm);
    const leaseId = await chattyLease(farm, call);
    const { capture } = await call(tool, { leaseId, ...args(), capture: 2 }, schema);
    const start = linesOf(capture?.log);
    expect(capture?.log.truncated).toBe(true);
    expect(start).toContain(BANNER);
    expect(start).toContain(CHATTER[0]);
    expect(bytesOf(start)).toBeLessThanOrEqual(8192);
    expect(bytesOf(start)).toBeGreaterThan(7500);

    const rest = await call(
      "read_serial",
      { leaseId, since: capture?.log.cursor, maxBytes: 1_048_576 },
      ReadSerialResultSchema,
    );
    // Nothing is lost and nothing comes twice where the capture was cut.
    expect([...start, ...linesOf(rest.log)].filter((line) => line.startsWith("chatter"))).toEqual(CHATTER);
  });

  it("returns the whole capture with a maxBytes it fits in, and exactly maxBytes of a raw one", async () => {
    const farm = await startFarm();
    const { call } = await agent(farm);
    const leaseId = await chattyLease(farm, call);
    const whole = await call("reset", { leaseId, capture: 2, maxBytes: 100_000 }, ResetResultSchema);
    expect(whole.capture?.log.truncated).toBe(false);
    expect(linesOf(whole.capture?.log)).toEqual(expect.arrayContaining([BANNER, ...CHATTER]));

    const raw = await call("reset", { leaseId, capture: 2, format: "raw", maxBytes: 100 }, ResetResultSchema);
    const log = raw.capture?.log;
    expect(log?.truncated).toBe(true);
    const data = Buffer.from(log?.format === "raw" ? log.data : "", "base64");
    expect(data).toHaveLength(100);
    expect(data.toString()).toContain(BANNER);
  });

  it("answers with the start of the capture and its first cursor when the rest cannot be read again", async () => {
    const farm = await startFarm();
    const { call } = await agent(farm, "alice", async (url, init) => {
      if (url.pathname.endsWith("/log")) {
        return Response.json(new BoardyardError("lease_ended", { reason: "revoked_by_user" }).toBody(), {
          status: 410,
        });
      }
      return fetch(url, init);
    });
    const leaseId = await chattyLease(farm, call);
    const lines = await call("reset", { leaseId, capture: 2, maxBytes: 1000 }, ResetResultSchema);
    const start = linesOf(lines.capture?.log);
    expect(start).toContain(BANNER);
    expect(bytesOf(start)).toBeLessThanOrEqual(1000);
    expect(bytesOf(start)).toBeGreaterThan(900);
    expect(lines.capture?.log).toMatchObject({ truncated: true, cursor: lines.capture?.from });

    const raw = await call("reset", { leaseId, capture: 2, format: "raw", maxBytes: 100 }, ResetResultSchema);
    const log = raw.capture?.log;
    expect(log).toMatchObject({ truncated: true, cursor: raw.capture?.from });
    expect(Buffer.from(log?.format === "raw" ? log.data : "", "base64")).toHaveLength(100);
  });

  it.each([
    ["empty lines", "\n", ""],
    ["empty lines with CRLF", "\r\n", ""],
    ["lines of one character", ".\n", "."],
    ["lines of one byte that is not UTF-8", Buffer.from([0xff, 0x0a]), "\uFFFD"],
  ])("bounds the whole answer for %s, in a capture and in read_serial", async (_, line, text) => {
    const count = 3000;
    const farm = await startFarm();
    const { call } = await agent(farm);
    const chatter = Buffer.concat(Array.from({ length: count }, () => Buffer.from(line)));
    const leaseId = await chattyLease(farm, call, chatter);
    const reset = await call("reset", { leaseId, capture: 2 }, ResetResultSchema);
    // 4 characters of JSON per byte of maxBytes, and the fields around the entries.
    expect(JSON.stringify(reset).length).toBeLessThan(4 * 8192 + 1000);
    const start = linesOf(reset.capture?.log);
    expect(start).toContain(BANNER);
    expect(start.length).toBeGreaterThan(100);
    expect(reset.capture?.log.truncated).toBe(true);

    const read = await call("read_serial", { leaseId, since: reset.capture?.log.cursor }, ReadSerialResultSchema);
    expect(JSON.stringify(read).length).toBeLessThan(4 * 8192 + 1000);
    expect(read.log.truncated).toBe(true);
    const rest = await call(
      "read_serial",
      { leaseId, since: read.log.cursor, maxBytes: 1_048_576 },
      ReadSerialResultSchema,
    );
    const all = [...start, ...linesOf(read.log), ...linesOf(rest.log)];
    expect(all.slice(all.indexOf(FIRST_BOOT) + 1)).toEqual(Array.from({ length: count }, () => text));
  });

  it("keeps a wait for a pattern and the last lines within the size of the answer", async () => {
    const farm = await startFarm();
    const { call } = await agent(farm);
    const leaseId = await chattyLease(farm, call, `${"\n".repeat(3000)}READY\n`);
    const { logCursor } = await call("reset", { leaseId, capture: 1 }, ResetResultSchema);
    const args = { leaseId, since: logCursor, untilPattern: "READY" };
    const read = await call("read_serial", args, ReadSerialResultSchema);
    const last = await call("read_serial", { leaseId, tail: 2000 }, ReadSerialResultSchema);
    expect(read.matched).toBe(true);
    for (const { log } of [read, last]) {
      expect(log).toMatchObject({ omitted: true, truncated: false });
      expect(linesOf(log).at(-1)).toBe("READY");
      expect(linesOf(log).length).toBeGreaterThan(100);
      expect(JSON.stringify(log).length).toBeLessThan(4 * 8192 + 1000);
    }
    const whole = await call("read_serial", { ...args, maxBytes: 100_000 }, ReadSerialResultSchema);
    expect(whole).toMatchObject({ matched: true, log: { omitted: false } });
  });

  it("answers in time with the start of the capture when the server does not answer the second read", async () => {
    const farm = await startFarm();
    let aborted = 0;
    const { call, ctx } = await agent(farm, "alice", (url, init) => {
      if (!url.pathname.endsWith("/log")) return fetch(url, init);
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => {
          aborted++;
          reject(init.signal?.reason);
        });
      });
    });
    const leaseId = await chattyLease(farm, call);
    const { boardId, capture } = await call("reset", { leaseId, capture: 2, maxBytes: 100_000 }, ResetResultSchema);
    if (capture === null) throw new Error("expected a capture");
    const options = { leaseId, board: boardId, capture, maxBytes: 1000 };
    const never = new AbortController().signal;
    const late = await limitCapture(ctx.client, { ...options, timeoutMs: 50 }, never);
    expect(late.log).toMatchObject({ truncated: true, cursor: capture.from });
    expect(linesOf(late.log)).toContain(BANNER);
    expect(aborted).toBe(1);

    // A call the agent cancels stops the read too, long before its time is up.
    const cancelled = await limitCapture(ctx.client, options, AbortSignal.timeout(50));
    expect(cancelled.log).toEqual(late.log);
    expect(aborted).toBe(2);
  });

  it("refuses maxBytes without capture", async () => {
    const farm = await startFarm();
    const { fail } = await agent(farm);
    for (const [tool, args] of [
      ["flash", { image: appFile() }],
      ["reset", {}],
      ["power", { action: "cycle" }],
    ] as const) {
      const error = await fail(tool, { leaseId: "l_1", ...args, maxBytes: 100 });
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("maxBytes needs capture: without it nothing is recorded.");
    }
  });
});

describe("by mcp: without a token", () => {
  it("answers a tool call that needs the farm with unauthorized, sending nothing", async () => {
    const farm = await startFarm();
    const { fail } = await agent(farm, null);
    const error = await fail("list_boards", {});
    expect(error.code).toBe("unauthorized");
    expect(error.message).toBe(
      `by has no token for the farm at ${new URL(farm.server.url).origin}, and the farm answers only with one.`,
    );
    expect(error.hint).toContain("Run: by login");
  });
});

describe("by mcp: a lease from acquire to release", () => {
  it("acquires, flashes with a capture, waits for a pattern, resets, reads from the cursor, and releases", async () => {
    const farm = await startFarm();
    const { call, fail } = await agent(farm);
    const boards = await call("list_boards", {}, z.object({ boards: z.array(z.unknown()) }));
    expect(boards.boards).toHaveLength(3);

    const acquired = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    expect(acquired.ticket).toBeNull();
    const lease = LeaseSchema.parse(acquired.lease);
    expect(lease.items[0]?.board.chip).toBe("esp32");

    const flash = await call("flash", { leaseId: lease.id, image: appFile(), capture: 2 }, FlashResultSchema);
    expect(flash.written).toEqual([
      { offset: 0x10000, size: 4096, sha256: createHash("sha256").update(appImage()).digest("hex") },
    ]);
    expect(flash.capture?.log.format).toBe("lines");

    // parts alone: each .bin at its own offset, in one upload.
    const app = appFile();
    const parted = await call(
      "flash",
      {
        leaseId: lease.id,
        parts: [
          { offset: "0x10000", file: app },
          { offset: "0x200000", file: app },
        ],
      },
      FlashResultSchema,
    );
    expect(parted.written.map((region) => region.offset)).toEqual([0x10000, 0x200000]);
    const both = await call(
      "flash",
      { leaseId: lease.id, image: app, offset: "0x20000", parts: [{ offset: "0x300000", file: app }] },
      FlashResultSchema,
    );
    expect(both.written.map((region) => region.offset)).toEqual([0x20000, 0x300000]);
    expect((await fail("flash", { leaseId: lease.id })).message).toContain("parts in by mcp");

    const booted = await call(
      "read_serial",
      { leaseId: lease.id, since: flash.logCursor, untilPattern: "first boot|warm boot" },
      ReadSerialResultSchema,
    );
    expect(booted.matched).toBe(true);
    expect(booted.log.format).toBe("lines");
    const text = booted.log.format === "lines" ? booted.log.entries.map((e) => (e.kind === "line" ? e.text : "")) : [];
    expect(text).toContain(BANNER);
    expect(text.some((line) => line === FIRST_BOOT || line === WARM_BOOT)).toBe(true);

    const reset = await call("reset", { leaseId: lease.id }, ResetResultSchema);
    const after = await call(
      "read_serial",
      { leaseId: lease.id, since: reset.logCursor, untilPattern: "warm boot" },
      ReadSerialResultSchema,
    );
    expect(after.matched).toBe(true);
    const afterLines = after.log.format === "lines" ? after.log.entries : [];
    // Only what came after the reset: one banner, then the warm boot.
    expect(afterLines.filter((entry) => entry.kind === "line" && entry.text === BANNER)).toHaveLength(1);
    expect(afterLines.some((entry) => entry.kind === "line" && entry.text === WARM_BOOT)).toBe(true);

    const released = await call("release", { leaseId: lease.id }, LeaseSchema);
    expect(released.ended?.reason).toBe("released");
    const again = await call("release", { leaseId: lease.id }, LeaseSchema);
    expect(again.id).toBe(lease.id);
  });

  it("returns a truncated read and a cursor for the rest when maxBytes cuts it", async () => {
    const farm = await startFarm();
    const { call } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    await call("reset", { leaseId, capture: 1 }, ResetResultSchema);

    const first = await call("read_serial", { leaseId, maxBytes: 20 }, ReadSerialResultSchema);
    expect(first.log.truncated).toBe(true);
    expect(first.matched).toBeNull();
    const rest = await call("read_serial", { leaseId, since: first.log.cursor }, ReadSerialResultSchema);
    expect(rest.log.truncated).toBe(false);
    const lines = [first, rest].flatMap((read) =>
      read.log.format === "lines" ? read.log.entries.flatMap((e) => (e.kind === "line" ? [e.text] : [])) : [],
    );
    expect(lines).toContain(BANNER);

    const raw = await call("read_serial", { leaseId, format: "raw", maxBytes: 10 }, ReadSerialResultSchema);
    expect(raw.log.truncated).toBe(true);
    expect(raw.log.format === "raw" ? Buffer.from(raw.log.data, "base64").length : 0).toBe(10);
  });

  it("reads the last lines with tail and the newest events with newest, and refuses either with since", async () => {
    const farm = await startFarm();
    const { call, fail } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    await call("reset", { leaseId, capture: 1 }, ResetResultSchema);
    const all = await call("read_serial", { leaseId }, ReadSerialResultSchema);
    const last = await call("read_serial", { leaseId, tail: 1 }, ReadSerialResultSchema);
    const lines = (read: typeof all) =>
      read.log.format === "lines" ? read.log.entries.filter((e) => e.kind === "line" && e.dir === "rx") : [];
    expect(lines(last)).toEqual(lines(all).slice(-1));
    expect(lines(last)).toHaveLength(1);
    expect(await fail("read_serial", { leaseId, tail: 1, since: last.log.cursor })).toMatchObject({
      code: "invalid_request",
      details: { field: "tail" },
    });

    await call("renew", { leaseId }, LeaseSchema);
    const events = await call("get_events", {}, EventListSchema);
    const newest = await call("get_events", { newest: true, limit: 1 }, EventListSchema);
    expect(newest).toEqual({ events: events.events.slice(-1), cursor: events.cursor });
    expect(await fail("get_events", { newest: true, since: newest.cursor })).toMatchObject({
      code: "invalid_request",
      details: { field: "newest" },
    });
  });

  it("writes to the board through the tunnel and gives the cursor before the write", async () => {
    const farm = await startFarm();
    const { call } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    const tty = "/dev/ttyUSB0";
    const before = farm.transports.calls.length;
    const written = await call("write_serial", { leaseId, data: "help\r\n" }, WriteSerialResultSchema);
    expect(written.bytes).toBe(6);
    await eventually(async () => {
      const read = await call("read_serial", { leaseId, since: written.logCursor }, ReadSerialResultSchema);
      const entries = read.log.format === "lines" ? read.log.entries : [];
      return entries.some((entry) => entry.kind === "line" && entry.dir === "tx" && entry.text === "help");
    }, 5000);
    expect(Buffer.from(farm.transports.written(tty)).toString()).toContain("help\r\n");
    // The write changed no line to a level that resets the board, and no baud rate.
    const changes = farm.transports.calls.slice(before).filter((each) => each.path === tty);
    expect(changes.filter((each) => each.op === "baud")).toEqual([]);
    expect(changes.filter((each) => each.op === "lines" && (each.lines.dtr || each.lines.rts))).toEqual([]);
  });

  it("opens one tunnel per board, returns the same URL again, and closes it on release", async () => {
    const farm = await startFarm();
    const { call, mcp } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    const tunnel = await call("open_tunnel", { leaseId }, TunnelResultSchema);
    expect(tunnel.url).toBe(`rfc2217://localhost:${tunnel.port}`);
    expect(tunnel.tunnelInUse).toBe(false);
    expect(await call("open_tunnel", { leaseId }, TunnelResultSchema)).toEqual(tunnel);
    expect(mcp.session.tunnelsOf(leaseId)).toHaveLength(1);
    await call("release", { leaseId }, LeaseSchema);
    expect(mcp.session.tunnelsOf(leaseId)).toHaveLength(0);
    const closed = await call("close_tunnel", { leaseId }, z.object({ closed: z.array(z.unknown()) }));
    expect(closed.closed).toEqual([]);
  });

  it("answers lease_ended with revoked_by_user and retryable false after the owner revoked the lease", async () => {
    const farm = await startFarm();
    const { call, fail } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    farm.server.engine.endLease(leaseId, "revoked_by_user", { detail: "force_release" });
    const error = await fail("reset", { leaseId });
    expect(error).toMatchObject({ code: "lease_ended", reason: "revoked_by_user", retryable: false });
  });

  it("lets a new MCP process find a lease with list_my_leases and read its log from a time", async () => {
    const farm = await startFarm();
    const first = await agent(farm);
    const { lease } = await first.call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    await first.call("reset", { leaseId, capture: 1 }, ResetResultSchema);
    await first.mcp.close();
    // Closing the MCP server leaves the lease to its idleTimeout.
    expect(farm.leaseNow(leaseId)?.ended).toBeNull();

    const second = await agent(farm);
    const mine = await second.call("list_my_leases", {}, MyLeasesSchema);
    const found = mine.leases.find((each) => each.id === leaseId);
    // A new process is a new session: the lease is listed, but not as this session's.
    expect(found?.thisSession).toBe(false);
    const read = await second.call(
      "read_serial",
      { leaseId, since: found?.createdAt, untilPattern: "rst:0x1" },
      ReadSerialResultSchema,
    );
    expect(read.matched).toBe(true);
  });
});

describe("by mcp: agent sessions that share one token", () => {
  it("marks only the calling session's leases thisSession in list_my_leases", async () => {
    const farm = await startFarm();
    const one = await agent(farm, "alice", undefined, undefined, "session-one");
    const two = await agent(farm, "alice", undefined, undefined, "session-two");
    const first = LeaseSchema.parse(
      (await one.call("acquire", { selector: { chip: "esp32" }, label: "task one" }, AcquireResultSchema)).lease,
    );
    const second = LeaseSchema.parse(
      (await two.call("acquire", { selector: { chip: "esp32c6" } }, AcquireResultSchema)).lease,
    );
    expect([first.session, second.session]).toEqual(["session-one", "session-two"]);

    const marks = async (as: typeof one) => {
      const listed = await as.call("list_my_leases", {}, MyLeasesSchema);
      // Keyed by lease: both may be granted in one tick of the farm's clock, which leaves their order to their IDs.
      return {
        session: listed.session,
        leases: Object.fromEntries(listed.leases.map((each) => [each.id, each.thisSession])),
      };
    };
    expect(await marks(one)).toEqual({ session: "session-one", leases: { [first.id]: true, [second.id]: false } });
    expect(await marks(two)).toEqual({ session: "session-two", leases: { [first.id]: false, [second.id]: true } });
  });
});

describe("by mcp: lifetimes (KTD19)", () => {
  it("heartbeats its ticket only while the agent calls tools, so an abandoned granted lease ends", async () => {
    const farm = await startFarm();
    const held = await farm.lease("bob", { chip: "esp32c6" });
    const { call, mcp } = await agent(farm);
    const { ticket } = await call(
      "acquire",
      { selector: { chip: "esp32c6" }, idleTimeout: 10, wait: 0 },
      AcquireResultSchema,
    );
    const ticketId = TicketSchema.parse(ticket).id;
    expect(mcp.session.ticketIds()).toEqual([ticketId]);
    await farm.api("DELETE", `/leases/${held.id}`, "bob");
    const granted = await until(async () => {
      const now = await ticketOf(farm, ticketId);
      return now.state === "granted" ? now : undefined;
    }, 5000);
    const leaseId = granted.leaseId ?? "";
    // The agent makes no call: after its idleTimeout the server ends the granted, unclaimed lease, although the MCP
    // server is still running.
    const ended = await until(() => farm.leaseNow(leaseId)?.ended ?? undefined, 10_000);
    expect(ended.reason).toBe("expired_idle");
    expect(farm.leaseNow(leaseId)?.claimedAt).toBeNull();
  });

  it("keeps a ticket past ticketTtl while the agent is busy within idleTimeout, so it is claimable on the next turn", {
    timeout: 30_000,
  }, async () => {
    const farm = await startFarm();
    farm.pause(true);
    const held = await farm.lease("bob", { chip: "esp32c6" });
    const { call, mcp } = await agent(farm);
    const { ticket } = await call(
      "acquire",
      { selector: { chip: "esp32c6" }, idleTimeout: 600, wait: 0 },
      AcquireResultSchema,
    );
    const ticketId = TicketSchema.parse(ticket).id;
    /** Moves the server's clock by `seconds` in 10 s steps, giving the session time to heartbeat between them. */
    const pass = async (seconds: number) => {
      for (let i = 0; i < seconds / 10; i++) {
        farm.clock.advance(10_000);
        await realSleep(60);
      }
    };
    // Busy for 120 s, twice the ticketTtl of 60 s, without a tool call: the ticket stays in the queue.
    await pass(120);
    expect((await ticketOf(farm, ticketId)).state).toBe("waiting");
    await farm.api("DELETE", `/leases/${held.id}`, "bob");
    await pass(10);
    const granted = await ticketOf(farm, ticketId);
    expect(granted.state).toBe("granted");
    // Busy again, for 120 s: the heartbeats keep the granted lease, which nothing has claimed yet.
    await pass(120);
    const leaseId = granted.leaseId ?? "";
    expect(farm.leaseNow(leaseId)?.ended).toBeNull();
    // The next turn claims it.
    const claimed = await call("wait_ticket", { ticketId, wait: 0 }, AcquireResultSchema);
    expect(LeaseSchema.parse(claimed.lease).id).toBe(leaseId);
    expect(mcp.session.ticketIds()).toEqual([]);
    // Once claimed, only the agent's calls keep it: it ends at idleTimeout although the MCP server runs on.
    await pass(620);
    expect(farm.leaseNow(leaseId)?.ended?.reason).toBe("expired_idle");
  });

  it("leaves a ticket to expire within ticketTtl when the MCP process is killed, and a lease to idleTimeout even while the board prints", {
    timeout: 20_000,
  }, async () => {
    const farm = await startFarm();
    await farm.lease("bob", { chip: "esp32c6" });
    const { call, mcp } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32" }, idleTimeout: 10 }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    const { ticket } = await call(
      "acquire",
      { selector: { chip: "esp32c6" }, idleTimeout: 1800, wait: 0 },
      AcquireResultSchema,
    );
    const ticketId = TicketSchema.parse(ticket).id;
    // Heartbeated while the agent is active.
    await until(
      async () => (await ticketOf(farm, ticketId)).heartbeatExpiresAt !== ticket?.heartbeatExpiresAt || undefined,
      5000,
    );
    await mcp.session.kill();
    const killedAt = farm.clock.now().getTime();
    // The leased board prints on: the server records it, which is no activity on the lease (plan KTD10).
    let printed = 0;
    const printer = setInterval(() => {
      for (const tty of ["/dev/ttyUSB0", "/dev/ttyUSB1"]) {
        if (!farm.transports.isOpen(tty)) continue;
        farm.transports.emit(tty, "I (1000) app: still alive\r\n");
        printed++;
      }
    }, 20);
    try {
      const ended = await until(() => farm.leaseNow(leaseId)?.ended ?? undefined, 10_000);
      expect(ended.reason).toBe("expired_idle");
      expect(printed).toBeGreaterThan(0);
    } finally {
      clearInterval(printer);
    }
    const expired = await until(async () => {
      const now = await ticketOf(farm, ticketId);
      return now.state === "expired" ? now : undefined;
    }, 10_000);
    // Within the default ticketTtl of 60 s after the kill, though the request's idleTimeout is 30 min.
    expect(Date.parse(expired.ended?.at ?? "") - killedAt).toBeLessThanOrEqual(60_000);
  });

  it("cancels its waiting tickets and closes its tunnels when it closes, leaving leases to idleTimeout", async () => {
    const farm = await startFarm();
    const { call, mcp } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32c6" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    await call("open_tunnel", { leaseId }, TunnelResultSchema);
    const { ticket } = await call("acquire", { selector: { chip: "esp32c6" }, wait: 0 }, AcquireResultSchema);
    const ticketId = TicketSchema.parse(ticket).id;
    await mcp.close();
    expect((await ticketOf(farm, ticketId)).state).toBe("cancelled");
    expect(mcp.session.tunnelsOf(leaseId)).toEqual([]);
    expect(farm.leaseNow(leaseId)?.ended).toBeNull();
  });

  it("stops an acquire that is still waiting when it closes, and cancels its ticket", async () => {
    const farm = await startFarm();
    await farm.lease("bob", { chip: "esp32c6" });
    const { client, mcp } = await agent(farm);
    const waiting = client.callTool({ name: "acquire", arguments: { selector: { chip: "esp32c6" }, wait: 300 } });
    const ticketId = await until(() => mcp.session.ticketIds()[0], 5000);
    const started = Date.now();
    await mcp.close();
    await waiting.catch(() => {});
    expect(Date.now() - started).toBeLessThan(5000);
    expect((await ticketOf(farm, ticketId)).state).toBe("cancelled");
  });

  it("waits for a grant within acquire and claims the lease", async () => {
    const farm = await startFarm();
    const held = await farm.lease("bob", { chip: "esp32c6" });
    const { call, mcp } = await agent(farm);
    setTimeout(() => void farm.api("DELETE", `/leases/${held.id}`, "bob"), 300);
    const result = await call("acquire", { selector: { chip: "esp32c6" }, wait: 10 }, AcquireResultSchema);
    const lease = LeaseSchema.parse(result.lease);
    expect(result.ticket).toBeNull();
    expect(lease.claimedAt).not.toBeNull();
    expect(mcp.session.ticketIds()).toEqual([]);
  });
});

describe("by mcp: a long lease with until", () => {
  it("takes a long lease that ends at a time, or a duration from now, with items too", async () => {
    const farm = await startFarm();
    const { call } = await agent(farm);
    const at = await call(
      "acquire",
      { selector: { chip: "esp32c6" }, until: "2026-11-28T12:00:00+01:00", label: "soak" },
      AcquireResultSchema,
    );
    expect(LeaseSchema.parse(at.lease)).toMatchObject({
      mode: "long",
      until: "2026-11-28T11:00:00.000Z",
      idleTimeout: null,
      hardExpiresAt: null,
      label: "soak",
    });
    const before = farm.clock.now().getTime();
    const inHours = await call(
      "acquire",
      { items: [{ chip: "esp32" }, { chip: "esp32" }], until: "4h" },
      AcquireResultSchema,
    );
    const lease = LeaseSchema.parse(inHours.lease);
    expect(lease.mode).toBe("long");
    expect(lease.items).toHaveLength(2);
    const ends = Date.parse(String(lease.until)) - before;
    expect(ends).toBeGreaterThanOrEqual(4 * 3_600_000 - 1000);
    expect(ends).toBeLessThan(4 * 3_600_000 + 60_000);
  });

  it("refuses an until it cannot read, and passes on the farm's refusal of a past one", async () => {
    const farm = await startFarm();
    const { fail } = await agent(farm);
    const unreadable = await fail("acquire", { selector: { chip: "esp32" }, until: "tomorrow" });
    expect(unreadable).toMatchObject({ code: "invalid_request", details: { field: "until" } });
    expect(unreadable.message).toContain('not "tomorrow"');
    const tooFar = await fail("acquire", { selector: { chip: "esp32" }, until: "100000000d" });
    expect(tooFar).toMatchObject({ code: "invalid_request", details: { field: "until" } });
    const past = await fail("acquire", { selector: { chip: "esp32" }, until: "2026-01-01T00:00:00Z" });
    expect(past).toMatchObject({ code: "invalid_request", details: { field: "until" } });
    expect(past.message).toContain("until must be in the future");
    expect(await farm.leasesOf("alice")).toEqual([]);
  });
});

describe("by mcp: review cases", () => {
  it("notes nothing while its ticket heartbeats fail, and notes a tool call's request it sends again", async () => {
    const farm = await startFarm();
    await farm.lease("bob", { chip: "esp32c6" });
    let away = false;
    let heartbeats = 0;
    const { call, fail, notes } = await agent(farm, "alice", async (url, init) => {
      if (url.pathname.endsWith("/heartbeat")) heartbeats++;
      if (away) throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
      return httpFetch(url, init);
    });
    await call("acquire", { selector: { chip: "esp32c6" }, wait: 0 }, AcquireResultSchema);
    away = true;
    heartbeats = 0;
    // More than one round, each of three tries.
    await until(() => heartbeats > 3 || undefined, 5000);
    expect(notes.filter((note) => note.includes("trying again"))).toEqual([]);
    expect((await fail("list_boards", {})).code).toBe("server_unreachable");
    expect(notes.filter((note) => note.includes("trying again"))).toHaveLength(2);
  });

  it("keeps heartbeating a granted ticket after a call that failed before reaching the server", async () => {
    const farm = await startFarm();
    const held = await farm.lease("bob", { chip: "esp32c6" });
    const { call, fail, mcp } = await agent(farm);
    const { ticket } = await call("acquire", { selector: { chip: "esp32c6" }, wait: 0 }, AcquireResultSchema);
    const ticketId = TicketSchema.parse(ticket).id;
    await farm.api("DELETE", `/leases/${held.id}`, "bob");
    const granted = await until(async () => {
      const now = await ticketOf(farm, ticketId);
      return now.state === "granted" ? now : undefined;
    }, 5000);
    const leaseId = granted.leaseId ?? "";
    // The image does not exist: nothing is sent, so the server has not claimed the lease.
    expect((await fail("flash", { leaseId, image: "/nonexistent/fw.bin" })).code).toBe("invalid_request");
    // Neither is an image over the server's limit.
    const big = await fail("flash", { leaseId, image: oversizedFile(), offset: "0x10000" });
    expect(big).toMatchObject({ code: "payload_too_large", details: { limit: 16_777_216, size: 16_777_217 } });
    // close_tunnel acts locally only.
    await call("close_tunnel", { leaseId }, z.object({ closed: z.array(z.unknown()) }));
    expect(mcp.session.ticketIds()).toEqual([ticketId]);
    expect(farm.leaseNow(leaseId)?.claimedAt).toBeNull();
    // A call the server answers claims it, also when it fails there.
    await fail("power", { leaseId, action: "off", board: "c6-000000" });
    expect(mcp.session.ticketIds()).toEqual([]);
  });

  it("power-cycles with a capture of the boot, and refuses one with off", async () => {
    const farm = await startFarm();
    const { call, fail } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    const cycled = await call("power", { leaseId, action: "cycle", capture: 1 }, PowerResultSchema);
    expect(cycled).toMatchObject({ action: "cycle", emulated: true, capture: { duration: 1 } });
    expect(cycled.capture?.log.format).toBe("lines");
    const off = await fail("power", { leaseId, action: "off", capture: 1 });
    expect(off).toMatchObject({ code: "invalid_request" });
    expect(off.message).toContain("off takes no capture");
  });

  it("needs since with untilPattern, and finds a prompt without a line ending only in raw", async () => {
    const farm = await startFarm();
    const { call, fail } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const parsed = LeaseSchema.parse(lease);
    const leaseId = parsed.id;
    const noSince = await fail("read_serial", { leaseId, untilPattern: "ready" });
    expect(noSince).toMatchObject({ code: "invalid_request", details: { field: "since" } });
    const since = parsed.items[0]?.logCursor;
    const tty = parsed.items[0]?.board.slot === "1-2:3" ? "/dev/ttyUSB1" : "/dev/ttyUSB0";
    await until(() => farm.transports.isOpen(tty) || undefined, 5000);
    farm.transports.emit(tty, "esp32> ");
    const lines = await call(
      "read_serial",
      { leaseId, since, untilPattern: "esp32> ", timeout: 1 },
      ReadSerialResultSchema,
    );
    expect(lines.matched).toBe(false);
    const raw = await call(
      "read_serial",
      { leaseId, since, format: "raw", untilPattern: "esp32> ", timeout: 5 },
      ReadSerialResultSchema,
    );
    expect(raw.matched).toBe(true);
  });

  it("opens one tunnel for two calls at once, and refuses another port for it", async () => {
    const farm = await startFarm();
    const { call, fail, mcp } = await agent(farm);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    const [first, second] = await Promise.all([
      call("open_tunnel", { leaseId }, TunnelResultSchema),
      call("open_tunnel", { leaseId }, TunnelResultSchema),
    ]);
    expect(second).toEqual(first);
    expect(mcp.session.tunnelsOf(leaseId)).toHaveLength(1);
    const moved = await fail("open_tunnel", { leaseId, port: first.port === 65000 ? 65001 : 65000 });
    expect(moved).toMatchObject({ code: "invalid_request", details: { field: "port", url: first.url } });
  });

  it("says in open_tunnel that another client holds the tunnel, but not for a tool on its own URL", async () => {
    const farm = await startFarm();
    // What happens around each read of the lease: `before` it is sent, and `after` its answer, which stays as it was.
    let reads = 0;
    let before = async (_read: number) => {};
    let after = async (_read: number) => {};
    const fetchLike: FetchLike = async (url, init) => {
      if (init.method !== "GET" || !/^\/api\/v1\/leases\/[^/]+$/.test(url.pathname)) return fetch(url, init);
      const read = ++reads;
      await before(read);
      const response = await fetch(url, init);
      await after(read);
      return response;
    };
    const { call, notes, mcp } = await agent(farm, "alice", fetchLike);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const { id: leaseId, items } = LeaseSchema.parse(lease);
    const boardId = items[0]?.board.id as string;
    const connected = (wanted: boolean) =>
      until(() => (farm.server.engine.activity.isConnected(leaseId, boardId) === wanted ? true : undefined), 5000);
    const own = () => mcp.session.tunnel(leaseId, boardId)?.tunnel.connected === true;
    const openTunnel = () => {
      reads = 0;
      return call("open_tunnel", { leaseId }, TunnelResultSchema);
    };
    const attachTool = async (port: number) => {
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      await until(() => (own() ? true : undefined), 5000);
      return socket;
    };

    const monitor = new AbortController();
    const monitored = by(farm, ["monitor", leaseId], { signal: monitor.signal });
    await connected(true);
    const tunnel = await openTunnel();
    expect(tunnel.tunnelInUse).toBe(true);
    const warning = `Warning: another client holds the tunnel to ${boardId}`;
    expect(notes.filter((note) => note.includes(warning))).toHaveLength(1);

    // The other client leaves and a tool connects to the session's URL before the second read.
    let local: Socket | undefined;
    before = async (read) => {
      if (read !== 2) return;
      monitor.abort(new Interrupted("SIGINT"));
      await monitored;
      await connected(false);
      local = await attachTool(tunnel.port);
    };
    const free = { ...tunnel, tunnelInUse: false };
    expect(await openTunnel()).toEqual(free);
    expect(reads).toBe(2);
    before = async () => {};

    // A tool on the session's URL is known without a second read.
    expect(await openTunnel()).toEqual(free);
    expect(reads).toBe(1);

    // The tool disconnects right after the server counted it.
    after = async (read) => {
      if (read !== 1) return;
      local?.destroy();
      await until(() => (own() ? undefined : true), 5000);
      await connected(false);
    };
    expect(await openTunnel()).toEqual(free);
    expect(reads).toBe(2);
    expect(notes.filter((note) => note.includes(warning))).toHaveLength(1);
  });

  it("answers an open port when close_tunnel runs during the check, and stops the check when cancelled", async () => {
    const farm = await startFarm();
    let reads = 0;
    let onSecond = async (_signal: AbortSignal | null | undefined) => {};
    const fetchLike: FetchLike = async (url, init) => {
      if (init.method === "GET" && /^\/api\/v1\/leases\/[^/]+$/.test(url.pathname) && ++reads === 2) {
        await onSecond(init.signal);
      }
      return fetch(url, init);
    };
    const { call, client, mcp } = await agent(farm, "alice", fetchLike);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const { id: leaseId, items } = LeaseSchema.parse(lease);
    const boardId = items[0]?.board.id as string;
    await call("open_tunnel", { leaseId }, TunnelResultSchema);
    const monitor = new AbortController();
    const monitored = by(farm, ["monitor", leaseId], { signal: monitor.signal });
    await until(() => (farm.server.engine.activity.isConnected(leaseId, boardId) ? true : undefined), 5000);

    const Closed = z.object({ closed: z.array(z.unknown()) });
    onSecond = async () => {
      expect((await call("close_tunnel", { leaseId }, Closed)).closed).toHaveLength(1);
    };
    reads = 0;
    const tunnel = await call("open_tunnel", { leaseId }, TunnelResultSchema);
    expect(tunnel.tunnelInUse).toBe(true);
    const local = connect(tunnel.port, "127.0.0.1");
    await new Promise((resolve, reject) => local.once("connect", resolve).once("error", reject));
    local.destroy();

    // The server is slow to answer the second read, and the agent cancels the call: the request is aborted.
    await call("close_tunnel", { leaseId }, Closed);
    const cancel = new AbortController();
    let aborted = false;
    onSecond = async (signal) => {
      signal?.addEventListener("abort", () => {
        aborted = true;
      });
      cancel.abort();
      await until(() => (aborted ? true : undefined), 2000).catch(() => {});
    };
    reads = 0;
    const opening = client.callTool({ name: "open_tunnel", arguments: { leaseId } }, { signal: cancel.signal });
    await expect(opening).rejects.toThrow();
    await until(() => (aborted ? true : undefined), 2000);
    expect(mcp.session.tunnelsOf(leaseId)).toEqual([]);
    monitor.abort(new Interrupted("SIGINT"));
    await monitored;
  });

  it("opens no tunnel for a call cancelled right after the lease's answer arrived", async () => {
    const farm = await startFarm();
    const cancel = new AbortController();
    let answered = false;
    let armed = false;
    const fetchLike: FetchLike = async (url, init) => {
      const response = await fetch(url, init);
      if (!armed || init.method !== "GET" || !/^\/api\/v1\/leases\/[^/]+$/.test(url.pathname)) return response;
      // The whole answer is here before the cancel, so the aborted signal cannot fail the request any more.
      const { status, headers } = response;
      const body = await response.text();
      cancel.abort();
      await until(() => (init.signal?.aborted ? true : undefined), 2000);
      answered = true;
      return new Response(body, { status, headers });
    };
    const { call, client, mcp } = await agent(farm, "alice", fetchLike);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    armed = true;
    const opening = client.callTool({ name: "open_tunnel", arguments: { leaseId } }, { signal: cancel.signal });
    await expect(opening).rejects.toThrow();
    await until(() => (answered ? true : undefined), 2000);
    // Long enough for a listener to open, had the call gone on.
    await realSleep(200);
    expect(mcp.session.tunnelsOf(leaseId)).toEqual([]);
  });

  it("gives back the lease a request created when its answer was lost", async () => {
    const farm = await startFarm();
    let lost = 0;
    // Every try of the first request (with the client's two resends) reaches the server, but its answer is lost.
    const fetchLike: FetchLike = async (url, init) => {
      const response = await fetch(url, init);
      if (init.method === "POST" && url.pathname === "/api/v1/leases" && lost < 3) {
        lost++;
        throw new TypeError("fetch failed", { cause: new Error("socket hang up") });
      }
      return response;
    };
    const { fail, notes } = await agent(farm, "alice", fetchLike);
    const error = await fail("acquire", { selector: { chip: "esp32" } });
    expect(error.code).toBe("server_unreachable");
    const leases = await farm.leasesOf("alice");
    expect(leases).toHaveLength(1);
    expect(leases[0]?.ended?.reason).toBe("released");
    expect(notes.join("")).toContain(`Released lease ${leases[0]?.id}, granted to the interrupted request.`);
  });

  it("gives the ticket back when the MCP client cancels a waiting acquire", async () => {
    const farm = await startFarm();
    await farm.lease("bob", { chip: "esp32c6" });
    const { client, mcp } = await agent(farm);
    const controller = new AbortController();
    const waiting = client.callTool(
      { name: "acquire", arguments: { selector: { chip: "esp32c6" }, wait: 300 } },
      { signal: controller.signal },
    );
    waiting.catch(() => {});
    const ticketId = await until(() => mcp.session.ticketIds()[0], 5000);
    // The client sends notifications/cancelled; the server aborts the call, which cancels its ticket.
    controller.abort();
    const cancelled = await until(async () => {
      const now = await ticketOf(farm, ticketId);
      return now.state === "cancelled" ? now : undefined;
    }, 5000);
    expect(cancelled.state).toBe("cancelled");
    expect(mcp.session.ticketIds()).toEqual([]);
  });

  it("refuses --json, which would write outside the protocol", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["mcp", "--json"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("by mcp takes no --json: stdout carries the MCP protocol only.");
  });
});

/**
 * A farm with real accounts, the owner's session, the token `by-laptop` saved in a home's config.toml, and the
 * token `bob` of another agent.
 */
async function signedInFarm() {
  const farm = await startFarm(DEFAULT_BOARDS, { realAuth: true });
  const cookie = await firstRun(farm.server);
  const key = await createToken(farm.server, cookie, "by-laptop");
  const bob = await createToken(farm.server, cookie, "bob");
  const id = await laptopId(farm, cookie);
  const home = tempDir("by-home-");
  const path = join(home, CONFIG_PATH);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `server = "${farm.server.url}"\ntoken = "${key}"\n`);
  chmodSync(path, 0o600);
  return { farm, cookie, key, id, bob, home };
}

/** The token ID of `by-laptop`. */
async function laptopId(farm: Farm, cookie: string): Promise<string> {
  const tokens = TokenListSchema.parse((await rawCall(farm.server, "/api/v1/tokens", { cookie })).body).tokens;
  return tokens.find((token) => token.name === "by-laptop")?.id ?? "";
}

/**
 * Signs in again with `by login` from `home`, as the agent's user would while `by mcp` runs: the new key replaces the
 * file's and closes the old key's WebSockets. Resolves with the new key and its token ID.
 */
async function signInAgain(farm: Farm, cookie: string, home: string): Promise<{ key: string; id: string }> {
  const approvals: Promise<unknown>[] = [];
  const result = await by(farm, ["login"], {
    home,
    env: { BOARDYARD_TOKEN: "", BOARDYARD_SERVER: "" },
    onStderr: (text) => {
      const code = /enter the code ([A-Z]{4}-[A-Z]{4})/.exec(text)?.[1];
      if (code === undefined || approvals.length > 0) return;
      approvals.push(
        rawCall(farm.server, "/api/v1/device-auth/approve", {
          method: "POST",
          origin: "same",
          cookie,
          body: { userCode: code },
        }),
      );
    },
  });
  await Promise.all(approvals);
  expect(result.code, result.stderr).toBe(0);
  const key = (await readConfigFile(join(home, CONFIG_PATH), process.platform))?.token ?? "";
  return { key, id: await laptopId(farm, cookie) };
}

describe("by mcp: a new sign-in while it runs (docs/decisions/cli.md)", () => {
  it("reads the file's new token after an unauthorized answer and sends that request once more", async () => {
    const { farm, cookie, key, home } = await signedInFarm();
    const { call, fail } = await agent(farm, key, undefined, home);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    const { id } = await signInAgain(farm, cookie, home);
    expect(LeaseSchema.parse(await call("get_lease", { leaseId }, LeaseSchema)).id).toBe(leaseId);

    // Without a way to read the file (a token from BOARDYARD_TOKEN), the old token stays refused.
    const { fail: stale } = await agent(farm, key);
    expect((await stale("get_lease", { leaseId })).code).toBe("unauthorized");
    // The file has not changed since: nothing to send again, and the hint says to sign in.
    await rawCall(farm.server, `/api/v1/tokens/${id}`, {
      method: "DELETE",
      origin: "same",
      cookie,
    });
    const refused = await fail("get_lease", { leaseId });
    expect(refused).toMatchObject({ code: "unauthorized" });
    expect(refused.hint).toContain("The token in ~/.config/boardyard/config.toml was not accepted");
  });

  it("finishes a waiting acquire with the new token: one ticket and one lease, not two", async () => {
    const { farm, cookie, key, bob, home } = await signedInFarm();
    const held = await farm.lease(bob, { chip: "esp32c6" });
    const { client, mcp } = await agent(farm, key, undefined, home);
    const waiting = client.callTool({ name: "acquire", arguments: { selector: { chip: "esp32c6" }, wait: 30 } });
    const ticketId = await until(() => mcp.session.ticketIds()[0], 5000);
    const { key: fresh, id } = await signInAgain(farm, cookie, home);
    // The event stream the acquire waits on was closed for the old key and reconnects with the new one.
    await until(() => (farm.server.sockets.count({ kind: "token", id }) > 0 ? true : undefined), 5000);
    await farm.api("DELETE", `/leases/${held.id}`, bob);
    const result = await waiting;
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    const lease = LeaseSchema.parse(AcquireResultSchema.parse(result.structuredContent).lease);
    expect((await ticketOf(farm, ticketId, fresh)).leaseId).toBe(lease.id);
    const mine = LeaseListSchema.parse((await farm.api("GET", "/leases?owner=me", fresh)).body).leases;
    expect(mine.map((each) => each.id)).toEqual([lease.id]);
  });

  it("reconnects an open_tunnel tunnel with the new token on the same local port", async () => {
    const { farm, cookie, key, id: old, home } = await signedInFarm();
    const { call, notes } = await agent(farm, key, undefined, home);
    const { lease } = await call("acquire", { selector: { chip: "esp32" } }, AcquireResultSchema);
    const leaseId = LeaseSchema.parse(lease).id;
    const tunnel = await call("open_tunnel", { leaseId }, TunnelResultSchema);
    const local = connect(tunnel.port, "127.0.0.1");
    local.on("error", () => {});
    // The tunnel's WebSocket and the lease watch's event stream, both of the old key.
    await until(() => (farm.server.sockets.count({ kind: "token", id: old }) >= 2 ? true : undefined), 5000);
    const { id } = await signInAgain(farm, cookie, home);
    await until(() => (notes.join("").includes("is open again") ? true : undefined), 5000);
    expect(farm.server.sockets.count({ kind: "token", id })).toBeGreaterThan(0);
    expect(await call("open_tunnel", { leaseId }, TunnelResultSchema)).toEqual(tunnel);
    local.destroy();
  });
});
