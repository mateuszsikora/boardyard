// The owner's notifications and host settings (docs/spec.md, "Notifications"; plan U28): the list with the unread
// count, marking one or all read, and the host health thresholds with the version check switch. Owner scope only:
// the web UI's notification icon and Settings view use them. Documented in docs/features/api-technical.md.

import {
  EventIdSchema,
  HostSettingsUpdateSchema,
  type HostStatus,
  HostStatusSchema,
  NotificationListQuerySchema,
  NotificationListSchema,
  NotificationSchema,
  NotificationsReadSchema,
} from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { AppEnv, Services } from "../app.ts";
import { readHostSettings, updateHostSettings } from "../events/host-health.ts";
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  unreadNotifications,
} from "../events/notifications.ts";
import { defineRoute, json } from "./route.ts";

const listNotificationsRoute = defineRoute("listNotifications", {
  request: { query: NotificationListQuerySchema },
  responses: {
    200: json(NotificationListSchema, "The newest notifications, the total kept, and how many are unread."),
  },
});

const readNotification = defineRoute("readNotification", {
  request: { params: z.object({ id: EventIdSchema }) },
  responses: { 200: json(NotificationSchema, "The notification, read.") },
});

const readAllNotifications = defineRoute("readAllNotifications", {
  responses: { 200: json(NotificationsReadSchema, "How many notifications were marked read.") },
});

const getHostSettings = defineRoute("getHostSettings", {
  responses: { 200: json(HostStatusSchema, "The host settings in force and what the host reads now.") },
});

const updateHostSettingsRoute = defineRoute("updateHostSettings", {
  request: { body: { required: true, content: { "application/json": { schema: HostSettingsUpdateSchema } } } },
  responses: { 200: json(HostStatusSchema, "The host settings in force after the change.") },
});

async function hostStatus(services: Services): Promise<HostStatus> {
  const reading = (await services.host?.read()) ?? { disk: null, temperature: null };
  const latest = services.versionCheck?.latest() ?? { version: null, answeredAt: null };
  return {
    ...readHostSettings(services.repo),
    disk: reading.disk,
    temperature: reading.temperature,
    latestVersion: latest.version,
    versionCheckedAt: latest.answeredAt,
  };
}

export function registerNotificationRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.openapi(listNotificationsRoute, (c) => {
    const { limit } = c.req.valid("query");
    return c.json(listNotifications(services().repo.db, limit), 200);
  });

  app.openapi(readNotification, (c) => {
    const { engine } = services();
    const { id } = c.req.valid("param");
    const notification = engine.scheduler.run("readNotification", (ctx) => {
      const read = markNotificationRead(ctx.tx, id, ctx.now);
      // Other tabs and browsers read the counter again (plan U28); a repeat that changed nothing says nothing.
      if (read.marked) {
        ctx.emit({ type: "notification.read", data: { notificationId: id, unread: unreadNotifications(ctx.tx) } });
      }
      return read.notification;
    });
    return c.json(notification, 200);
  });

  app.openapi(readAllNotifications, (c) => {
    const { engine } = services();
    const marked = engine.scheduler.run("readAllNotifications", (ctx) => {
      const count = markAllNotificationsRead(ctx.tx, ctx.now);
      if (count > 0) ctx.emit({ type: "notification.read", data: { notificationId: null, unread: 0 } });
      return count;
    });
    return c.json({ marked, unread: unreadNotifications(services().repo.db) }, 200);
  });

  app.openapi(getHostSettings, async (c) => c.json(await hostStatus(services()), 200));

  app.openapi(updateHostSettingsRoute, async (c) => {
    const all = services();
    const changes = c.req.valid("json");
    updateHostSettings(all.engine.scheduler, changes);
    // Turned on again: the next check is a day after the last one, or in a minute when that day has passed.
    if (changes.versionCheck === true) all.versionCheck?.rearm();
    return c.json(await hostStatus(all), 200);
  });
}
