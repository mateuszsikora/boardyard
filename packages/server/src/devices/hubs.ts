// Records hubs and their slots in SQLite on first sight (plan U5): the hub's identity (VID/PID plus USB path),
// which the post-1.0 power verification (plan U29) keys its results on, and one `slot` row per slot, which board
// interfaces (plan U6) refer to. Documented in docs/features/boards-technical.md.

import { eq } from "drizzle-orm";
import type { Repository } from "../db/repository.ts";
import { hub as hubTable, slot as slotTable } from "../db/schema.ts";
import type { HubInfo } from "./topology.ts";

export type HubRecord = {
  /** True when no hub was recorded at this path before. */
  created: boolean;
  /** The identity recorded before, when a hub with another VID/PID now sits at this path. */
  replaced: { vid: string; pid: string } | null;
  /** Slots recorded for the first time. */
  newSlots: string[];
};

/**
 * Writes `hub` and its slots in one transaction. A hub path seen before with another VID/PID is a different hub
 * at the same place: its identity and `first_seen_at` are replaced, and its slots start over as new slots do
 * (backend `none`, verdict `unverified`, state `unknown`), since what was learnt about power holds for one hub
 * (docs/spec.md, "Automatic power verification"). A slot row is never deleted, because boards and their history
 * refer to it; its `usb3_twin` is kept up to date.
 */
export function recordHub(repo: Repository, hub: HubInfo, now: Date): HubRecord {
  return repo.transaction((tx) => {
    const before = tx.select().from(hubTable).where(eq(hubTable.path, hub.path)).get();
    let replaced: HubRecord["replaced"] = null;
    if (before === undefined) {
      tx.insert(hubTable).values({ path: hub.path, vid: hub.vid, pid: hub.pid, firstSeenAt: now }).run();
    } else if (before.vid !== hub.vid || before.pid !== hub.pid) {
      replaced = { vid: before.vid, pid: before.pid };
      tx.update(hubTable)
        .set({ vid: hub.vid, pid: hub.pid, firstSeenAt: now })
        .where(eq(hubTable.path, hub.path))
        .run();
      tx.update(slotTable)
        .set({ powerBackend: "none", powerVerdict: "unverified", powerVerdictAt: null, powerState: "unknown" })
        .where(eq(slotTable.hubPath, hub.path))
        .run();
    }
    const newSlots: string[] = [];
    for (const slot of hub.slots) {
      const inserted = tx
        .insert(slotTable)
        .values({ id: slot.id, hubPath: slot.hubPath, port: slot.port, usb3Twin: slot.usb3Twin, firstSeenAt: now })
        .onConflictDoNothing()
        .run();
      if (inserted.changes > 0) newSlots.push(slot.id);
      else tx.update(slotTable).set({ usb3Twin: slot.usb3Twin }).where(eq(slotTable.id, slot.id)).run();
    }
    return { created: before === undefined, replaced, newSlots };
  });
}
