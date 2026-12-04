// The owner's notifications and the host settings behind some of them (docs/spec.md, "Notifications"; plan U28,
// R27). A notification is a stored event the owner should see, with a read flag and a repeat count. Documented in
// docs/features/api-technical.md.

import { z } from "zod";
import { BoardIdSchema, fromDecimalString, LeaseIdSchema, TimestampSchema } from "./common.ts";
import { EventIdSchema, EventLevelSchema } from "./event.ts";

/** How many notifications `GET /notifications` returns without `limit`, and the most it returns. */
export const DEFAULT_NOTIFICATION_LIST = 50;
export const MAX_NOTIFICATION_LIST = 1000;

export const NotificationSchema = z
  .object({
    id: EventIdSchema.describe("The ID of the event that started the notification."),
    type: z.string().describe("The event type, e.g. board.status."),
    level: EventLevelSchema,
    text: z.string().describe("For people, e.g. `c6-a1b2c3: tainted, eFuse changed after a lease`."),
    at: TimestampSchema.describe("When the event first happened."),
    lastAt: TimestampSchema.describe("When it last happened; the same as at while count is 1."),
    count: z
      .int()
      .positive()
      .describe("How often it happened: the same event for the same board or host within an hour adds one."),
    read: z.boolean(),
    boardId: BoardIdSchema.nullable().describe("The board it is about, if any."),
    leaseId: LeaseIdSchema.nullable().describe("The lease it is about, if any."),
    url: z.string().nullable().describe("A page that explains it, e.g. a new release's; null for most."),
  })
  .meta({ id: "Notification" });
export type Notification = z.infer<typeof NotificationSchema>;

/** Query of `GET /notifications`. */
export const NotificationListQuerySchema = z
  .strictObject({
    limit: fromDecimalString(z.int().positive().max(MAX_NOTIFICATION_LIST))
      .default(DEFAULT_NOTIFICATION_LIST)
      .describe("Most notifications to return, 1 to 1000, as a decimal string; 50 by default."),
  })
  .meta({ id: "NotificationListQuery" });

/** Response of `GET /notifications`. */
export const NotificationListSchema = z
  .object({
    notifications: z.array(NotificationSchema).describe("Newest first, by when each last happened."),
    total: z.int().nonnegative().describe("How many notifications are kept; more than returned means there are more."),
    unread: z.int().nonnegative().describe("How many of them are unread: the counter of the notification icon."),
  })
  .meta({ id: "NotificationList" });
export type NotificationList = z.infer<typeof NotificationListSchema>;

/** Response of `POST /notifications/read-all`. */
export const NotificationsReadSchema = z
  .object({
    marked: z.int().nonnegative().describe("How many unread notifications were marked read."),
    unread: z.int().nonnegative().describe("How many are unread now: 0."),
  })
  .meta({ id: "NotificationsRead" });
export type NotificationsRead = z.infer<typeof NotificationsReadSchema>;

/** The bounds of the host health thresholds `PATCH /settings/host` accepts. */
export const HOST_THRESHOLD_BOUNDS = {
  diskUsagePercent: { min: 50, max: 99 },
  temperatureCelsius: { min: 40, max: 100 },
} as const;

/** What the host settings are when the owner never changed them. */
export const HOST_SETTING_DEFAULTS = { diskUsagePercent: 90, temperatureCelsius: 80, versionCheck: true } as const;

const threshold = (key: keyof typeof HOST_THRESHOLD_BOUNDS) =>
  z.int().min(HOST_THRESHOLD_BOUNDS[key].min).max(HOST_THRESHOLD_BOUNDS[key].max);

/** The editable host settings. */
export const HostSettingsSchema = z
  .object({
    diskUsagePercent: threshold("diskUsagePercent").describe(
      "A notification when the data partition is this full, in percent; 50 to 99.",
    ),
    temperatureCelsius: threshold("temperatureCelsius").describe(
      "A notification when the host is this hot, in degrees Celsius; 40 to 100.",
    ),
    versionCheck: z.boolean().describe("Whether the server asks GitHub once a day for a newer release."),
  })
  .meta({ id: "HostSettings" });
export type HostSettings = z.infer<typeof HostSettingsSchema>;

/** Body of `PATCH /settings/host`: the settings to change. */
export const HostSettingsUpdateSchema = z
  .strictObject(HostSettingsSchema.shape)
  .partial()
  .meta({ id: "HostSettingsUpdate" });
export type HostSettingsUpdate = z.infer<typeof HostSettingsUpdateSchema>;

/** Response of `GET /settings/host` and `PATCH /settings/host`: the settings with what the host reads now. */
export const HostStatusSchema = HostSettingsSchema.extend({
  disk: z
    .object({
      usedPercent: z.number().describe("Percent of the data partition in use, one decimal."),
      freeBytes: z.int().nonnegative(),
      totalBytes: z.int().nonnegative(),
    })
    .nullable()
    .describe("The data partition now; null when it cannot be read."),
  temperature: z
    .number()
    .nullable()
    .describe("The host's temperature now in degrees Celsius, one decimal; null where it has no sensor."),
  latestVersion: z.string().nullable().describe("The newest release the last version check found; null before one."),
  versionCheckedAt: TimestampSchema.nullable().describe("When the last version check answered; null before one."),
}).meta({ id: "HostStatus" });
export type HostStatus = z.infer<typeof HostStatusSchema>;
