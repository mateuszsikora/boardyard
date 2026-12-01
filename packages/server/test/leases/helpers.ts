// Shared helpers of the lease engine tests: a database in a temporary directory, a fake clock, boards inserted
// the way the board registry (plan U6) will, a cleanup handler the test finishes by hand, and the events seen.

import type { BoardStatus, FarmEvent, InterfaceType, Owner } from "@boardyard/shared";
import { EventSchema } from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { afterEach, expect } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { openDatabase } from "../../src/db/client.ts";
import { Repository } from "../../src/db/repository.ts";
import { board, boardInterface, boardSettings, hub, slot } from "../../src/db/schema.ts";
import type { CleanupHandler, CleanupOutcome, CleanupRequest } from "../../src/leases/cleanup.ts";
import { LeaseEngine } from "../../src/leases/engine.ts";
import { tempDir } from "../db/helpers.ts";

export const AGENT: Owner = { kind: "token", name: "laptop-claude" };
export const OTHER: Owner = { kind: "token", name: "ci-runner" };
export const OWNER: Owner = { kind: "owner", name: "owner" };

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** A cleanup handler that waits until the test finishes each board, or finishes at once with `auto`. */
export class ManualCleanup implements CleanupHandler {
  readonly started: CleanupRequest[] = [];
  readonly #pending = new Map<string, (outcome: CleanupOutcome) => void>();
  auto: CleanupOutcome | null = null;
  /** Called synchronously when a cleanup starts, for ordering checks. */
  onStart: (request: CleanupRequest) => void = () => {};

  clean(request: CleanupRequest): Promise<CleanupOutcome> {
    this.started.push(request);
    this.onStart(request);
    if (this.auto !== null) return Promise.resolve(this.auto);
    return new Promise((resolve) => this.#pending.set(request.boardId, resolve));
  }

  get pending(): string[] {
    return [...this.#pending.keys()];
  }

  finish(boardId: string, outcome: CleanupOutcome = { status: "free" }): void {
    const resolve = this.#pending.get(boardId);
    if (resolve === undefined) throw new Error(`no cleanup running for ${boardId}`);
    this.#pending.delete(boardId);
    resolve(outcome);
  }
}

export type BoardSpec = {
  id: string;
  family?: string;
  chip?: string | null;
  status?: BoardStatus;
  tags?: string[];
  recoverable?: boolean;
  interfaces?: InterfaceType[];
  efuseProtection?: boolean;
  excluded?: boolean;
  port?: number;
};

export async function setup(options: { start?: boolean; dataDir?: string; clock?: FakeClock } = {}) {
  const dataDir = options.dataDir ?? tempDir("boardyard-leases-");
  const opened = await openDatabase({ dataDir });
  const repo = new Repository(opened.db);
  const clock = options.clock ?? new FakeClock();
  const cleanup = new ManualCleanup();
  const errors: unknown[] = [];
  const engine = new LeaseEngine({ repo, clock, cleanup, onError: (error) => errors.push(error) });
  const events: FarmEvent[] = [];
  engine.scheduler.subscribe((event) => events.push(event));
  let ports = 0;
  const close = () => {
    engine.stop();
    opened.close();
  };
  closers.push(close);

  const addBoard = (spec: BoardSpec): string => {
    const now = clock.now();
    repo.db.insert(hub).values({ path: "1-2", vid: "0bda", pid: "5411", firstSeenAt: now }).onConflictDoNothing().run();
    const port = spec.port ?? ++ports;
    const slotId = `1-2:${port}`;
    repo.db.insert(slot).values({ id: slotId, hubPath: "1-2", port, firstSeenAt: now }).onConflictDoNothing().run();
    repo.db
      .insert(board)
      .values({
        id: spec.id,
        family: spec.family ?? "esp",
        chip: spec.chip === undefined ? "esp32c6" : spec.chip,
        fingerprintKind: "mac",
        fingerprintValue: `mac-${spec.id}`,
        status: spec.status ?? "free",
        recoverable: spec.recoverable ?? false,
        lastSlotId: slotId,
        firstSeenAt: now,
        lastSeenAt: now,
      })
      .run();
    repo.db
      .insert(boardSettings)
      .values({
        boardId: spec.id,
        tags: spec.tags ?? [],
        efuseProtection: spec.efuseProtection ?? true,
        excluded: spec.excluded ?? false,
        updatedAt: now,
      })
      .run();
    for (const type of spec.interfaces ?? ["uart"]) {
      repo.db
        .insert(boardInterface)
        .values({ boardId: spec.id, type, slotId, vid: "10c4", pid: "ea60", lastSeenAt: now })
        .run();
    }
    return spec.id;
  };

  const boardRow = (id: string) => {
    const row = repo.db.select().from(board).where(eq(board.id, id)).get();
    if (row === undefined) throw new Error(`no board ${id}`);
    return row;
  };

  if (options.start !== false) engine.start();
  return { dataDir, engine, clock, repo, opened, cleanup, events, errors, addBoard, boardRow, close };
}

/** Every event has the shape the shared schema gives it. */
export function expectValidEvents(events: readonly FarmEvent[]): void {
  for (const event of events) expect(EventSchema.safeParse(event).success, JSON.stringify(event)).toBe(true);
}

export const types = (events: readonly FarmEvent[]) => events.map((event) => event.type);

/** Lets pending promise callbacks (cleanups) run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}
