// A board's settings (docs/spec.md, "Data model": board_settings; plan U26, R15, R35): reading them, the owner's
// changes in one scheduler command with the pool and queue effects they have, and the check that refuses an LED pin
// whose driving would hang the idle firmware or cut the farm's link to the board. Settings are keyed by board ID,
// which comes from the fingerprint, so they follow a strong fingerprint across slots and stay with the slot for a
// weak one (plan KTD4). Documented in docs/features/boards-technical.md.

import {
  type BoardSettings,
  type BoardSettingsUpdate,
  BoardyardError,
  type ESP_CHIPS,
  type LedSetting,
} from "@boardyard/shared";
import { eq } from "drizzle-orm";
import { PSRAM_TAG } from "../cleanup/flash-health.ts";
import type { Queryable } from "../db/repository.ts";
import { board, boardHealth, boardSettings, DEFAULT_CLEANUP } from "../db/schema.ts";
import type { LeaseEngine } from "../leases/engine.ts";
import { activeLeaseOn } from "../leases/hold.ts";
import type { CommandContext } from "../leases/scheduler.ts";
import { cleanupOf, GENERIC_SERIAL } from "./identity.ts";

type EspChip = (typeof ESP_CHIPS)[number];

/** Statuses excluding a board turns into `disabled` at once; any other status turns into it when the board is free. */
const POOL_STATUSES = new Set(["free", "unidentified"]);

/**
 * The GPIOs `led=auto` drives, per chip, as the idle firmware's `auto_led` picks them (docs/idle-heartbeat-v1.md):
 * WS2812 data on GPIO48 and GPIO38 on esp32s3 (DevKitC-1 v1.0 and v1.1), GPIO8 on esp32c3 and esp32c6 (a WS2812 or
 * an active-low LED), a plain LED on GPIO2 on esp32.
 */
export const AUTO_LED_PINS: Readonly<Record<EspChip, readonly number[]>> = {
  esp32: [2],
  esp32s3: [48, 38],
  esp32c3: [8],
  esp32c6: [8],
};

/** A pin range and why the LED may not use it. */
type Reserved = { from: number; to: number; why: string; psram?: true };

/**
 * Per chip, the GPIOs that exist and can drive an output, and the ones an LED may not use, checked against the
 * datasheets (ESP32 v4.x section 2.2, the ESP32-PICO-D4 and ESP32-WROVER-E datasheets, ESP32-S3 v1.x section 2.3,
 * ESP32-C3 v1.x section 2.3, ESP32-C6 v1.x section 2.3):
 * - the SPI flash and PSRAM pins, whose driving hangs the firmware: GPIO6–11 on esp32, plus GPIO16–17 (the in-package
 *   flash of an ESP32-PICO-D4, the PSRAM of a WROVER module); GPIO26–32 on esp32s3, plus GPIO33–37 with octal
 *   PSRAM; GPIO12–17 on esp32c3; GPIO24–30 on esp32c6;
 * - USB D− and D+, which a released pin does not give back to USB without a reset: GPIO19–20 on esp32s3, GPIO18–19
 *   on esp32c3, GPIO12–13 on esp32c6;
 * - UART0 TX and RX, the farm's console: GPIO1 and GPIO3 on esp32, GPIO43–44 on esp32s3, GPIO20–21 on esp32c3,
 *   GPIO16–17 on esp32c6.
 */
const CHIP_PINS: Readonly<Record<EspChip, { outputs: readonly [number, number][]; reserved: readonly Reserved[] }>> = {
  esp32: {
    // GPIO20, 24 and 28–31 do not exist; GPIO34–39 are inputs only.
    outputs: [
      [0, 19],
      [21, 23],
      [25, 27],
      [32, 33],
    ],
    reserved: [
      { from: 6, to: 11, why: "a flash pin" },
      { from: 16, to: 17, why: "a flash or PSRAM pin of some modules (ESP32-PICO-D4, WROVER)" },
      { from: 1, to: 1, why: "UART0 TX" },
      { from: 3, to: 3, why: "UART0 RX" },
    ],
  },
  esp32s3: {
    outputs: [
      [0, 21],
      [26, 48],
    ],
    reserved: [
      { from: 26, to: 32, why: "a flash pin" },
      { from: 33, to: 37, why: "an octal PSRAM pin", psram: true },
      { from: 19, to: 20, why: "a USB pin" },
      { from: 43, to: 44, why: "UART0" },
    ],
  },
  esp32c3: {
    outputs: [[0, 21]],
    reserved: [
      { from: 12, to: 17, why: "a flash pin" },
      { from: 18, to: 19, why: "a USB pin" },
      { from: 20, to: 21, why: "UART0" },
    ],
  },
  esp32c6: {
    outputs: [[0, 30]],
    reserved: [
      { from: 24, to: 30, why: "a flash pin" },
      { from: 12, to: 13, why: "a USB pin" },
      { from: 16, to: 17, why: "UART0" },
    ],
  },
};

const isEspChip = (chip: string | null): chip is EspChip => chip !== null && Object.hasOwn(CHIP_PINS, chip);

/** Whether the board has PSRAM: `yes` from the self-test or the `psram` tag, `no` once a self-test found none. */
export type PsramKnown = "yes" | "no" | "unknown";

/**
 * Why `led` cannot be the LED of a board of `family` and `chip`, or null when it can. `auto` and `none` always can.
 * A manual pin needs an ESP board whose chip the farm knows, a pin that exists and drives an output, and none of the
 * reserved pins of CHIP_PINS. The octal PSRAM pins of an S3 are refused unless a self-test showed the board has no
 * PSRAM, since an octal-PSRAM module cannot be told apart from its chip alone. GPIO16–17 of an esp32 are refused
 * always: PSRAM or not, an ESP32-PICO-D4 uses them for its in-package flash.
 */
export function ledRefusal(family: string, chip: string | null, led: LedSetting, psram: PsramKnown): string | null {
  if (led === "auto" || led === "none") return null;
  const [kind, number] = led.split(":") as [string, string];
  const pin = Number(number);
  const what = kind === "ws2812" ? "a WS2812 on" : "an LED on";
  if (family !== "esp" || !isEspChip(chip)) {
    return `Only an ESP board with a known chip runs the idle firmware that blinks ${what} a pin; use auto or none.`;
  }
  const pins = CHIP_PINS[chip];
  if (!pins.outputs.some(([from, to]) => pin >= from && pin <= to)) {
    return `GPIO${pin} is not an output pin on ${chip}.`;
  }
  const reserved = pins.reserved.find((each) => pin >= each.from && pin <= each.to);
  if (reserved === undefined || (reserved.psram === true && psram === "no")) return null;
  const effect =
    reserved.why === "a USB pin"
      ? "driving it cuts the board's USB link, which comes back only after a reset"
      : reserved.why.startsWith("UART0")
        ? "driving it cuts the farm's console link to the board"
        : "driving it would hang the idle firmware";
  const unless = reserved.psram === true ? " (unless a self-test shows the board has no PSRAM)" : "";
  return `GPIO${pin} is ${reserved.why} on ${chip}${unless}: ${effect}.`;
}

/** The pins `led=auto` drives on a board, or none for a board without idle firmware. */
export function autoLedPins(family: string, chip: string | null): number[] {
  return family === "esp" && isEspChip(chip) ? [...AUTO_LED_PINS[chip]] : [];
}

type SettingsRow = typeof boardSettings.$inferSelect;

/** The settings a board has without a row (a simulated board has none): the schema's defaults. */
function defaults(boardId: string, now: Date): SettingsRow {
  return {
    boardId,
    tags: [],
    note: null,
    efuseProtection: true,
    keepPowered: false,
    cleanup: DEFAULT_CLEANUP,
    excluded: false,
    led: "auto",
    updatedAt: now,
  };
}

function boardRow(q: Queryable, boardId: string) {
  const row = q
    .select({
      family: board.family,
      chip: board.chip,
      status: board.status,
      fingerprintKind: board.fingerprintKind,
      firstSeenAt: board.firstSeenAt,
      needsCleanup: board.needsCleanup,
    })
    .from(board)
    .where(eq(board.id, boardId))
    .get();
  if (row === undefined) {
    throw new BoardyardError("not_found", {
      message: `No board ${boardId}.`,
      hint: "GET /api/v1/boards lists the boards of this farm.",
    });
  }
  return row;
}

function view(boardId: string, row: ReturnType<typeof boardRow>, settings: SettingsRow): BoardSettings {
  return {
    boardId,
    scope: row.fingerprintKind === "slot" ? "slot" : "fingerprint",
    tags: settings.tags,
    note: settings.note,
    efuseProtection: settings.efuseProtection,
    keepPowered: settings.keepPowered,
    cleanup: settings.cleanup,
    excluded: settings.excluded,
    led: settings.led,
    autoLedPins: autoLedPins(row.family, row.chip),
    updatedAt: settings.updatedAt.toISOString(),
  };
}

/** A board's settings; `not_found` for an unknown board. */
export function readBoardSettings(q: Queryable, boardId: string): BoardSettings {
  const row = boardRow(q, boardId);
  const settings = q.select().from(boardSettings).where(eq(boardSettings.boardId, boardId)).get();
  return view(boardId, row, settings ?? defaults(boardId, row.firstSeenAt));
}

/** Whether the board has PSRAM, from its last self-test and its tags; the backup import checks an LED with it too. */
export function psramOf(q: Queryable, boardId: string, tags: readonly string[]): PsramKnown {
  if (tags.includes(PSRAM_TAG)) return "yes";
  const health = q
    .select({ at: boardHealth.lastSelfTestAt, psram: boardHealth.lastSelfTestPsram })
    .from(boardHealth)
    .where(eq(boardHealth.boardId, boardId))
    .get();
  if (health?.at == null) return "unknown";
  return health.psram === null ? "no" : "yes";
}

/** What the owner does first about a board a cleanup after a lease took out of the pool, by its status. */
const OUT_OF_POOL_HINTS: Partial<Record<string, (boardId: string) => string>> = {
  tainted: (id) =>
    `Re-baseline the board first (boardyard admin board rebaseline ${id}, or Re-baseline in the web UI), then change it.`,
  error: (id) => `Retry the board first (boardyard admin board retry ${id}, or Retry in the web UI), then change it.`,
  unreachable: (id) =>
    `Retry the board first (boardyard admin board retry ${id}, or Retry in the web UI), then change it.`,
};

/** Settings fields whose change alters which requests the board can serve. */
const MATCHING_FIELDS = ["tags", "efuseProtection", "excluded"] as const;

/**
 * Applies the owner's `update` to a board's settings in the caller's command (plan U26) and returns the settings
 * after it. An LED setting ledRefusal refuses is `invalid_request`. `excluded: true` turns a `free` or
 * `unidentified` board `disabled` at once (any other status when its lease or cleanup ends, the engine's rule);
 * `excluded: false` turns a `disabled` board back to `free` (`unidentified` for generic-serial). A change to the
 * tags, the eFuse protection or the pool re-evaluates the queue: a ticket may now be granted the board, or lose its
 * last matchable board. A change emits `board.settings`. A change of the eFuse protection while an agent's lease (any
 * lease but a hold) holds the board, or while the cleanup after a lease is still due (`needs_cleanup`), is
 * `board_unavailable`.
 */
export function updateBoardSettingsIn(
  ctx: CommandContext,
  engine: LeaseEngine,
  boardId: string,
  update: BoardSettingsUpdate,
): BoardSettings {
  const row = boardRow(ctx.tx, boardId);
  const current =
    ctx.tx.select().from(boardSettings).where(eq(boardSettings.boardId, boardId)).get() ?? defaults(boardId, ctx.now);
  const next: SettingsRow = {
    ...current,
    ...(update.tags === undefined ? {} : { tags: update.tags }),
    ...(update.note === undefined ? {} : { note: update.note === null || update.note === "" ? null : update.note }),
    ...(update.efuseProtection === undefined ? {} : { efuseProtection: update.efuseProtection }),
    ...(update.keepPowered === undefined ? {} : { keepPowered: update.keepPowered }),
    ...(update.cleanup === undefined ? {} : { cleanup: update.cleanup }),
    ...(update.excluded === undefined ? {} : { excluded: update.excluded }),
    ...(update.led === undefined ? {} : { led: update.led }),
  };
  if (update.efuseProtection !== undefined && update.efuseProtection !== current.efuseProtection) {
    // The flash route and the cleanup read the setting when they run: changed during an agent's lease, or after it
    // but before its cleanup has compared the eFuses (a board unplugged at the end, or handed over to a hold), it
    // would let an agent that never asked for efuse_writable burn eFuses unnoticed, or taint a board one that asked
    // for it was allowed to burn (plan R15).
    const active = activeLeaseOn(ctx.tx, boardId);
    if (active !== undefined && active.mode !== "hold") {
      const by = active.ownerKind === "owner" ? "the owner" : `token ${active.ownerName}`;
      throw new BoardyardError("board_unavailable", {
        message: `The eFuse protection of board ${boardId} cannot change during the lease of ${by}.`,
        hint: "Change it once the lease has ended and the board has been cleaned.",
        details: { status: row.status, field: "efuseProtection" },
      });
    }
    if (row.needsCleanup) {
      // A cleanup that ended `tainted`, `error` or `unreachable` keeps `needs_cleanup` until the owner recovers the
      // board, which does not happen by waiting.
      const out = OUT_OF_POOL_HINTS[row.status];
      throw new BoardyardError("board_unavailable", {
        message:
          out === undefined
            ? `The eFuse protection of board ${boardId} cannot change until the cleanup after its last lease has run.`
            : `The eFuse protection of board ${boardId} cannot change while it is ${row.status} after a lease.`,
        hint:
          out?.(boardId) ??
          (active === undefined
            ? "Change it once the board has been cleaned; an unplugged board is cleaned when it comes back."
            : "The board came to your hold from a lease without a cleanup; change it once you have released the hold and the board has been cleaned."),
        details: { status: row.status, field: "efuseProtection" },
      });
    }
  }
  if (update.led !== undefined) {
    const refused = ledRefusal(row.family, row.chip, update.led, psramOf(ctx.tx, boardId, next.tags));
    if (refused !== null) {
      throw new BoardyardError("invalid_request", {
        message: `led=${update.led} is refused: ${refused}`,
        hint: "Pick another pin, or none for a board whose LED pin drives an attached peripheral.",
        details: { field: "led" },
      });
    }
  }
  const changed = (Object.keys(next) as (keyof SettingsRow)[]).filter(
    (key) => key !== "updatedAt" && key !== "boardId" && JSON.stringify(next[key]) !== JSON.stringify(current[key]),
  );
  if (changed.length > 0) {
    const values = { ...next, updatedAt: ctx.now };
    const { boardId: _key, ...set } = values;
    ctx.tx.insert(boardSettings).values(values).onConflictDoUpdate({ target: boardSettings.boardId, set }).run();
  }
  // The status follows the request even when the flag already had the value, so a board whose status and flag
  // disagree (a board excluded under a lease that has since been freed) can be put right by repeating it.
  if (update.excluded === true && POOL_STATUSES.has(row.status)) {
    engine.transitionBoard(ctx, boardId, "disabled");
  } else if (update.excluded === false && row.status === "disabled") {
    engine.transitionBoard(ctx, boardId, row.family === GENERIC_SERIAL ? "unidentified" : "free");
  } else if (changed.some((key) => (MATCHING_FIELDS as readonly string[]).includes(key))) {
    engine.boardsChangedIn(ctx);
  }
  const settings = view(boardId, row, changed.length > 0 ? { ...next, updatedAt: ctx.now } : current);
  // Every token sees the event, so it carries only what GET /boards shows anyway; the owner's UI reads the rest.
  if (changed.length > 0) {
    ctx.emit({
      type: "board.settings",
      boardId,
      data: {
        boardId,
        tags: settings.tags,
        note: settings.note,
        efuseWritable: !settings.efuseProtection,
        cleanup: cleanupOf(row.family, settings.cleanup),
      },
    });
  }
  return settings;
}

/** updateBoardSettingsIn as its own command. */
export function updateBoardSettings(engine: LeaseEngine, boardId: string, update: BoardSettingsUpdate): BoardSettings {
  return engine.scheduler.run("updateBoardSettings", (ctx) => updateBoardSettingsIn(ctx, engine, boardId, update));
}
