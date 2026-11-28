// `GET /api/v1/boards` (docs/spec.md, "API"; plan R22): every board as the API returns it, built from SQLite and
// the lease engine. Documented in docs/features/api-technical.md.

import {
  type Board,
  BoardListSchema,
  type Capabilities,
  type Health,
  type Holder,
  type InterfaceType,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { asc, eq } from "drizzle-orm";
import type { AppEnv, Services } from "../app.ts";
import type { Queryable } from "../db/repository.ts";
import { board, boardHealth, boardInterface, boardSettings, slot } from "../db/schema.ts";
import { isMatchable } from "../leases/allocator.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import { loadBoards, queuedTickets, ticketSelectors } from "../leases/store.ts";
import { unavailableReason } from "../leases/unavailable.ts";
import { defineRoute, json } from "./route.ts";

/** Erase cycles a NOR flash sector is rated for (plan KTD24). */
export const RATED_ERASE_CYCLES = 100_000;

const listBoards = defineRoute("listBoards", {
  responses: { 200: json(BoardListSchema, "Every board the farm knows, present or not, ordered by ID.") },
});

/**
 * What a board can do, from its family and settings until drivers report it (plan U6): ESP boards reset, enter the
 * bootloader and flash, and power cycle by an RTS reset (plan KTD14); no v1 slot cuts VBUS, and JTAG comes later.
 */
export function capabilitiesOf(family: string, efuseProtection: boolean): Capabilities {
  const esp = family === "esp";
  return {
    serial: true,
    reset: esp,
    bootloader: esp,
    flash: esp,
    power: false,
    power_cycle: esp ? "emulated" : "none",
    jtag: false,
    efuse_writable: !efuseProtection,
  };
}

const iso = (date: Date | null | undefined) => (date === null || date === undefined ? null : date.toISOString());

/** Every board as `GET /boards` returns it, ordered by ID. */
export function boardViews(q: Queryable, engine: LeaseEngine): Board[] {
  const rows = q
    .select({ board, settings: boardSettings, health: boardHealth, slot })
    .from(board)
    .leftJoin(boardSettings, eq(boardSettings.boardId, board.id))
    .leftJoin(boardHealth, eq(boardHealth.boardId, board.id))
    .leftJoin(slot, eq(slot.id, board.lastSlotId))
    .orderBy(asc(board.id))
    .all();

  const interfaces = new Map<string, (typeof boardInterface.$inferSelect)[]>();
  for (const row of q.select().from(boardInterface).orderBy(asc(boardInterface.id)).all()) {
    interfaces.set(row.boardId, [...(interfaces.get(row.boardId) ?? []), row]);
  }

  const holders = new Map<string, Holder>();
  for (const lease of engine.listLeases(undefined, { active: true })) {
    for (const item of lease.items) {
      holders.set(item.boardId, {
        owner: lease.owner,
        leaseId: lease.id,
        mode: lease.mode,
        since: lease.createdAt,
        idleExpiresAt: lease.idleExpiresAt,
        hardExpiresAt: lease.hardExpiresAt,
        until: lease.until,
      });
    }
  }

  const tickets = queuedTickets(q).map((ticket) => ticketSelectors(q, ticket.id));
  const queueLength = new Map(
    loadBoards(q).map((candidate) => [
      candidate.id,
      tickets.filter((selectors) => selectors.some((selector) => isMatchable(candidate, selector))).length,
    ]),
  );

  return rows.map(({ board: row, settings, health, slot: lastSlot }) => {
    const holder = holders.get(row.id) ?? null;
    const present = row.status !== "offline";
    const tunnelOrder: InterfaceType[] = ["uart", "usb-serial-jtag", "usb-cdc"];
    const own = [...(interfaces.get(row.id) ?? [])].sort(
      (a, b) => tunnelOrder.indexOf(a.type) - tunnelOrder.indexOf(b.type),
    );
    return {
      id: row.id,
      family: row.family,
      chip: row.chip,
      status: row.status,
      unavailableReason:
        settings?.excluded === true && holder === null
          ? unavailableReason("disabled")
          : unavailableReason(row.status, row.statusDetail, holder?.mode ?? null),
      fingerprint: { kind: row.fingerprintKind, value: row.fingerprintValue },
      slot: own[0]?.slotId ?? row.lastSlotId,
      interfaces: own.map((each) => ({
        type: each.type,
        slot: each.slotId,
        vid: each.vid,
        pid: each.pid,
        serial: each.usbSerial,
        tty: null,
        present,
      })),
      recoverable: row.recoverable,
      capabilities: capabilitiesOf(row.family, settings?.efuseProtection ?? true),
      power:
        present && lastSlot !== null
          ? { backend: lastSlot.powerBackend, verdict: lastSlot.powerVerdict, state: lastSlot.powerState }
          : null,
      tags: settings?.tags ?? [],
      note: settings?.note ?? null,
      flashSize: row.flashSize,
      holder,
      queueLength: queueLength.get(row.id) ?? 0,
      health: healthOf(row, health),
    };
  });
}

function healthOf(row: typeof board.$inferSelect, health: typeof boardHealth.$inferSelect | null): Health {
  const scope = row.fingerprintKind === "slot" ? "slot" : "fingerprint";
  const cycles = Math.max(0, ...(health?.eraseRegions ?? []).map((region) => region.cycles));
  return {
    flashWear:
      row.family === "esp"
        ? { estimatedPercent: (cycles / RATED_ERASE_CYCLES) * 100, ratedCycles: RATED_ERASE_CYCLES, lowerBound: true }
        : null,
    lastVerify:
      health?.lastVerifyAt == null || health.lastVerifyOk === null
        ? null
        : { at: health.lastVerifyAt.toISOString(), ok: health.lastVerifyOk },
    lastSelfTest:
      health?.lastSelfTestAt == null || health.lastSelfTestFlash === null
        ? null
        : {
            at: health.lastSelfTestAt.toISOString(),
            flash: health.lastSelfTestFlash,
            psram: health.lastSelfTestPsram,
          },
    lastDeepTest:
      health?.lastDeepTestAt == null || health.lastDeepTestOk === null
        ? null
        : { at: health.lastDeepTestAt.toISOString(), ok: health.lastDeepTestOk },
    odometer: {
      scope: health?.scope ?? scope,
      since: iso(health?.since ?? row.firstSeenAt) as string,
      leases: health?.leases ?? 0,
      leasedSeconds: health?.leasedSeconds ?? 0,
      poweredSeconds: health?.poweredSeconds ?? 0,
      flashWrites: health?.flashWrites ?? 0,
      eraseCycles: cycles,
      cleanups: health?.cleanups ?? 0,
      resets: health?.resets ?? 0,
      powerCycles: health?.powerCycles ?? 0,
      failures: health?.failures ?? {},
    },
  };
}

export function registerBoardRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.openapi(listBoards, (c) => {
    const { repo, engine } = services();
    return c.json({ boards: boardViews(repo.db, engine) }, 200);
  });
}
