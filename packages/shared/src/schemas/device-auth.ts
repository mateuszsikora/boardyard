// Signing `by` in through the browser (docs/spec.md, "API tokens"; the OAuth 2.0 device authorization flow of
// RFC 8628, without its wire format): `by login` starts a request and polls it, the owner enters its code in the web
// UI and approves or denies it, and the poll that follows the approval creates the token and hands it over. A new
// sign-in from a machine whose token is still valid replaces that token: the new key keeps its name and its leases.
// Documented in docs/features/api-technical.md.

import { z } from "zod";
import { LeaseIdSchema, TimestampSchema } from "./common.ts";
import { TokenNameSchema } from "./token.ts";

/** How long a sign-in request may wait for the owner, in seconds. */
export const DEVICE_AUTH_EXPIRES_IN_S = 600;

/** The pause `by` makes between two polls, in seconds, until a `slow_down` answer raises it. */
export const DEVICE_AUTH_INTERVAL_S = 5;

/** The page of the web UI where the owner enters the code. */
export const DEVICE_AUTH_VERIFICATION_PATH = "/authorize";

/** The letters of a user code: no vowels, so no word is spelt, and none that look alike (RFC 8628, 6.1). */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

/** What `by` says about the machine it runs on. The server cannot check any of it, and the web UI says so. */
export const DeviceAuthClientSchema = z
  .strictObject({
    hostname: z.string().min(1).max(64).describe("The machine's host name, as the client reports it."),
    version: z.string().min(1).max(32).describe("The client's version, e.g. 0.3.0."),
    platform: z.string().min(1).max(32).describe("The client's platform, e.g. linux or darwin."),
  })
  .meta({ id: "DeviceAuthClient" });
export type DeviceAuthClient = z.infer<typeof DeviceAuthClientSchema>;

/** Body of `POST /api/v1/device-auth`. */
export const DeviceAuthStartRequestSchema = z
  .strictObject({ client: DeviceAuthClientSchema })
  .meta({ id: "DeviceAuthStartRequest" });
export type DeviceAuthStartRequest = z.infer<typeof DeviceAuthStartRequestSchema>;

/** The token a sign-in replaced, in the poll's answer: the name the new token took over, with its leases. */
export const DeviceAuthReplacedSchema = z
  .object({
    name: z.string().describe("The token's name, which the new token takes over."),
    activeLeases: z.array(LeaseIdSchema).describe("Its leases that have not ended; they stay with the new token."),
  })
  .meta({ id: "DeviceAuthReplaced" });
export type DeviceAuthReplaced = z.infer<typeof DeviceAuthReplacedSchema>;

/**
 * The token a sign-in replaces, the valid token the request was sent with, as the owner sees it before deciding:
 * besides its name and leases, its expiry, which the new token keeps unless the owner sets another, and where and
 * when the server last saw it used, so a sign-in from another address stands out.
 */
export const DeviceAuthReplacesSchema = DeviceAuthReplacedSchema.extend({
  expiresAt: TimestampSchema.nullable().describe("When the token stops working; null: never."),
  lastUsedAt: TimestampSchema.nullable().describe(
    "The token's last accepted request before the one that started this sign-in; null when there was none.",
  ),
  lastIp: z.string().nullable().describe("The address of that request, as the server saw it."),
}).meta({ id: "DeviceAuthReplaces" });
export type DeviceAuthReplaces = z.infer<typeof DeviceAuthReplacesSchema>;

/** Response of `POST /api/v1/device-auth`. */
export const DeviceAuthStartedSchema = z
  .object({
    deviceCode: z.string().describe("The secret the client polls with. Only the client knows it; never show it."),
    userCode: z.string().describe("The code the owner enters in the web UI, e.g. WDJB-MJHT."),
    verificationPath: z.string().describe("The web UI page where the owner enters the code, under the server's URL."),
    expiresIn: z.int().positive().describe("Seconds until the request expires."),
    interval: z.int().positive().describe("Seconds to wait between polls."),
    replaces: DeviceAuthReplacesSchema.nullable().describe(
      "The token this sign-in replaces, when the request carried a valid one; null otherwise.",
    ),
  })
  .meta({ id: "DeviceAuthStarted" });
export type DeviceAuthStarted = z.infer<typeof DeviceAuthStartedSchema>;

/** Body of `POST /api/v1/device-auth/token`. */
export const DeviceAuthPollRequestSchema = z
  .strictObject({ deviceCode: z.string().min(1).max(128) })
  .meta({ id: "DeviceAuthPollRequest" });
export type DeviceAuthPollRequest = z.infer<typeof DeviceAuthPollRequestSchema>;

/** Response of `POST /api/v1/device-auth/token`: where the request stands. */
export const DeviceAuthPollSchema = z
  .discriminatedUnion("status", [
    z.object({ status: z.literal("pending").describe("The owner has not decided yet; poll again.") }),
    z.object({
      status: z.literal("slow_down").describe("The poll came too soon; wait `interval` seconds from now on."),
      interval: z.int().positive(),
    }),
    z.object({ status: z.literal("denied").describe("The owner denied the request.") }),
    z.object({ status: z.literal("expired").describe("The request expired before it was approved.") }),
    z.object({
      status: z.literal("approved"),
      key: z.string().describe("The token. A repeat of this poll within a minute gets the same one, then no more."),
      name: z.string().describe("The token's name."),
      expiresAt: TimestampSchema.nullable().describe("When the token stops working; null: never."),
      replaced: DeviceAuthReplacedSchema.nullable().describe("The token it replaced, with the leases it took over."),
    }),
  ])
  .meta({ id: "DeviceAuthPoll" });
export type DeviceAuthPoll = z.infer<typeof DeviceAuthPollSchema>;

/** Body of `POST /api/v1/device-auth/lookup` and `/deny`. */
export const DeviceAuthCodeRequestSchema = z
  .strictObject({
    userCode: z.string().min(1).max(16).describe("The code the client shows; case and dashes do not matter."),
  })
  .meta({ id: "DeviceAuthCodeRequest" });
export type DeviceAuthCodeRequest = z.infer<typeof DeviceAuthCodeRequestSchema>;

/** Body of `POST /api/v1/device-auth/approve`. */
export const DeviceAuthApproveRequestSchema = z
  .strictObject({
    userCode: z.string().min(1).max(16),
    name: TokenNameSchema.optional().describe(
      "The new token's name, required for a new token. A replacing sign-in keeps the replaced token's name, so leave it out or give that name.",
    ),
    expiresAt: TimestampSchema.nullable()
      .optional()
      .describe(
        "When the token stops working; null: never. Absent: never for a new token, the replaced token's expiry for a replacing sign-in.",
      ),
  })
  .meta({ id: "DeviceAuthApproveRequest" });
export type DeviceAuthApproveRequest = z.infer<typeof DeviceAuthApproveRequestSchema>;

/** A sign-in request as the owner sees it before deciding. */
export const DeviceAuthRequestSchema = z
  .object({
    userCode: z.string().describe("The code, e.g. WDJB-MJHT."),
    state: z.enum(["pending", "approved", "denied", "expired"]).describe("Where the request stands."),
    client: DeviceAuthClientSchema.describe("What the client says about itself; the server cannot check it."),
    ip: z.string().nullable().describe("The address the request came from, as the server saw it."),
    forwardedIgnored: z
      .boolean()
      .describe("True when the request carried proxy headers from an address that is not a trusted proxy."),
    startedAt: TimestampSchema,
    expiresAt: TimestampSchema,
    suggestedName: z
      .string()
      .describe(
        "A name for a new token, from the client's host name; for a replacing sign-in, the replaced token's name, which may predate the rules of TokenNameSchema.",
      ),
    replaces: DeviceAuthReplacesSchema.nullable().describe(
      "The token this sign-in replaces, checked by the server; its name is the new token's.",
    ),
  })
  .meta({ id: "DeviceAuthRequest" });
export type DeviceAuthRequest = z.infer<typeof DeviceAuthRequestSchema>;
