import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../../src/db/client.ts";
import {
  EVENT_RETENTION_MS,
  EVENTS_PRUNED_THROUGH_KEY,
  IDEMPOTENCY_KEY_TTL_MS,
  Repository,
} from "../../src/db/repository.ts";
import { board, event, idempotencyKey, lease, leaseItem, setting } from "../../src/db/schema.ts";
import { tempDir } from "./helpers.ts";

const NOW = new Date("2026-11-27T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

async function repository() {
  const opened = await openDatabase({ dataDir: tempDir() });
  return { repo: new Repository(opened.db), opened };
}

describe("Repository", () => {
  it("commits a transaction that returns and rolls back one that throws", async () => {
    const { repo, opened } = await repository();
    try {
      repo.transaction((tx) => repo.setSetting("a", 1, NOW, tx));
      expect(() =>
        repo.transaction((tx) => {
          repo.setSetting("b", 2, NOW, tx);
          throw new Error("transition refused");
        }),
      ).toThrow("transition refused");
      expect(repo.getSetting("a")).toBe(1);
      expect(repo.getSetting("b")).toBeUndefined();
    } finally {
      opened.close();
    }
  });

  it("refuses asynchronous work and rolls it back", async () => {
    const { repo, opened } = await repository();
    try {
      expect(() =>
        // @ts-expect-error work must be synchronous
        repo.transaction(async (tx) => {
          repo.setSetting("late", true, NOW, tx);
        }),
      ).toThrow("Repository.transaction: work must be synchronous; it returned a promise.");
      expect(repo.getSetting("late")).toBeUndefined();
    } finally {
      opened.close();
    }
  });

  it("reports refused async work that fails later as a warning, not an unhandled rejection", async () => {
    const { repo, opened } = await repository();
    const warnings: string[] = [];
    const spy = vi.spyOn(process, "emitWarning").mockImplementation((warning) => {
      warnings.push(String(warning));
    });
    try {
      expect(() =>
        // @ts-expect-error work must be synchronous
        repo.transaction(async () => {
          await null;
          throw new Error("late failure");
        }),
      ).toThrow("Repository.transaction: work must be synchronous; it returned a promise.");
      // Vitest fails the run on an unhandled rejection, which would surface by the next macrotask.
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings).toEqual(["Repository.transaction: refused async work failed later: late failure"]);
    } finally {
      spy.mockRestore();
      opened.close();
    }
  });

  it("stores settings as JSON and overwrites them", async () => {
    const { repo, opened } = await repository();
    try {
      repo.setSetting("logLimits", { ageDays: 30, totalBytes: 2_000_000_000 }, NOW);
      repo.setSetting("logLimits", { ageDays: 7, totalBytes: 1 }, NOW);
      expect(repo.getSetting("logLimits")).toEqual({ ageDays: 7, totalBytes: 1 });
      expect(opened.db.select().from(setting).all()).toHaveLength(1);
    } finally {
      opened.close();
    }
  });

  it("keeps events 30 days, and notifications until 30 days after they were read", async () => {
    const { repo, opened } = await repository();
    try {
      const old = ago(EVENT_RETENTION_MS + 1);
      const recent = ago(EVENT_RETENTION_MS - 1);
      const rows = [
        { type: "old", at: old },
        { type: "recent", at: recent },
        { type: "old-unread-notification", at: old, notification: true },
        { type: "old-notification-read-long-ago", at: old, notification: true, readAt: old },
        { type: "old-notification-read-recently", at: old, notification: true, readAt: recent },
      ];
      opened.db
        .insert(event)
        .values(rows.map((row) => ({ level: "info" as const, data: {}, ...row })))
        .run();

      expect(repo.eventsPrunedThrough()).toBe(0);
      expect(repo.pruneEvents(NOW)).toBe(2);
      // The highest deleted ID: "old-notification-read-long-ago", the fourth row.
      expect(repo.eventsPrunedThrough()).toBe(4);
      expect(repo.getSetting(EVENTS_PRUNED_THROUGH_KEY)).toBe(4);
      expect(repo.pruneEvents(NOW)).toBe(0);
      expect(repo.eventsPrunedThrough()).toBe(4);
      expect(
        opened.db
          .select({ type: event.type })
          .from(event)
          .all()
          .map((row) => row.type),
      ).toEqual(["recent", "old-unread-notification", "old-notification-read-recently"]);
    } finally {
      opened.close();
    }
  });

  it("forgets idempotency keys after 10 minutes", async () => {
    const { repo, opened } = await repository();
    try {
      const key = { ownerKind: "token" as const, ownerName: "laptop-claude", requestHash: "h", ticketId: "t1" };
      opened.db
        .insert(idempotencyKey)
        .values([
          { ...key, key: "expired", createdAt: ago(IDEMPOTENCY_KEY_TTL_MS + 1) },
          { ...key, key: "live", createdAt: ago(IDEMPOTENCY_KEY_TTL_MS - 1) },
        ])
        .run();
      expect(repo.pruneIdempotencyKeys(NOW)).toBe(1);
      expect(
        opened.db
          .select({ key: idempotencyKey.key })
          .from(idempotencyKey)
          .all()
          .map((row) => row.key),
      ).toEqual(["live"]);
    } finally {
      opened.close();
    }
  });
});

describe("schema constraints", () => {
  it("requires a board on a board item, and an end reason exactly when a lease ended", async () => {
    const { opened } = await repository();
    try {
      const { db } = opened;
      db.insert(board)
        .values({
          id: "c6-a1b2c3",
          family: "esp",
          chip: "esp32c6",
          fingerprintKind: "mac",
          fingerprintValue: "40:4c:ca:00:00:01",
          status: "free",
          firstSeenAt: NOW,
          lastSeenAt: NOW,
        })
        .run();
      const owner = { ownerKind: "token" as const, ownerName: "laptop-claude", mode: "normal" as const };
      db.insert(lease)
        .values({ id: "l1", ...owner, createdAt: NOW })
        .run();
      const selector = { chip: "esp32c6" };

      db.insert(leaseItem).values({ leaseId: "l1", position: 0, kind: "board", boardId: "c6-a1b2c3", selector }).run();
      expect(() => db.insert(leaseItem).values({ leaseId: "l1", position: 1, kind: "board", selector }).run()).toThrow(
        /CHECK constraint failed: lease_item_target/,
      );
      expect(() =>
        db
          .insert(lease)
          .values({ id: "l2", ...owner, createdAt: NOW, endedAt: NOW })
          .run(),
      ).toThrow(/CHECK constraint failed: lease_end_reason_with_end/);
      expect(() =>
        db
          .insert(leaseItem)
          .values({ leaseId: "l1", position: 2, kind: "board", boardId: "c3-000000", selector })
          .run(),
      ).toThrow(/FOREIGN KEY constraint failed/);
    } finally {
      opened.close();
    }
  });
});
