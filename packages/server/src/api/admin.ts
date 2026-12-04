// The owner routes of M1 (plan U4, plan KTD23): the farm status to check before an update, force release, the
// lease settings (with the long-lease settings of plan U27) and the session log limits. `boardyard admin` calls them
// over the admin socket; over HTTP they need the owner's session, and agent tokens are refused. Documented in
// docs/features/api-technical.md.

import {
  BoardyardError,
  FarmStatusSchema,
  LeaseIdSchema,
  type LeaseSettings,
  LeaseSettingsSchema,
  LeaseSettingsUpdateSchema,
  type LeaseSummary,
  LeaseSummarySchema,
  LogLimitsSchema,
  LogLimitsUpdateSchema,
  LogUsageSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { setting } from "../db/schema.ts";
import type { LeaseView } from "../leases/engine.ts";
import { LEASE_SETTINGS, LONG_LEASE_LIMIT_KEY, readLeaseSettings } from "../leases/settings.ts";
import { getLease, queuedTickets } from "../leases/store.ts";
import { retentionLimits } from "../serial/retention.ts";
import { defineRoute, json } from "./route.ts";

const getStatus = defineRoute("getStatus", {
  responses: { 200: json(FarmStatusSchema, "Active leases of every mode, and how many tickets wait.") },
});

const forceReleaseLease = defineRoute("forceReleaseLease", {
  request: { params: z.object({ id: LeaseIdSchema }) },
  responses: { 200: json(LeaseSummarySchema, "The lease, ended with reason revoked_by_user.") },
});

const getSettings = defineRoute("getSettings", {
  responses: { 200: json(LeaseSettingsSchema, "The lease settings in force.") },
});

const updateSettings = defineRoute("updateSettings", {
  request: { body: { required: true, content: { "application/json": { schema: LeaseSettingsUpdateSchema } } } },
  responses: { 200: json(LeaseSettingsSchema, "The lease settings in force after the change.") },
});

export function leaseSummary(lease: LeaseView): LeaseSummary {
  return {
    id: lease.id,
    state: lease.state,
    mode: lease.mode,
    owner: lease.owner,
    label: lease.label,
    ticketId: lease.ticketId,
    boards: lease.items.map((item) => item.boardId),
    createdAt: lease.createdAt,
    idleExpiresAt: lease.idleExpiresAt,
    hardExpiresAt: lease.hardExpiresAt,
    until: lease.until,
    ended: lease.ended,
  };
}

export function registerAdminRoutes(app: OpenAPIHono<AppEnv>, services: () => Services, version: string): void {
  app.openapi(
    defineRoute("getLogUsage", {
      responses: { 200: json(LogUsageSchema, "Session log bytes, available disk bytes and retention limits.") },
    }),
    async (c) => c.json(await services().retention.usage(), 200),
  );

  app.openapi(
    defineRoute("updateLogLimits", {
      request: { body: { required: true, content: { "application/json": { schema: LogLimitsUpdateSchema } } } },
      responses: { 200: json(LogLimitsSchema, "The session log retention limits in force.") },
    }),
    (c) => {
      const { repo, engine } = services();
      const changes = c.req.valid("json");
      engine.scheduler.run("updateLogLimits", (ctx) => {
        for (const [key, value] of Object.entries(changes)) repo.setSetting(`logs.${key}`, value, ctx.now, ctx.tx);
      });
      return c.json(retentionLimits(repo), 200);
    },
  );

  app.openapi(getStatus, (c) => {
    const { repo, engine } = services();
    const leases = engine.listLeases(undefined, { active: true }).map(leaseSummary);
    return c.json({ server: version, leases, queuedTickets: queuedTickets(repo.db).length }, 200);
  });

  app.openapi(forceReleaseLease, (c) => {
    const { repo, engine } = services();
    const { id } = c.req.valid("param");
    if (!engine.endLease(id, "revoked_by_user", { detail: "force_release" })) {
      const row = getLease(repo.db, id);
      throw new BoardyardError("lease_ended", {
        message: `Lease ${id} has already ended (${row?.endReason ?? "unknown"}).`,
        ...(row?.endReason == null ? {} : { reason: row.endReason }),
      });
    }
    const lease = engine.getLease(id);
    if (lease === undefined) throw new BoardyardError("not_found", { message: `No lease ${id}.` });
    return c.json(leaseSummary(lease), 200);
  });

  app.openapi(getSettings, (c) => c.json(readLeaseSettings(services().repo), 200));

  app.openapi(updateSettings, (c) => {
    const { repo, engine } = services();
    const changes = c.req.valid("json");
    engine.scheduler.run("updateSettings", (ctx) => {
      for (const [name, value] of Object.entries(changes) as [keyof LeaseSettings, number | null | undefined][]) {
        if (value === undefined) continue;
        const key = name === "longLeaseLimitPerChip" ? LONG_LEASE_LIMIT_KEY : LEASE_SETTINGS[name].key;
        // null removes the long-lease cap: the setting goes back to its default, none.
        if (value === null) ctx.tx.delete(setting).where(eq(setting.key, key)).run();
        else repo.setSetting(key, value, ctx.now, ctx.tx);
      }
    });
    // A raised or removed long-lease cap lets waiting long tickets take free boards now (plan U27).
    if (changes.longLeaseLimitPerChip !== undefined) engine.boardsChanged();
    return c.json(readLeaseSettings(repo), 200);
  });
}
