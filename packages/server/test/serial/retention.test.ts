import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { lease, logSegment } from "../../src/db/schema.ts";
import { DISK_FLOOR_BYTES, DISK_RESUME_MARGIN_BYTES, DiskGuard } from "../../src/serial/disk-guard.ts";
import { LogRetention } from "../../src/serial/retention.ts";
import { apiSetup } from "../api/helpers.ts";
import { startTestServer } from "../helpers.ts";

async function farm() {
  const { repo, clock, dataDir, call, logger } = await apiSetup();
  const free = vi.fn(async () => DISK_FLOOR_BYTES + DISK_RESUME_MARGIN_BYTES);
  const retention = new LogRetention(repo, dataDir, logger, free);
  function session(id: string, daysAgo: number | null, bytes: number, boardId = "board") {
    const endedAt = daysAgo === null ? null : new Date(clock.now().getTime() - daysAgo * 86_400_000);
    repo.db
      .insert(lease)
      .values({
        id,
        mode: "normal",
        ownerKind: "token",
        ownerName: "agent",
        createdAt: endedAt ?? clock.now(),
        endedAt,
        endReason: endedAt ? "released" : null,
      })
      .run();
    const path = join("logs", id, boardId, "000001.log");
    repo.db
      .insert(logSegment)
      .values({ leaseId: id, boardId, seq: 1, path, bootId: "run", startedMonoUs: 0, startedAt: clock.now() })
      .run();
    const file = join(dataDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.alloc(bytes));
    return file;
  }
  return {
    retention,
    logger,
    repo,
    dataDir,
    clock,
    call,
    free,
    session,
    sweep: (low = false) => retention.sweep(clock.now(), low, () => false),
  };
}

it("expires sessions by lease end, keeping the 30-day boundary and live logs", async () => {
  const { repo, session, sweep } = await farm();
  const active = session("active", null, 3);
  const boundary = session("boundary", 30, 2);
  const expired = session("expired", 31, 1);
  await sweep();
  expect([expired, boundary, active].map(existsSync)).toEqual([false, true, true]);
  expect(
    repo.db
      .select()
      .from(logSegment)
      .all()
      .map((row) => row.leaseId),
  ).toEqual(["active", "boundary"]);
});

it("counts active bytes, removing only the oldest ended sessions needed to meet the size limit", async () => {
  const { call, session, sweep } = await farm();
  const newer = session("newer", 1, 2);
  const active = session("active", null, 8);
  const oldest = session("oldest", 2, 4);
  const limits = (maxBytes: number) => call("PATCH", "/settings/logs", { as: "owner", body: { maxBytes } });
  expect(await limits(10)).toMatchObject({ status: 200, body: { maxAgeDays: 30, maxBytes: 10 } });
  await sweep();
  expect([oldest, newer, active].map(existsSync)).toEqual([false, true, true]);
  await limits(5);
  await sweep();
  expect([newer, active].map(existsSync)).toEqual([false, true]);
});

it("reclaims multiple ended sessions inside the margin without pausing recording", async () => {
  const { clock, free, session, sweep } = await farm();
  const oldest = session("oldest", 3, 4);
  const next = session("next", 2, 4);
  const newest = session("newest", 1, 4);
  const margin = DISK_FLOOR_BYTES + DISK_RESUME_MARGIN_BYTES;
  free
    .mockResolvedValueOnce(margin - 2)
    .mockResolvedValueOnce(margin - 2)
    .mockResolvedValueOnce(margin - 1);
  let sweeping: Promise<void> | undefined;
  const guard = new DiskGuard({
    path: ".",
    clock,
    freeBytes: free,
    onChecked: (pressure) => {
      if (pressure) sweeping = sweep(true);
    },
  });
  const writer = { pause: vi.fn(), resume: vi.fn() };
  guard.add(writer);
  await guard.check();
  await sweeping;
  expect([oldest, next, newest].map(existsSync)).toEqual([false, false, true]);
  expect(writer.pause).not.toHaveBeenCalled();
});

it("reports actual log bytes including open segments and filesystem space to the owner", async () => {
  const { session, call } = await farm();
  session("active", null, 13);
  session("ended", 1, 21);
  const usage = await call("GET", "/settings/logs", { as: "owner" });
  expect(usage).toMatchObject({
    status: 200,
    body: { totalBytes: 34, maxAgeDays: 30, maxBytes: 2_000_000_000, freeBytes: expect.any(Number) },
  });
  expect((await call("GET", "/settings/logs")).status).toBe(403);
  expect((await call("PATCH", "/settings/logs", { as: "owner", body: { maxBytes: 0 } })).status).toBe(400);
});

it("runs a later sweep on the server clock while an active session keeps its files", async () => {
  const { dataDir, clock, session, repo } = await farm();
  const active = session("active", null, 2);
  const old = session("old", 31, 2);
  await startTestServer({ dataDir, clock });
  await vi.waitFor(() =>
    expect(repo.db.select().from(logSegment).where(eq(logSegment.leaseId, "old")).get()).toBeUndefined(),
  );
  expect(existsSync(old)).toBe(false);
  const later = session("later", 31, 2);
  clock.advance(60_000);
  await vi.waitFor(() => expect(existsSync(later)).toBe(false));
  expect(existsSync(active)).toBe(true);
});

it("preserves omitted limits across partial and empty updates", async () => {
  const { call } = await farm();
  const patch = (body: object) => call("PATCH", "/settings/logs", { as: "owner", body });
  await patch({ maxBytes: 1500 });
  for (const body of [{ maxAgeDays: 5 }, {}]) {
    expect(await patch(body)).toEqual({
      status: 200,
      body: { maxBytes: 1500, maxAgeDays: 5, longLeaseMaxBytes: 1_000_000_000 },
    });
  }
});

it("defers a session with pending recording work and continues past an invalid lease directory", async () => {
  const { session, clock, retention, logger } = await farm();
  const invalid = session("invalid/path", 40, 4);
  const pending = session("pending", 35, 4, "closing");
  const expired = session("expired", 32, 4);
  await retention.sweep(clock.now(), false, (board) => board === "closing");
  expect([invalid, pending, expired].map(existsSync)).toEqual([true, true, false]);
  expect(logger.lines).toContainEqual({
    level: "error",
    message: 'log retention: invalid lease directory "invalid/path" in segment index',
    error: undefined,
  });
  await retention.sweep(clock.now(), false, () => false);
  expect(existsSync(pending)).toBe(false);
  expect(logger.lines.filter((line) => line.message.includes("invalid lease directory"))).toHaveLength(1);
});

it("finishes an interrupted deletion even when usage is back below the limit", async () => {
  const { session, repo, sweep } = await farm();
  unlinkSync(session("pruned", 1, 4));
  session("active", null, 2);
  await sweep();
  expect(repo.db.select({ leaseId: logSegment.leaseId }).from(logSegment).all()).toEqual([{ leaseId: "active" }]);
});
