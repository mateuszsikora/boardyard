import { spawnSync } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import {
  type Board,
  BoardListSchema,
  ErrorBodySchema,
  EXIT_CODES,
  FarmStatusSchema,
  type LeaseSummary,
} from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { formatStatus, runAdmin } from "../../src/admin/cli.ts";
import { ADMIN_SOCKET_MODE, listenAdminSocket, STARTING_MESSAGE } from "../../src/admin/socket.ts";
import { StartupError } from "../../src/main.ts";
import { tempDir } from "../db/helpers.ts";
import { eventually, insertBoard, startTestServer, TEST_PRINCIPAL } from "../helpers.ts";

/** Runs `boardyard admin <args>` against the data directory and collects its output. */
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

async function boards(url: string): Promise<Board[]> {
  return BoardListSchema.parse(await (await fetch(`${url}/api/v1/boards`)).json()).boards;
}

describe("the admin socket", () => {
  it("is created in the data directory with mode 0600", async () => {
    const { server, dataDir } = await startTestServer();
    expect(server.adminSocket).toBe(join(dataDir, "admin.sock"));
    const stat = statSync(server.adminSocket);
    expect(stat.isSocket()).toBe(true);
    expect(stat.mode & 0o777).toBe(ADMIN_SOCKET_MODE);
  });

  it("applies an admin command through the running scheduler, visible in GET /boards without a restart", async () => {
    const { server, dataDir } = await startTestServer();
    insertBoard(server.repo, { id: "c6-a1b2c3", port: 1 });
    const outcome = server.engine.requestLease(TEST_PRINCIPAL.owner, { selector: { chip: "esp32c6" } });
    if (outcome.kind !== "lease") throw new Error("expected a lease");
    const leased = await boards(server.url);
    expect(leased[0]).toMatchObject({ id: "c6-a1b2c3", status: "leased", holder: { leaseId: outcome.lease.id } });
    expect(leased[0]?.holder?.owner).toEqual({ kind: "token", name: "development" });

    const status = await admin(dataDir, "status");
    expect(status.code).toBe(EXIT_CODES.ok);
    expect(status.stdout).toContain("1 active lease (1 normal, 0 long, 0 hold), 0 tickets waiting.");
    expect(status.stdout).toContain(outcome.lease.id);

    const released = await admin(dataDir, "lease", "release", outcome.lease.id);
    expect(released).toEqual({
      code: EXIT_CODES.ok,
      stdout: `Lease ${outcome.lease.id} ended (revoked_by_user); cleanup starts on c6-a1b2c3.\n`,
      stderr: "",
    });
    // The reset-only cleanup of plan U9 runs asynchronously; the board is free again once it settles.
    await eventually(async () => (await boards(server.url))[0]?.status === "free");
    expect((await boards(server.url))[0]).toMatchObject({ holder: null, unavailableReason: null });
    expect(server.engine.getLease(outcome.lease.id)?.ended).toMatchObject({
      reason: "revoked_by_user",
      detail: "force_release",
    });

    // A repeat meets the registry's doneAnswer (lease_ended, revoked_by_user): the lease is ended, as asked.
    const again = await admin(dataDir, "lease", "release", outcome.lease.id);
    expect(again).toEqual({
      code: EXIT_CODES.ok,
      stdout: `Lease ${outcome.lease.id} had already been ended by the owner (revoked_by_user).\n`,
      stderr: "",
    });
    const againJson = await admin(dataDir, "lease", "release", outcome.lease.id, "--json");
    expect(againJson.code).toBe(EXIT_CODES.ok);
    expect(JSON.parse(againJson.stdout)).toEqual({
      id: outcome.lease.id,
      alreadyEnded: true,
      ended: { reason: "revoked_by_user" },
    });
  });

  it("refuses to release a lease that ended another way, with the lease_ended exit code", async () => {
    const { server, dataDir } = await startTestServer();
    insertBoard(server.repo, { id: "c6-a1b2c3", port: 1 });
    const owner = TEST_PRINCIPAL.owner;
    const outcome = server.engine.requestLease(owner, { selector: { chip: "esp32c6" } });
    if (outcome.kind !== "lease") throw new Error("expected a lease");
    server.engine.releaseLease(owner, outcome.lease.id);
    const result = await admin(dataDir, "lease", "release", outcome.lease.id);
    expect(result.code).toBe(EXIT_CODES.lease_ended);
    expect(result.stderr).toBe(
      `boardyard admin: Lease ${outcome.lease.id} has already ended (released). (lease_ended)\n` +
        "hint: A lease never comes back; request a new one. reason says why it ended.\n",
    );
    const json = await admin(dataDir, "lease", "release", outcome.lease.id, "--json");
    expect(json.code).toBe(EXIT_CODES.lease_ended);
    expect(json.stderr).toBe("");
    expect(ErrorBodySchema.parse(JSON.parse(json.stdout)).error).toMatchObject({
      code: "lease_ended",
      reason: "released",
    });
  });

  it("changes the lease settings the engine reads, so the per-token limit applies at once", async () => {
    const { server, dataDir } = await startTestServer();
    insertBoard(server.repo, { id: "c6-000001", port: 1 });
    insertBoard(server.repo, { id: "c6-000002", port: 2 });
    const set = await admin(dataDir, "settings", "set", "leaseLimitPerToken", "1");
    expect(set.code).toBe(EXIT_CODES.ok);
    expect(set.stdout).toBe(
      "maxDuration            7200\nticketTtl              60\nleaseLimitPerToken     1\nstarvationTimeout      300\n" +
        "longLeaseMaxDuration   604800\nlongLeaseLimitPerChip  none\n",
    );
    const owner = TEST_PRINCIPAL.owner;
    expect(server.engine.requestLease(owner, { selector: { chip: "esp32c6" } }).kind).toBe("lease");
    expect(() => server.engine.requestLease(owner, { selector: { chip: "esp32c6" } })).toThrow(
      expect.objectContaining({ code: "lease_limit" }),
    );
    const shown = await admin(dataDir, "settings", "--json");
    expect(JSON.parse(shown.stdout)).toEqual({
      maxDuration: 7200,
      ticketTtl: 60,
      leaseLimitPerToken: 1,
      starvationTimeout: 300,
      longLeaseMaxDuration: 604_800,
      longLeaseLimitPerChip: null,
    });
  });

  it("sets and removes the long-lease cap per chip", async () => {
    const { dataDir } = await startTestServer();
    const set = await admin(dataDir, "settings", "set", "longLeaseLimitPerChip", "2");
    expect(set.code).toBe(EXIT_CODES.ok);
    expect(set.stdout).toContain("longLeaseLimitPerChip  2\n");
    const removed = await admin(dataDir, "settings", "set", "longLeaseLimitPerChip", "none");
    expect(removed.stdout).toContain("longLeaseLimitPerChip  none\n");
    const refused = await admin(dataDir, "settings", "set", "maxDuration", "none");
    expect(refused.code).not.toBe(EXIT_CODES.ok);
    expect(refused.stderr).toContain("maxDuration must be a positive whole number; got none.");
  });

  it("serves owner routes only", async () => {
    const { server } = await startTestServer();
    const status = await new Promise<number>((resolve, reject) => {
      request({ socketPath: server.adminSocket, path: "/api/v1/boards" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
        .on("error", reject)
        .end();
    });
    expect(status).toBe(403);
  });

  it("replaces a socket file left behind, and refuses while another server answers on it", async () => {
    const dir = tempDir("boardyard-sock-");
    const path = join(dir, "admin.sock");
    const first = await listenAdminSocket(path);
    await expect(listenAdminSocket(path)).rejects.toThrow(`Another boardyard server answers on ${path}`);
    await first.close();
    // A server killed with SIGKILL leaves the socket file behind with nobody listening on it.
    const killed = spawnSync(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`,
    ]);
    expect(killed.signal).toBe("SIGKILL");
    expect(statSync(path).isSocket()).toBe(true);
    const second = await listenAdminSocket(path);
    await second.close();
    writeFileSync(path, "not a socket");
    await expect(listenAdminSocket(path)).rejects.toThrow(`${path} exists and is not a socket`);
  });

  it("answers 503 while the server is starting, then the app it is given", async () => {
    const path = join(tempDir("boardyard-sock-"), "admin.sock");
    const socket = await listenAdminSocket(path);
    const get = () =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        request({ socketPath: path, path: "/healthz" }, (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        })
          .on("error", reject)
          .end();
      });
    const starting = await get();
    expect(starting.status).toBe(503);
    expect(ErrorBodySchema.parse(JSON.parse(starting.body)).error).toMatchObject({
      code: "internal_error",
      message: STARTING_MESSAGE,
      retryable: true,
    });
    socket.serve(() => new Response("ready"));
    expect(await get()).toEqual({ status: 200, body: "ready" });
    await socket.close();
  });
});

describe("a second server on the same data directory", () => {
  it("refuses to start before it opens the database", async () => {
    const dataDir = tempDir("boardyard-claim-");
    const claimed = await listenAdminSocket(join(dataDir, "admin.sock"));
    await expect(startTestServer({ dataDir })).rejects.toThrow(StartupError);
    expect(existsSync(join(dataDir, "boardyard.db"))).toBe(false);
    await claimed.close();
  });

  it("is refused while the first one runs", async () => {
    const { dataDir } = await startTestServer();
    await expect(startTestServer({ dataDir })).rejects.toThrow(
      new StartupError(
        `Another boardyard server answers on ${join(dataDir, "admin.sock")}; stop it first, since one server owns a data directory.`,
      ),
    );
  });
});

describe("boardyard admin", () => {
  it("says when no server answers on the socket", async () => {
    const dataDir = tempDir("boardyard-nosrv-");
    const result = await admin(dataDir, "status");
    expect(result.code).toBe(EXIT_CODES.error);
    expect(result.stderr).toBe(
      `boardyard admin: No boardyard server answers on ${join(dataDir, "admin.sock")} (ENOENT).\n` +
        "hint: Admin commands go through the running server; start it, and check BOARDYARD_DATA_DIR.\n",
    );
  });

  it("refuses unknown commands, options and settings with the usage exit code", async () => {
    const dataDir = tempDir("boardyard-usage-");
    for (const args of [["frobnicate"], ["status", "--verbose"], ["settings", "set", "idleTimeout", "5"]]) {
      expect((await admin(dataDir, ...args)).code, args.join(" ")).toBe(EXIT_CODES.usage);
    }
    expect((await admin(dataDir, "settings", "set", "ticketTtl", "0")).stderr).toContain(
      "ticketTtl must be a positive whole number; got 0.",
    );
    expect((await admin(dataDir, "--help")).code).toBe(EXIT_CODES.ok);
    const none = await admin(dataDir);
    expect(none.code).toBe(EXIT_CODES.usage);
    expect(none.stdout).toBe("");
    expect(none.stderr).toContain("Usage: boardyard admin");
    const json = await admin(dataDir, "frobnicate", "--json");
    expect(json.code).toBe(EXIT_CODES.usage);
    expect(ErrorBodySchema.parse(JSON.parse(json.stdout)).error).toMatchObject({
      code: "invalid_request",
      message: "Unknown command: boardyard admin frobnicate",
    });
  });

  it("prints the status of every lease mode", () => {
    const lease = (id: string, mode: LeaseSummary["mode"], extra: Partial<LeaseSummary> = {}): LeaseSummary => ({
      id,
      state: "active",
      mode,
      owner: { kind: "token", name: "development" },
      label: null,
      ticketId: null,
      boards: ["c6-a1b2c3"],
      createdAt: "2026-11-27T10:00:00.000Z",
      idleExpiresAt: null,
      hardExpiresAt: null,
      until: null,
      ended: null,
      ...extra,
    });
    const status = FarmStatusSchema.parse({
      server: "0.1.0",
      queuedTickets: 2,
      leases: [
        lease("l_normal", "normal", {
          idleExpiresAt: "2026-11-27T10:05:00.000Z",
          hardExpiresAt: "2026-11-27T12:00:00.000Z",
        }),
        lease("l_long", "long", { until: "2026-11-30T00:00:00.000Z" }),
        lease("l_hold", "hold", { owner: { kind: "owner", name: "owner" } }),
      ],
    });
    expect(formatStatus(status)).toBe(
      "boardyard 0.1.0: 3 active leases (1 normal, 1 long, 1 hold), 2 tickets waiting.\n\n" +
        "LEASE     MODE    STATE   OWNER              BOARDS     SINCE                     ENDS\n" +
        "l_normal  normal  active  token development  c6-a1b2c3  2026-11-27T10:00:00.000Z  idle 2026-11-27T10:05:00.000Z, max 2026-11-27T12:00:00.000Z\n" +
        "l_long    long    active  token development  c6-a1b2c3  2026-11-27T10:00:00.000Z  until 2026-11-30T00:00:00.000Z\n" +
        "l_hold    hold    active  owner owner        c6-a1b2c3  2026-11-27T10:00:00.000Z  never\n",
    );
    expect(formatStatus({ server: "0.1.0", queuedTickets: 0, leases: [] })).toBe(
      "boardyard 0.1.0: 0 active leases (0 normal, 0 long, 0 hold), 0 tickets waiting.\n",
    );
  });
});
