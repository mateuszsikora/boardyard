import { describe, expect, it } from "vitest";
import { listNotifications } from "../../src/events/notifications.ts";
import {
  newestRelease,
  RELEASES_URL,
  VERSION_CHECK_FIRST_DELAY_MS,
  VERSION_CHECK_INTERVAL_MS,
  VERSION_CHECK_KEYS,
  VersionCheck,
} from "../../src/events/version-check.ts";
import { MemoryLogger } from "../helpers.ts";
import { setup } from "../leases/helpers.ts";

const release = (tag: string, extra: object = {}) => ({
  tag_name: tag,
  html_url: `https://github.com/mateuszsikora/boardyard/releases/tag/${tag}`,
  draft: false,
  prerelease: tag.startsWith("v0."),
  ...extra,
});

/** A fake `fetch` that answers `body` (or fails with `error`) and records each request. */
function fakeFetch(answer: { body?: unknown; status?: number; error?: Error }) {
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    requests.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    if (answer.error !== undefined) throw answer.error;
    return new Response(JSON.stringify(answer.body ?? []), { status: answer.status ?? 200 });
  }) as typeof globalThis.fetch;
  return { fetch, requests, answer };
}

async function checkSetup(current: string, answer: Parameters<typeof fakeFetch>[0]) {
  const t = await setup();
  const fake = fakeFetch(answer);
  const logger = new MemoryLogger();
  const check = new VersionCheck({ scheduler: t.engine.scheduler, clock: t.clock, current, fetch: fake.fetch, logger });
  const notifications = () => listNotifications(t.repo.db, 50).notifications;
  return { ...t, check, fake, logger, notifications };
}

/** Lets the fake fetch and the check after it settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe("version check", () => {
  it("stores one new version notification for a newer release, once", async () => {
    const t = await checkSetup("0.3.1", { body: [release("v0.3.1"), release("v0.4.0"), release("v0.3.2")] });
    expect(await t.check.check()).toBe("notified");
    expect(await t.check.check()).toBe("current");
    expect(t.fake.requests).toHaveLength(2);
    expect(t.fake.requests[0]).toMatchObject({ url: RELEASES_URL, headers: { "user-agent": "boardyard/0.3.1" } });
    expect(t.notifications()).toEqual([
      expect.objectContaining({
        type: "server.new_version",
        level: "info",
        text: "boardyard 0.4.0 is available; this server runs 0.3.1.",
        url: "https://github.com/mateuszsikora/boardyard/releases/tag/v0.4.0",
        read: false,
      }),
    ]);
    expect(t.check.latest()).toEqual({ version: "0.4.0", answeredAt: "2026-11-27T10:00:00.000Z" });
  });

  it("stores nothing for the same or an older release", async () => {
    for (const current of ["0.4.0", "1.0.0"]) {
      const t = await checkSetup(current, { body: [release("v0.4.0")] });
      expect(await t.check.check()).toBe("current");
      expect(t.notifications()).toEqual([]);
    }
  });

  it("makes no request on a server that runs no release", async () => {
    const t = await checkSetup("dev", { body: [release("v0.4.0")] });
    expect(await t.check.check()).toBe("unversioned");
    expect(t.fake.requests).toHaveLength(0);
  });

  it("forgets an earlier finding when an answer holds no release", async () => {
    const t = await checkSetup("0.3.1", { body: [release("v0.3.1")] });
    await t.check.check();
    expect(t.check.latest().version).toBe("0.3.1");
    t.fake.answer.body = [release("v0.5.0", { draft: true })];
    t.clock.advance(1000);
    expect(await t.check.check()).toBe("current");
    expect(t.check.latest()).toEqual({ version: null, answeredAt: "2026-11-27T10:00:01.000Z" });
  });

  it("makes no request while the check is turned off, also when its timer fires", async () => {
    const t = await checkSetup("0.3.1", { body: [release("v0.4.0")] });
    t.repo.setSetting("versionCheck.enabled", false, t.clock.now());
    t.check.start();
    expect(await t.check.check()).toBe("disabled");
    t.clock.advance(VERSION_CHECK_FIRST_DELAY_MS + 3 * VERSION_CHECK_INTERVAL_MS);
    await settle();
    expect(t.fake.requests).toHaveLength(0);
    expect(t.notifications()).toEqual([]);
    t.check.stop();
  });

  it("stores nothing and logs one warning while GitHub cannot be reached", async () => {
    const t = await checkSetup("0.3.1", { error: new TypeError("fetch failed") });
    expect(await t.check.check()).toBe("failed");
    expect(await t.check.check()).toBe("failed");
    t.fake.answer.error = undefined;
    t.fake.answer.status = 503;
    expect(await t.check.check()).toBe("failed");
    expect(t.notifications()).toEqual([]);
    expect(t.logger.lines).toEqual([
      {
        level: "warn",
        message: "version check: no answer from GitHub Releases (fetch failed); trying again in a day.",
      },
    ]);
    expect(t.errors).toEqual([]);
    // Once it answers, the next failure is reported again.
    t.fake.answer.status = 200;
    t.fake.answer.body = [release("v0.3.1")];
    expect(await t.check.check()).toBe("current");
    t.fake.answer.error = new TypeError("fetch failed");
    await t.check.check();
    expect(t.logger.lines.filter((line) => line.level === "warn")).toHaveLength(2);
  });

  it("asks a minute after the start, then once a day", async () => {
    const t = await checkSetup("0.3.1", { body: [release("v0.3.1")] });
    t.check.start();
    t.clock.advance(VERSION_CHECK_FIRST_DELAY_MS - 1);
    await settle();
    expect(t.fake.requests).toHaveLength(0);
    t.clock.advance(1);
    await settle();
    expect(t.fake.requests).toHaveLength(1);
    t.clock.advance(VERSION_CHECK_INTERVAL_MS - 1);
    await settle();
    expect(t.fake.requests).toHaveLength(1);
    t.clock.advance(1);
    await settle();
    expect(t.fake.requests).toHaveLength(2);
    t.check.stop();
  });

  it("waits a day from the last check of an earlier run", async () => {
    const t = await checkSetup("0.3.1", { body: [release("v0.3.1")] });
    const lastCheck = new Date(t.clock.now().getTime() - 6 * 60 * 60 * 1000);
    t.repo.setSetting(VERSION_CHECK_KEYS.checkedAt, lastCheck.toISOString(), t.clock.now());
    t.check.start();
    t.clock.advance(18 * 60 * 60 * 1000 - 1);
    await settle();
    expect(t.fake.requests).toHaveLength(0);
    t.clock.advance(1);
    await settle();
    expect(t.fake.requests).toHaveLength(1);
    t.check.stop();
  });

  it("checks soon after the owner turns it back on, when the last check is a day old", async () => {
    const t = await checkSetup("0.3.1", { body: [release("v0.3.1")] });
    t.repo.setSetting("versionCheck.enabled", false, t.clock.now());
    t.check.start();
    t.clock.advance(VERSION_CHECK_FIRST_DELAY_MS);
    await settle();
    t.clock.advance(2 * VERSION_CHECK_INTERVAL_MS);
    t.repo.setSetting("versionCheck.enabled", true, t.clock.now());
    t.check.rearm();
    t.clock.advance(VERSION_CHECK_FIRST_DELAY_MS);
    await settle();
    expect(t.fake.requests).toHaveLength(1);
    t.check.stop();
  });
});

describe("newestRelease", () => {
  it("takes the highest release tag, without drafts, semantic prereleases and pages off https", () => {
    const body = [
      release("v0.5.0", { draft: true }),
      release("v1.0.0-rc.1"),
      release("v0.4.1"),
      release("nightly"),
      release("0.4.2"),
      release("v0.4.10"),
      release("v0.9.0", { html_url: "http://example.com/v0.9.0" }),
    ];
    expect(newestRelease(body, "0.4.0")?.version).toBe("0.4.10");
    expect(newestRelease(body, "1.0.0-rc.0")?.version).toBe("1.0.0-rc.1");
    expect(newestRelease([], "0.4.0")).toBeNull();
    expect(() => newestRelease({ message: "Not Found" }, "0.4.0")).toThrow();
  });
});
