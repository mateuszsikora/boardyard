// `GET /api/v1/boards` and `GET /api/v1/boards/:id` (docs/spec.md, "API"; plan R22): every board as the API
// returns it, built from SQLite, the lease engine and the board registry's presence (plan U6), and the part of a
// board a lease item carries. Documented in docs/features/api-technical.md.

import {
  type Board,
  BoardDetailSchema,
  BoardIdSchema,
  type BoardLeaseHistoryEntry,
  BoardListSchema,
  BoardyardError,
  type Capabilities,
  type Health,
  type Holder,
  type InterfaceType,
  type LeaseBoard,
  SIM_FAMILY,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, asc, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { GENERIC_SERIAL } from "../boards/identity.ts";
import type { BoardPresence } from "../boards/registry.ts";
import { RATED_ERASE_CYCLES } from "../cleanup/flash-ranges.ts";
import type { Queryable } from "../db/repository.ts";
import {
  board,
  boardHealth,
  boardInterface,
  boardSettings,
  DEFAULT_CLEANUP,
  lease,
  leaseItem,
  simBoard,
  slot,
} from "../db/schema.ts";
import type { DriverCapabilities } from "../drivers/contract.ts";
import { isMatchable } from "../leases/allocator.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import { loadBoards, queuedTickets, reservedBoards, ticketSelectors } from "../leases/store.ts";
import { unavailableReason } from "../leases/unavailable.ts";
import { hasRealPower } from "../power/backend.ts";
import { defineRoute, json } from "./route.ts";

/** How many of a board's leases `GET /boards/:id` lists, newest first. */
export const RECENT_LEASES = 20;

/** The interface the tunnel prefers first: a UART bridge cannot be taken over by the firmware (plan KTD9). */
export const TUNNEL_ORDER: readonly InterfaceType[] = ["uart", "usb-serial-jtag", "usb-cdc"];

/**
 * Which interfaces are present, from the board registry. Null where there is none (route tests): every board that
 * is not `offline` then has all its interfaces present, on no known tty, and capabilities come from the family.
 */
type Presence = BoardPresence | null;

export function powerSlotId(boardId: string, lastSlotId: string | null, pinned: string | null, presence: Presence) {
  if (pinned || !presence) return pinned ?? lastSlotId;
  for (const type of TUNNEL_ORDER) {
    const device = presence.interfaceOf(boardId, type);
    if (device) return device.slot;
  }
  return null;
}

const listBoards = defineRoute("listBoards", {
  responses: { 200: json(BoardListSchema, "Every board the farm knows, present or not, ordered by ID.") },
});

const getBoard = defineRoute("getBoard", {
  request: { params: z.object({ id: BoardIdSchema }) },
  responses: { 200: json(BoardDetailSchema, "The board, with its most recent leases, newest first.") },
});

/**
 * What a board can do: what its family's driver declares (`driver`), and without one what an ESP board can do
 * (reset, bootloader, flash, and a power cycle by an RTS reset, plan KTD14) for `esp` and nothing but serial for
 * any other family. No v1 slot cuts VBUS, and JTAG comes later; `efuse_writable` follows the board's settings.
 */
export function capabilitiesOf(
  family: string,
  efuseProtection: boolean,
  driver?: DriverCapabilities,
  realPower = false,
): Capabilities {
  const esp = family === "esp" || family === SIM_FAMILY;
  const declared = driver ?? { reset: esp, bootloader: esp, flash: esp, power_cycle: esp ? "emulated" : "none" };
  return {
    serial: true,
    reset: declared.reset,
    bootloader: declared.bootloader,
    flash: declared.flash,
    power: realPower,
    power_cycle: realPower ? "real" : declared.power_cycle,
    jtag: false,
    efuse_writable: !efuseProtection,
  };
}

const iso = (date: Date | null | undefined) => (date === null || date === undefined ? null : date.toISOString());

type BoardRow = {
  simId: string | null;
  board: typeof board.$inferSelect;
  settings: typeof boardSettings.$inferSelect | null;
  health: typeof boardHealth.$inferSelect | null;
  slot: typeof slot.$inferSelect | null;
};

/** The boards with their settings, health and last slot, ordered by ID; only `ids` when given. */
function boardRows(q: Queryable, ids: readonly string[] | undefined, presence: Presence): BoardRow[] {
  const targets = q
    .select({ boardId: leaseItem.boardId, slotId: leaseItem.powerSlotId })
    .from(leaseItem)
    .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
    .where(and(isNull(lease.endedAt), isNotNull(leaseItem.powerSlotId)))
    .as("power_target");
  const rows = q
    .select({ board, simId: simBoard.id, settings: boardSettings, health: boardHealth, slot, pinned: targets.slotId })
    .from(board)
    .leftJoin(simBoard, eq(simBoard.id, board.id))
    .leftJoin(boardSettings, eq(boardSettings.boardId, board.id))
    .leftJoin(boardHealth, eq(boardHealth.boardId, board.id))
    .leftJoin(targets, eq(targets.boardId, board.id))
    .leftJoin(slot, eq(slot.id, board.lastSlotId))
    .where(ids === undefined ? undefined : inArray(board.id, [...ids]))
    .orderBy(asc(board.id))
    .all();
  return rows.map((row) => {
    const id = powerSlotId(row.board.id, row.board.lastSlotId, row.pinned, presence);
    if (id === null) return { ...row, slot: null };
    if (id === row.slot?.id) return row;
    return { ...row, slot: q.select().from(slot).where(eq(slot.id, id)).get() ?? null };
  });
}

/** Each board's interface rows, the one the tunnel prefers first. */
function interfaceRows(q: Queryable, ids?: readonly string[]): Map<string, (typeof boardInterface.$inferSelect)[]> {
  const interfaces = new Map<string, (typeof boardInterface.$inferSelect)[]>();
  for (const row of q
    .select()
    .from(boardInterface)
    .where(ids === undefined ? undefined : inArray(boardInterface.boardId, [...ids]))
    .orderBy(asc(boardInterface.id))
    .all()) {
    interfaces.set(row.boardId, [...(interfaces.get(row.boardId) ?? []), row]);
  }
  for (const list of interfaces.values()) {
    list.sort((a, b) => TUNNEL_ORDER.indexOf(a.type) - TUNNEL_ORDER.indexOf(b.type));
  }
  return interfaces;
}

/** The fields of a board a lease item carries (`LeaseBoard`), and the interface its tunnel uses. */
type BoardBasics = { board: LeaseBoard; tunnelInterface: InterfaceType | null };

/** Whether the board is present: from the registry, or without one, unless it is `offline`. */
function isPresent(row: BoardRow, presence: Presence): boolean {
  if (row.board.family === SIM_FAMILY) return row.simId !== null;
  return presence === null ? row.board.status !== "offline" : presence.isPresent(row.board.id);
}

/**
 * What the cleanup pipeline (cleanup/pipeline.ts, `#clean`) will do after the board's lease: an esp or simulated
 * board gets its `cleanup` setting, a generic-serial board no cleanup, and any other family only a reset and a probe
 * (`#other`). A family whose cleanup comes to follow the setting belongs with esp here.
 */
function cleanupOf(row: BoardRow): LeaseBoard["cleanup"] {
  if (row.board.family === GENERIC_SERIAL) return null;
  if (row.board.family === "esp" || row.board.family === SIM_FAMILY) return row.settings?.cleanup ?? DEFAULT_CLEANUP;
  return "reset";
}

function basicsOf(
  row: BoardRow,
  own: readonly (typeof boardInterface.$inferSelect)[],
  presence: Presence,
): BoardBasics {
  const boardPresent = row.board.status !== "offline";
  const interfaces: LeaseBoard["interfaces"] = own.map((each) => {
    const device = presence?.interfaceOf(row.board.id, each.type);
    return {
      type: each.type,
      slot: each.slotId,
      vid: each.vid,
      pid: each.pid,
      serial: each.usbSerial,
      tty: device?.tty ?? null,
      present: presence === null ? boardPresent : device !== undefined,
    };
  });
  if (row.board.family === SIM_FAMILY)
    interfaces.push({
      type: "uart",
      slot: null,
      vid: null,
      pid: null,
      serial: null,
      tty: null,
      present: row.simId !== null,
    });
  const tunnel = interfaces.find((each) => each.present);
  return {
    board: {
      id: row.board.id,
      family: row.board.family,
      chip: row.board.chip,
      slot: tunnel?.slot ?? row.board.lastSlotId,
      interfaces,
      recoverable: row.board.recoverable,
      capabilities: capabilitiesOf(
        row.board.family,
        row.settings?.efuseProtection ?? true,
        presence?.capabilities(row.board.family),
        hasRealPower(row.slot, presence?.switchesPorts?.() === true),
      ),
      tags: row.settings?.tags ?? [],
      cleanup: cleanupOf(row),
      hardware: row.board.hardware ?? null,
    },
    tunnelInterface: tunnel?.type ?? null,
  };
}

/**
 * The `LeaseBoard` of each board in `ids`, with the interface its tunnel uses (the first present one in
 * TUNNEL_ORDER), for lease responses.
 */
export function leaseBoards(q: Queryable, ids: readonly string[], presence: Presence = null): Map<string, BoardBasics> {
  if (ids.length === 0) return new Map();
  const interfaces = interfaceRows(q, ids);
  return new Map(
    boardRows(q, ids, presence).map((row) => [
      row.board.id,
      basicsOf(row, interfaces.get(row.board.id) ?? [], presence),
    ]),
  );
}

/**
 * Every board as `GET /boards` returns it (only `ids` when given), ordered by ID. Which interfaces are present
 * and on which tty comes from `presence` (the board registry); see Presence for null.
 */
export function boardViews(
  q: Queryable,
  engine: LeaseEngine,
  ids?: readonly string[],
  presence: Presence = null,
): Board[] {
  const rows = boardRows(q, ids, presence);
  const interfaces = interfaceRows(q, ids);

  const holders = new Map<string, Holder>();
  for (const active of engine.listLeases(undefined, { active: true })) {
    for (const item of active.items) {
      holders.set(item.boardId, {
        owner: active.owner,
        leaseId: active.id,
        mode: active.mode,
        since: active.createdAt,
        idleExpiresAt: active.idleExpiresAt,
        hardExpiresAt: active.hardExpiresAt,
        until: active.until,
        note: active.note,
        label: active.label,
      });
    }
  }

  const tickets = queuedTickets(q).map((queued) => ticketSelectors(q, queued.id));
  const reserved = reservedBoards(q);
  const wanted = ids === undefined ? undefined : new Set(ids);
  const queueLength = new Map(
    (wanted === undefined ? loadBoards(q) : loadBoards(q).filter((candidate) => wanted.has(candidate.id))).map(
      (candidate) => [
        candidate.id,
        tickets.filter((selectors) => selectors.some((selector) => isMatchable(candidate, selector))).length,
      ],
    ),
  );

  return rows.map((row) => {
    const { board: basics } = basicsOf(row, interfaces.get(row.board.id) ?? [], presence);
    const { board: boardRow, settings, health, slot: lastSlot } = row;
    const holder = holders.get(boardRow.id) ?? null;
    const present = isPresent(row, presence);
    return {
      id: basics.id,
      family: basics.family,
      chip: basics.chip,
      status: boardRow.status,
      unavailableReason:
        settings?.excluded === true && holder === null
          ? unavailableReason("disabled")
          : unavailableReason(boardRow.status, {
              detail: boardRow.statusDetail,
              leaseMode: holder?.mode ?? null,
              recoverable: boardRow.recoverable,
              reserved: reserved.has(boardRow.id),
            }),
      fingerprint: { kind: boardRow.fingerprintKind, value: boardRow.fingerprintValue },
      slot: basics.slot,
      interfaces: basics.interfaces,
      recoverable: basics.recoverable,
      capabilities: basics.capabilities,
      power:
        lastSlot !== null && (present || (holder !== null && lastSlot.powerState === "off"))
          ? { backend: lastSlot.powerBackend, verdict: lastSlot.powerVerdict, state: lastSlot.powerState }
          : null,
      tags: basics.tags,
      note: settings?.note ?? null,
      cleanup: basics.cleanup,
      flashSize: boardRow.flashSize,
      hardware: basics.hardware,
      holder,
      queueLength: queueLength.get(boardRow.id) ?? 0,
      health: healthOf(boardRow, health),
    };
  });
}

/** The RECENT_LEASES most recent leases of a board, newest first. */
export function recentLeases(q: Queryable, boardId: string): BoardLeaseHistoryEntry[] {
  return q
    .select({ lease })
    .from(leaseItem)
    .innerJoin(lease, eq(lease.id, leaseItem.leaseId))
    .where(eq(leaseItem.boardId, boardId))
    .orderBy(desc(lease.createdAt), desc(lease.id))
    .limit(RECENT_LEASES)
    .all()
    .map(({ lease: row }) => ({
      leaseId: row.id,
      owner: { kind: row.ownerKind, name: row.ownerName },
      mode: row.mode,
      createdAt: row.createdAt.toISOString(),
      endedAt: iso(row.endedAt),
      endReason: row.endReason,
    }));
}

function healthOf(row: typeof board.$inferSelect, health: typeof boardHealth.$inferSelect | null): Health {
  const scope = row.fingerprintKind === "slot" ? "slot" : "fingerprint";
  const cycles = Math.max(0, ...(health?.eraseRegions ?? []).map((region) => region.cycles));
  return {
    flashWear:
      row.family === "esp" || row.family === SIM_FAMILY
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
    const { repo, engine, presence = null } = services();
    return c.json({ boards: boardViews(repo.db, engine, undefined, presence) }, 200);
  });

  app.openapi(getBoard, (c) => {
    const { repo, engine, presence = null } = services();
    const { id } = c.req.valid("param");
    const [view] = boardViews(repo.db, engine, [id], presence);
    if (view === undefined) {
      throw new BoardyardError("not_found", {
        message: `No board ${id}.`,
        hint: "GET /api/v1/boards lists the boards of this farm.",
      });
    }
    return c.json({ ...view, recentLeases: recentLeases(repo.db, id) }, 200);
  });
}
