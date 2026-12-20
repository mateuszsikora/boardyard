// `by mcp` as the child process an agent's MCP host starts (plan U33): it serves the tools on stdio with the server
// and token of the environment, and when the host closes stdin it cancels its waiting tickets, closes its tunnels
// and exits, leaving its leases to their idleTimeout (KTD19).

import { fileURLToPath } from "node:url";
import { LeaseSchema, TicketSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { MyLeasesSchema } from "../../src/mcp/tools/leases.ts";
import { startFarm, tempDir } from "../helpers.ts";
import { connectStdioAgent } from "./stdio-agent.ts";

const MAIN = fileURLToPath(new URL("../../src/main.ts", import.meta.url));

describe("by mcp over stdio", () => {
  it("serves the tools and cancels its tickets when stdin closes", { timeout: 30_000 }, async () => {
    const farm = await startFarm();
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const agent = await connectStdioAgent({
      command: process.execPath,
      args: [MAIN, "mcp"],
      env: { ...env, BOARDYARD_SERVER: farm.server.url, BOARDYARD_TOKEN: "alice", HOME: tempDir("by-home-") },
    });
    const { tools } = await agent.client.listTools();
    expect(tools).toHaveLength(16);
    expect(agent.client.getInstructions()).toContain("always release");

    const first = await agent.call("acquire", { selector: { chip: "esp32c6" } });
    const lease = LeaseSchema.parse(first.lease);
    const second = await agent.call("acquire", { selector: { chip: "esp32c6" }, wait: 0 });
    const ticket = TicketSchema.parse(second.ticket);
    const tunnel = (await agent.call("open_tunnel", { leaseId: lease.id })) as { port: number };

    const started = Date.now();
    await agent.close();
    // It exited on the end of stdin, before the SDK's client would have sent SIGTERM after 2 s.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(agent.stderr()).toContain(`by mcp: serving the boardyard farm at ${farm.server.url} on stdio.`);
    const after = TicketSchema.parse((await farm.api("GET", `/tickets/${ticket.id}`, "alice")).body);
    expect(after.state).toBe("cancelled");
    expect(farm.leaseNow(lease.id)?.ended).toBeNull();
    // The tunnel's port is closed.
    const { createConnection } = await import("node:net");
    const refused = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port: tunnel.port });
      socket.on("connect", () => {
        socket.destroy();
        resolve(false);
      });
      socket.on("error", () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  it("names a session of its own, or the harness's, and marks its leases thisSession", {
    timeout: 30_000,
  }, async () => {
    const farm = await startFarm();
    // Without the variables of the agent session that runs the tests.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && entry[0] !== "BOARDYARD_SESSION" && entry[0] !== "CLAUDE_CODE_SESSION_ID",
      ),
    );
    const start = (extra: Record<string, string>) =>
      connectStdioAgent({
        command: process.execPath,
        args: [MAIN, "mcp"],
        env: {
          ...env,
          BOARDYARD_SERVER: farm.server.url,
          BOARDYARD_TOKEN: "alice",
          HOME: tempDir("by-home-"),
          ...extra,
        },
      });
    const own = await start({});
    const harness = await start({ CLAUDE_CODE_SESSION_ID: "0b6c1f0e-8d2a-4b55-9c1e-2f4a5d6e7f80" });
    try {
      const first = LeaseSchema.parse((await own.call("acquire", { selector: { chip: "esp32c6" } })).lease);
      const second = LeaseSchema.parse((await harness.call("acquire", { selector: { chip: "esp32" } })).lease);
      expect(first.session).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(second.session).toBe("0b6c1f0e-8d2a-4b55-9c1e-2f4a5d6e7f80");
      const listed = MyLeasesSchema.parse(await own.call("list_my_leases"));
      expect(listed.session).toBe(first.session);
      expect(Object.fromEntries(listed.leases.map((lease) => [lease.id, lease.thisSession]))).toEqual({
        [first.id]: true,
        [second.id]: false,
      });
    } finally {
      await own.close();
      await harness.close();
    }
  });

  it("exits 1 before serving anything when the server cannot be reached", { timeout: 30_000 }, async () => {
    const { execFile } = await import("node:child_process");
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [MAIN, "mcp"],
        {
          env: { ...process.env, BOARDYARD_SERVER: "http://127.0.0.1:9", BOARDYARD_TOKEN: "alice", HOME: tempDir() },
        },
        (error, stdout, stderr) => resolve({ code: error === null ? 0 : (error.code as number), stdout, stderr }),
      );
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("could not be reached");
  });
});
