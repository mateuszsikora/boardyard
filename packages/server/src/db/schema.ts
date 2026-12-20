// The SQLite schema of the server (docs/spec.md, "Data model"; plan U3, KTD2, KTD3, KTD7, KTD11, KTD20,
// KTD24). Documented field by field in docs/features/server-technical.md. Every change here needs a new
// migration: run `pnpm --filter @boardyard/server db:generate` and commit packages/server/drizzle/.
//
// Conventions: column names are snake_case; times are UTC milliseconds since the epoch (`timestamp_ms`);
// booleans are 0/1 integers; JSON columns are text. Enum columns take their values from @boardyard/shared, and
// SQLite does not check them (docs/decisions/server.md). CHECK constraints name columns without their table,
// because SQLite rebuilds a table under a temporary name when a migration alters it.

import {
  BoardStatusSchema,
  type ErrorCode,
  ESP_CHIPS,
  EventLevelSchema,
  FingerprintSchema,
  type Hardware,
  InterfaceTypeSchema,
  LeaseEndReasonSchema,
  LeaseModeSchema,
  OwnerSchema,
  PowerBackendSchema,
  PowerStateSchema,
  PowerVerdictSchema,
  type Selector,
  TicketStateSchema,
} from "@boardyard/shared";
import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** A UTC time, stored as milliseconds since the epoch and read as a `Date`. */
const time = (name: string) => integer(name, { mode: "timestamp_ms" });
const flag = (name: string) => integer(name, { mode: "boolean" });

/** The values of a shared zod enum, typed as the non-empty tuple Drizzle's `enum` option takes. */
const values = <T extends string>(schema: { options: T[] }) => schema.options as [T, ...T[]];

/** Who owns a lease, a ticket or an idempotency key: an agent token (by name) or the owner. */
const OWNER_KINDS = values(OwnerSchema.shape.kind);

/** A ticket asks for a normal or a long lease; a hold is never queued. */
const TICKET_MODES = values(LeaseModeSchema.exclude(["hold"]));

/** What a lease or ticket item stands for. Only `board` exists in v1; the others are network and virtual resources. */
export const ITEM_KINDS = ["board", "wifi-ap", "ble", "sim"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

/** Network and virtual resources (docs/spec.md, "Network resources"). Boards are not rows of `resource`. */
export const RESOURCE_TYPES = ["wifi-ap", "ble", "sim"] as const;

/** Post-lease cleanup of a board: a full wipe and idle firmware, or a reset only (docs/spec.md, "Cleanup"). */
export const CLEANUP_MODES = ["full", "reset"] as const;
/** The cleanup of a board without a `board_settings` row, and the column's default. */
export const DEFAULT_CLEANUP: (typeof CLEANUP_MODES)[number] = "full";

/** Server-side operations that a restart interrupts (plan U10). */
export const OPERATION_KINDS = ["flash", "capture", "reset", "power"] as const;
export const OPERATION_STATES = ["running", "succeeded", "failed", "interrupted"] as const;

/** A flash region the farm erased or wrote, with how many times (plan KTD24). */
export type EraseRegion = { offset: number; size: number; cycles: number };

/** A flash range in bytes: a region a server-side flash wrote during a lease (plan U15). */
export type FlashRange = { offset: number; size: number };

/** A sector of the idle firmware's `selftest` partition that failed a self-test whose deep test then passed (KTD24). */
export type FlashWarning = { sector: number | null; at: number };

/** The LED the idle firmware blinks for `identify` (plan R35): `auto`, `none`, `gpio:<n>` or `ws2812:<n>`. */
export type LedSetting = string;

/** RFC2217 session state of a tunnel, so a resumed WebSocket skips renegotiation (plan KTD8). */
export type TelnetState = { options: Record<string, boolean> };

// --- Topology -------------------------------------------------------------------------------------------

/** A USB hub, identified by its USB path (docs/spec.md, "Data model": hub). */
export const hub = sqliteTable("hub", {
  path: text("path").primaryKey(),
  vid: text("vid").notNull(),
  pid: text("pid").notNull(),
  firstSeenAt: time("first_seen_at").notNull(),
});

/** A hub socket and its power backend and verdict (plan KTD14). `power_state` survives restarts (plan R7). */
export const slot = sqliteTable(
  "slot",
  {
    id: text("id").primaryKey(),
    hubPath: text("hub_path")
      .notNull()
      .references(() => hub.path),
    port: integer("port").notNull(),
    usb3Twin: text("usb3_twin"),
    powerBackend: text("power_backend", { enum: values(PowerBackendSchema) })
      .notNull()
      .default("none"),
    powerVerdict: text("power_verdict", { enum: values(PowerVerdictSchema) })
      .notNull()
      .default("unverified"),
    powerVerdictAt: time("power_verdict_at"),
    powerState: text("power_state", { enum: values(PowerStateSchema) })
      .notNull()
      .default("unknown"),
    firstSeenAt: time("first_seen_at").notNull(),
  },
  (t) => [uniqueIndex("slot_hub_port").on(t.hubPath, t.port)],
);

// --- Boards ---------------------------------------------------------------------------------------------

/**
 * A board is its fingerprint (plan KTD4); its ID is derived from the fingerprint, so tags, settings and the
 * odometer keyed by board ID follow the fingerprint.
 */
export const board = sqliteTable(
  "board",
  {
    id: text("id").primaryKey(),
    family: text("family").notNull(),
    chip: text("chip"),
    fingerprintKind: text("fingerprint_kind", { enum: values(FingerprintSchema.shape.kind) }).notNull(),
    fingerprintValue: text("fingerprint_value").notNull(),
    status: text("status", { enum: values(BoardStatusSchema) }).notNull(),
    /** Refines `status`, e.g. `flash_worn` for `error` or the eFuse that changed for `tainted`. */
    statusDetail: text("status_detail"),
    recoverable: flag("recoverable").notNull().default(false),
    flashSize: integer("flash_size"),
    /**
     * The chip and flash as the last esp probe read them (the API's `Hardware`), answered as stored; null until one
     * has. A row keeps the fields of the version that probed it, so a field added to `Hardware` must be nullable.
     */
    hardware: text("hardware", { mode: "json" }).$type<Hardware>(),
    lastSlotId: text("last_slot_id").references(() => slot.id),
    /** Set when a lease ends, cleared only by a finished cleanup (plan KTD20). */
    needsCleanup: flag("needs_cleanup").notNull().default(false),
    /** `espefuse summary --format json` taken when the board was first seen (docs/spec.md, "Protection"). */
    efuseBaseline: text("efuse_baseline", { mode: "json" }).$type<unknown>(),
    efuseBaselineAt: time("efuse_baseline_at"),
    firstSeenAt: time("first_seen_at").notNull(),
    lastSeenAt: time("last_seen_at").notNull(),
  },
  (t) => [uniqueIndex("board_fingerprint").on(t.fingerprintKind, t.fingerprintValue)],
);

export const simBoard = sqliteTable("sim_board", {
  id: text("id")
    .primaryKey()
    .references(() => board.id),
  chip: text("chip", { enum: ESP_CHIPS }).notNull(),
  mac: text("mac").notNull().unique(),
  image: text("image").notNull(),
});

/** One USB serial interface of a board, in a slot (plan KTD4). Presence and the tty are runtime state. */
export const boardInterface = sqliteTable(
  "board_interface",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    boardId: text("board_id")
      .notNull()
      .references(() => board.id, { onDelete: "cascade" }),
    type: text("type", { enum: values(InterfaceTypeSchema) }).notNull(),
    slotId: text("slot_id")
      .notNull()
      .references(() => slot.id),
    vid: text("vid").notNull(),
    pid: text("pid").notNull(),
    usbSerial: text("usb_serial"),
    lastSeenAt: time("last_seen_at").notNull(),
  },
  (t) => [uniqueIndex("board_interface_board_type").on(t.boardId, t.type), index("board_interface_slot").on(t.slotId)],
);

/** What the owner edits in the UI (docs/spec.md, "Data model": board_settings). */
export const boardSettings = sqliteTable("board_settings", {
  boardId: text("board_id")
    .primaryKey()
    .references(() => board.id, { onDelete: "cascade" }),
  tags: text("tags", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  note: text("note"),
  efuseProtection: flag("efuse_protection").notNull().default(true),
  keepPowered: flag("keep_powered").notNull().default(false),
  cleanup: text("cleanup", { enum: CLEANUP_MODES }).notNull().default(DEFAULT_CLEANUP),
  excluded: flag("excluded").notNull().default(false),
  /** The LED `identify` blinks (plan R35); the idle firmware's `led=` value. */
  led: text("led").$type<LedSetting>().notNull().default("auto"),
  updatedAt: time("updated_at").notNull(),
});

/**
 * Flash health and the odometer (plan KTD24). Keyed by board ID, so it follows the fingerprint; for a weak,
 * slot-bound fingerprint (`scope` = `slot`) it stays with the slot. Part of the backup export (plan R29).
 */
export const boardHealth = sqliteTable("board_health", {
  boardId: text("board_id")
    .primaryKey()
    .references(() => board.id, { onDelete: "cascade" }),
  scope: text("scope", { enum: ["fingerprint", "slot"] }).notNull(),
  since: time("since").notNull(),
  eraseRegions: text("erase_regions", { mode: "json" }).$type<EraseRegion[]>().notNull().default(sql`'[]'`),
  flashWrites: integer("flash_writes").notNull().default(0),
  leases: integer("leases").notNull().default(0),
  leasedSeconds: integer("leased_seconds").notNull().default(0),
  poweredSeconds: integer("powered_seconds").notNull().default(0),
  cleanups: integer("cleanups").notNull().default(0),
  resets: integer("resets").notNull().default(0),
  powerCycles: integer("power_cycles").notNull().default(0),
  failures: text("failures", { mode: "json" }).$type<Record<string, number>>().notNull().default(sql`'{}'`),
  lastVerifyAt: time("last_verify_at"),
  lastVerifyOk: flag("last_verify_ok"),
  lastSelfTestAt: time("last_self_test_at"),
  lastSelfTestFlash: text("last_self_test_flash", { enum: ["ok", "fail"] }),
  lastSelfTestPsram: text("last_self_test_psram"),
  lastDeepTestAt: time("last_deep_test_at"),
  lastDeepTestOk: flag("last_deep_test_ok"),
  /** Self-test failures whose deep test passed, newest last (plan KTD24); at most FLASH_WARNINGS_KEPT. */
  flashWarnings: text("flash_warnings", { mode: "json" }).$type<FlashWarning[]>().notNull().default(sql`'[]'`),
});

/** A network or virtual resource (docs/spec.md, "Data model": resource). Unused until M4. */
export const resource = sqliteTable("resource", {
  id: text("id").primaryKey(),
  type: text("type", { enum: RESOURCE_TYPES }).notNull(),
  interface: text("interface"),
  settings: text("settings", { mode: "json" }).$type<Record<string, unknown>>().notNull().default(sql`'{}'`),
});

// --- Leases and the queue -------------------------------------------------------------------------------

/** A lease, active or ended; ended rows are the lease history. Deadlines are UTC (plan KTD3). */
export const lease = sqliteTable(
  "lease",
  {
    id: text("id").primaryKey(),
    ownerKind: text("owner_kind", { enum: OWNER_KINDS }).notNull(),
    ownerName: text("owner_name").notNull(),
    mode: text("mode", { enum: values(LeaseModeSchema) }).notNull(),
    label: text("label"),
    /** The agent session that requested the lease (the `Boardyard-Session` header); null when none was named. */
    session: text("session"),
    /** The owner's note on a manual hold, e.g. "on my desk". */
    note: text("note"),
    ticketId: text("ticket_id"),
    idleTimeout: integer("idle_timeout"),
    maxDuration: integer("max_duration"),
    createdAt: time("created_at").notNull(),
    claimedAt: time("claimed_at"),
    /** Last activity, written at most once per 30 s (plan KTD2). */
    lastActivityAt: time("last_activity_at"),
    idleExpiresAt: time("idle_expires_at"),
    hardExpiresAt: time("hard_expires_at"),
    /**
     * The kernel boot ID when `hard_expires_at` was last derived from the lease's monotonic deadline; with
     * `hard_expires_mono`, a restart in the same boot arms the deadline exactly, whatever the wall clock does.
     */
    hardExpiresBootId: text("hard_expires_boot_id"),
    /** `hard_expires_at` on the kernel's CLOCK_MONOTONIC of boot `hard_expires_boot_id`, in milliseconds. */
    hardExpiresMono: integer("hard_expires_mono"),
    /** Whether the wall clock was synchronized when `hard_expires_at` was written: then it is the real time. */
    hardExpiresSynced: flag("hard_expires_synced").notNull().default(false),
    until: time("until"),
    endedAt: time("ended_at"),
    endReason: text("end_reason", { enum: values(LeaseEndReasonSchema) }),
    endDetail: text("end_detail"),
    endBoardId: text("end_board_id"),
  },
  (t) => [
    index("lease_active").on(t.endedAt),
    index("lease_owner").on(t.ownerKind, t.ownerName),
    check("lease_end_reason_with_end", sql`(ended_at IS NULL) = (end_reason IS NULL)`),
  ],
);

/**
 * One resource of a lease (plan R6, KTD22). A `board` item names `board_id`, any other kind `resource_id`.
 * Line state and the RFC2217 session are per item, because each board has its own tunnel (plan KTD8, KTD20).
 */
export const leaseItem = sqliteTable(
  "lease_item",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    leaseId: text("lease_id")
      .notNull()
      .references(() => lease.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    kind: text("kind", { enum: ITEM_KINDS }).notNull(),
    boardId: text("board_id").references(() => board.id),
    resourceId: text("resource_id").references(() => resource.id),
    /** The selector the item was granted for, as the request sent it. */
    selector: text("selector", { mode: "json" }).$type<Selector>().notNull(),
    /** The slot this lease must restore after a power action. */
    powerSlotId: text("power_slot_id").references(() => slot.id),
    powerRestorePending: flag("power_restore_pending").notNull().default(false),
    /** Set once the agent flashed through the tunnel; cleanup then erases the whole flash (plan U12, U15). */
    tunnelFlashed: flag("tunnel_flashed").notNull().default(false),
    /** The ranges server-side flashes wrote during the lease; cleanup's partial erase covers them too (plan U15). */
    flashRegions: text("flash_regions", { mode: "json" }).$type<FlashRange[]>().notNull().default(sql`'[]'`),
    baud: integer("baud"),
    dtr: flag("dtr"),
    rts: flag("rts"),
    telnetState: text("telnet_state", { mode: "json" }).$type<TelnetState>(),
  },
  (t) => [
    uniqueIndex("lease_item_position").on(t.leaseId, t.position),
    index("lease_item_board").on(t.boardId),
    check(
      "lease_item_target",
      sql`(kind = 'board' AND board_id IS NOT NULL AND resource_id IS NULL) OR (kind <> 'board' AND board_id IS NULL AND resource_id IS NOT NULL)`,
    ),
  ],
);

/** A place in the queue (docs/spec.md, "Rules"; plan KTD11, KTD12). Lower `queue_order` is older. */
export const ticket = sqliteTable(
  "ticket",
  {
    id: text("id").primaryKey(),
    ownerKind: text("owner_kind", { enum: OWNER_KINDS }).notNull(),
    ownerName: text("owner_name").notNull(),
    state: text("state", { enum: values(TicketStateSchema) }).notNull(),
    queueOrder: integer("queue_order").notNull(),
    mode: text("mode", { enum: TICKET_MODES }).notNull(),
    idleTimeout: integer("idle_timeout").notNull(),
    until: time("until"),
    label: text("label"),
    /** The agent session that requested the ticket, given to its lease when the ticket is granted. */
    session: text("session"),
    createdAt: time("created_at").notNull(),
    /** Null for owner tickets, which need no heartbeat (plan KTD12). Written at most once per 30 s (plan KTD2). */
    lastHeartbeatAt: time("last_heartbeat_at"),
    /** When a multi-item ticket started starving (docs/spec.md, `starvationTimeout`). */
    starvingSince: time("starving_since"),
    leaseId: text("lease_id").references(() => lease.id),
    endedAt: time("ended_at"),
    endErrorCode: text("end_error_code").$type<ErrorCode>(),
    /** Refines `end_error_code`: who cancelled the ticket (`client`, `owner`, `token_revoked`, `token_expired`). */
    endReason: text("end_reason"),
  },
  (t) => [uniqueIndex("ticket_queue_order").on(t.queueOrder), index("ticket_state").on(t.state)],
);

/** One selector of a ticket. `reserved_board_id` holds a board for a starving ticket across restarts (plan U32). */
export const ticketItem = sqliteTable(
  "ticket_item",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    ticketId: text("ticket_id")
      .notNull()
      .references(() => ticket.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    kind: text("kind", { enum: ITEM_KINDS }).notNull(),
    selector: text("selector", { mode: "json" }).$type<Selector>().notNull(),
    reservedBoardId: text("reserved_board_id").references(() => board.id),
    reservedAt: time("reserved_at"),
  },
  (t) => [
    uniqueIndex("ticket_item_position").on(t.ticketId, t.position),
    uniqueIndex("ticket_item_reserved_board").on(t.reservedBoardId),
  ],
);

/**
 * `POST /leases` idempotency keys, remembered per owner for 10 min (plan KTD11), pointing at the lease or
 * ticket the first request produced.
 */
export const idempotencyKey = sqliteTable(
  "idempotency_key",
  {
    ownerKind: text("owner_kind", { enum: OWNER_KINDS }).notNull(),
    ownerName: text("owner_name").notNull(),
    key: text("key").notNull(),
    /** Hash of the request body, so a reused key with another body is told apart. */
    requestHash: text("request_hash").notNull(),
    leaseId: text("lease_id"),
    ticketId: text("ticket_id"),
    createdAt: time("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.ownerKind, t.ownerName, t.key] }), index("idempotency_key_created").on(t.createdAt)],
);

// --- Operations and logs --------------------------------------------------------------------------------

/** A server-side operation on a lease item; one still `running` at startup was interrupted (plan U10). */
export const operation = sqliteTable(
  "operation",
  {
    id: text("id").primaryKey(),
    leaseId: text("lease_id")
      .notNull()
      .references(() => lease.id, { onDelete: "cascade" }),
    boardId: text("board_id")
      .notNull()
      .references(() => board.id),
    kind: text("kind", { enum: OPERATION_KINDS }).notNull(),
    state: text("state", { enum: OPERATION_STATES }).notNull(),
    startedAt: time("started_at").notNull(),
    finishedAt: time("finished_at"),
    errorCode: text("error_code").$type<ErrorCode>(),
  },
  (t) => [index("operation_state").on(t.state), index("operation_lease").on(t.leaseId)],
);

/**
 * The index of session log segment files under /data/logs/<lease>/<board>/ (plan KTD7), with the boot ID and
 * the wall and monotonic anchors of the segment's start (plan KTD3).
 */
export const logSegment = sqliteTable(
  "log_segment",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    leaseId: text("lease_id")
      .notNull()
      .references(() => lease.id, { onDelete: "cascade" }),
    boardId: text("board_id").notNull(),
    seq: integer("seq").notNull(),
    path: text("path").notNull(),
    bootId: text("boot_id").notNull(),
    startedAt: time("started_at").notNull(),
    startedMonoUs: integer("started_mono_us").notNull(),
    endedAt: time("ended_at"),
    sizeBytes: integer("size_bytes").notNull().default(0),
    lostBytes: integer("lost_bytes").notNull().default(0),
    gapUs: integer("gap_us"),
  },
  (t) => [uniqueIndex("log_segment_seq").on(t.leaseId, t.boardId, t.seq)],
);

// --- Events and settings --------------------------------------------------------------------------------

/**
 * The event store behind `GET /events?since=` and the UI notifications. The ID increases, so it is the cursor.
 * Events are kept 30 days; notifications until 30 days after they were read (`pruneEvents` in repository.ts).
 */
export const event = sqliteTable(
  "event",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    type: text("type").notNull(),
    level: text("level", { enum: values(EventLevelSchema) }).notNull(),
    at: time("at").notNull(),
    boardId: text("board_id"),
    leaseId: text("lease_id"),
    ticketId: text("ticket_id"),
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    notification: flag("notification").notNull().default(false),
    readAt: time("read_at"),
    /**
     * What makes two notifications the same (type, board, and e.g. the status), so a repeat within an hour adds
     * to `notification_count` and `notification_last_at` of the unread one instead of a new notification
     * (events/notifications.ts). Null on events that are not notifications.
     */
    notificationKey: text("notification_key"),
    notificationCount: integer("notification_count").notNull().default(1),
    notificationLastAt: time("notification_last_at"),
  },
  (t) => [
    index("event_at").on(t.at),
    index("event_notification").on(t.notification, t.readAt),
    index("event_notification_key").on(t.notificationKey),
  ],
);

/** Global settings set in the UI: lease parameters, log limits, and the like (docs/spec.md, "Data model"). */
export const setting = sqliteTable("setting", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).$type<unknown>().notNull(),
  updatedAt: time("updated_at").notNull(),
});

// --- Accounts and API keys (Better Auth) ----------------------------------------------------------------
//
// The tables of Better Auth 1.7 and its API key plugin (plan U22, KTD13), as `getAuthTables` defines them, with
// this file's column conventions; the Drizzle adapter maps Better Auth's field names to these keys. One user
// exists at most: migration 0008 adds a trigger that refuses a second row, under the before-create hook of
// src/auth/first-run.ts. Documented in docs/features/auth-technical.md.

/** The owner's account; one row at most. */
export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: flag("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: time("created_at").notNull(),
  updatedAt: time("updated_at").notNull(),
});

/** A browser session of the owner; the cookie carries `token`. Deleting the row signs the browser out. */
export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: time("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: time("created_at").notNull(),
    updatedAt: time("updated_at").notNull(),
    /** The client address the server saw (src/auth/request-guard.ts), never a header the client sent. */
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [index("session_user_id").on(t.userId)],
);

/** How a user signs in; `provider_id = 'credential'` holds the scrypt hash of the password. */
export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: time("access_token_expires_at"),
    refreshTokenExpiresAt: time("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: time("created_at").notNull(),
    updatedAt: time("updated_at").notNull(),
  },
  (t) => [index("account_user_id").on(t.userId)],
);

/** Better Auth's one-time values (email verification and the like); unused by boardyard, required by Better Auth. */
export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: time("expires_at").notNull(),
    createdAt: time("created_at").notNull(),
    updatedAt: time("updated_at").notNull(),
  },
  (t) => [index("verification_identifier").on(t.identifier)],
);

/**
 * An agent token (Better Auth's API key plugin). Only the SHA-256 of the key is stored. The plugin's per-key rate
 * limit is off from this first migration (`rate_limit_enabled` defaults to 0, and the plugin is configured with it
 * off), because its default of 10 requests per day would break every agent (plan KTD13).
 */
export const apikey = sqliteTable(
  "apikey",
  {
    id: text("id").primaryKey(),
    configId: text("config_id").notNull().default("default"),
    /** The client name the owner gave the token, e.g. `laptop-claude`; the owner name of its leases. Unique. */
    name: text("name"),
    start: text("start"),
    referenceId: text("reference_id").notNull(),
    prefix: text("prefix"),
    key: text("key").notNull(),
    refillInterval: integer("refill_interval"),
    refillAmount: integer("refill_amount"),
    lastRefillAt: time("last_refill_at"),
    enabled: flag("enabled").default(true),
    rateLimitEnabled: flag("rate_limit_enabled").default(false),
    rateLimitTimeWindow: integer("rate_limit_time_window"),
    rateLimitMax: integer("rate_limit_max"),
    requestCount: integer("request_count").default(0),
    remaining: integer("remaining"),
    /** When the key was last used; the plugin writes it on every verification. */
    lastRequest: time("last_request"),
    expiresAt: time("expires_at"),
    createdAt: time("created_at").notNull(),
    updatedAt: time("updated_at").notNull(),
    permissions: text("permissions"),
    metadata: text("metadata"),
    /**
     * The client address of the key's last request (plan KTD13: the plugin does not track it), written by
     * src/auth/bearer.ts only when it changes.
     */
    lastIp: text("last_ip"),
  },
  (t) => [
    index("apikey_config_id").on(t.configId),
    index("apikey_reference_id").on(t.referenceId),
    uniqueIndex("apikey_key").on(t.key),
    uniqueIndex("apikey_name").on(t.name),
  ],
);
