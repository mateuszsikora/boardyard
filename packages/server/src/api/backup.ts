// The backup routes (docs/spec.md, "Backup"; plan U31, R29): the owner exports the farm's settings, board settings
// and odometers, power results, token hashes and account as one file, previews what importing a file changes, and
// imports it, merging into the farm; on an empty install, first run previews and restores a file in place of
// creating the account. The work is src/backup/'s. Documented in docs/features/api-technical.md and
// docs/features/backup-technical.md.

import {
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  type Backup,
  BackupPreviewSchema,
  BackupSchema,
  BoardyardError,
  FirstRunRestoreResultSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import type { ZodError } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { backupFileName, exportBackup } from "../backup/export.ts";
import { type ImportMode, type ImportPlan, planImport } from "../backup/import.ts";
import { invalidRequest } from "./errors.ts";
import { defineRoute, json } from "./route.ts";

/**
 * The largest backup file the routes read: 4 MiB. A farm's file is a few kilobytes per board and token, and the
 * first-run routes are public, so a client on the network cannot make the server parse an arbitrarily large body.
 */
export const MAX_BACKUP_BYTES = 4 * 1024 * 1024;

/** Refuses a body over MAX_BACKUP_BYTES with `payload_too_large` before it is read whole. */
const backupBodyLimit = bodyLimit({
  maxSize: MAX_BACKUP_BYTES,
  onError: () => {
    throw new BoardyardError("payload_too_large", {
      message: `A backup file is at most ${MAX_BACKUP_BYTES} bytes.`,
      hint: "Choose a file that Settings, Backup, Export wrote; it is far smaller.",
      details: { limit: MAX_BACKUP_BYTES },
    });
  },
});

/** The body of the routes that read a backup file. */
const BACKUP_BODY = {
  body: { required: true, content: { "application/json": { schema: BackupSchema } } },
} as const;

/**
 * The validation hook of the routes that read a backup file: a body that is not a backup at all, or a backup of a
 * newer schema version, gets one plain message instead of a list of every field it lacks or has too many of.
 */
function backupHook(result: { success: true } | { success: false; error: ZodError; target: string }): undefined {
  if (result.success) return undefined;
  const data = (result as { data?: unknown }).data;
  if (result.target === "json") {
    const file = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
    if (file.format !== BACKUP_FORMAT) {
      throw new BoardyardError("invalid_request", {
        message: `This file is not a boardyard backup: it lacks "format": "${BACKUP_FORMAT}".`,
        reason: "not_a_backup",
        hint: "Choose a file that Settings, Backup, Export wrote (boardyard-backup-<date>.json).",
        details: { field: "format" },
      });
    }
    const version = file.schemaVersion;
    if (typeof version === "number" && Number.isInteger(version) && version > BACKUP_SCHEMA_VERSION) {
      const by = typeof file.server === "string" ? ` by boardyard ${file.server}` : "";
      throw new BoardyardError("invalid_request", {
        message: `This backup was written${by} with schema version ${version}; this server reads backups up to schema version ${BACKUP_SCHEMA_VERSION}.`,
        reason: "newer_schema_version",
        hint: "Update this server to the version that wrote the backup or a newer one, then import it again.",
        details: { field: "schemaVersion", schemaVersion: version, supported: BACKUP_SCHEMA_VERSION },
      });
    }
  }
  throw invalidRequest(result.target, result.error);
}

/** The preview part of a plan, which the routes answer. */
function previewOf(plan: ImportPlan) {
  return { exportedAt: plan.exportedAt, server: plan.server, changes: plan.changes, unchanged: plan.unchanged };
}

/**
 * Runs the import of `backup` in one lease engine command, so it is applied whole or not at all, then puts its
 * tokens on the expiry schedule. The boards' settings change through updateBoardSettingsIn, which re-evaluates the
 * queue in the same command.
 */
function runImport(services: Services, backup: Backup, mode: ImportMode): ImportPlan {
  const { repo, engine, auth } = services;
  const plan = engine.scheduler.run(mode === "first-run" ? "restoreBackup" : "importBackup", (ctx) => {
    const planned = planImport(repo, ctx.tx, backup, { mode, now: ctx.now });
    for (const write of planned.writes) write(ctx, engine);
    return planned;
  });
  auth?.tokens.adopt(plan.tokens);
  // The import may have replaced the account and the tokens that waiting sign-ins replace: they start again.
  auth?.deviceAuth.clear();
  return plan;
}

const exportRoute = defineRoute("exportBackup", {
  responses: {
    200: json(BackupSchema, "The backup file; it holds token and password hashes, so keep it private."),
  },
});

const previewImport = defineRoute("previewBackupImport", {
  request: BACKUP_BODY,
  middleware: backupBodyLimit,
  responses: { 200: json(BackupPreviewSchema, "What an import of the file would change; nothing was written.") },
});

const importRoute = defineRoute("importBackup", {
  request: BACKUP_BODY,
  middleware: backupBodyLimit,
  responses: { 200: json(BackupPreviewSchema, "What the import changed.") },
});

const previewRestore = defineRoute("previewFirstRunRestore", {
  request: BACKUP_BODY,
  middleware: backupBodyLimit,
  responses: { 200: json(BackupPreviewSchema, "What restoring the file would write; nothing was written.") },
});

const restore = defineRoute("restoreFirstRun", {
  request: BACKUP_BODY,
  middleware: backupBodyLimit,
  responses: {
    201: json(FirstRunRestoreResultSchema, "The owner account and what was written; sign in with its email."),
  },
});

export function registerBackupRoutes(app: OpenAPIHono<AppEnv>, services: () => Services, version: string): void {
  app.openapi(exportRoute, (c) => {
    const { repo, engine } = services();
    const now = engine.scheduler.clock.now();
    c.header("cache-control", "no-store");
    c.header("content-disposition", `attachment; filename="${backupFileName(now)}"`);
    return c.json(exportBackup(repo, { now, server: version }), 200);
  });

  app.openapi(
    previewImport,
    (c) => {
      const { repo, engine } = services();
      const plan = planImport(repo, repo.db, c.req.valid("json"), { mode: "merge", now: engine.scheduler.clock.now() });
      return c.json(previewOf(plan), 200);
    },
    backupHook,
  );

  app.openapi(
    importRoute,
    (c) => c.json(previewOf(runImport(services(), c.req.valid("json"), "merge")), 200),
    backupHook,
  );

  app.openapi(
    previewRestore,
    (c) => {
      const { repo, engine } = services();
      const plan = planImport(repo, repo.db, c.req.valid("json"), {
        mode: "first-run",
        now: engine.scheduler.clock.now(),
      });
      return c.json(previewOf(plan), 200);
    },
    backupHook,
  );

  app.openapi(
    restore,
    (c) => {
      const plan = runImport(services(), c.req.valid("json"), "first-run");
      const owner = plan.account;
      if (owner === null) throw new BoardyardError("internal_error", { message: "The restore created no account." });
      return c.json({ ...previewOf(plan), user: { id: owner.id, email: owner.email, name: owner.name } }, 201);
    },
    backupHook,
  );
}
