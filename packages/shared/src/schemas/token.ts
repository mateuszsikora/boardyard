// Agent tokens as the owner manages them (docs/spec.md, "API tokens"; plan U23, R20): create one, list them,
// revoke one. The token itself is in the create answer only; the farm keeps its hash. Documented in
// docs/features/api-technical.md.

import { z } from "zod";
import { LeaseIdSchema, opaqueId, TicketIdSchema, TimestampSchema } from "./common.ts";

export const TokenIdSchema = opaqueId("Token ID, opaque.");

/** Longest token name; Better Auth's API key plugin refuses longer ones. */
export const TOKEN_NAME_MAX_LENGTH = 32;

/**
 * The client name of a new token, e.g. `laptop-claude`. It owns the token's leases and appears in commands and
 * file names, so it is a letter or digit followed by letters, digits, `.`, `_` and `-`.
 */
export const TokenNameSchema = z
  .string()
  .regex(
    new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${TOKEN_NAME_MAX_LENGTH - 1}}$`),
    `Not a token name: 1 to ${TOKEN_NAME_MAX_LENGTH} letters, digits and ._-, starting with a letter or digit, e.g. laptop-claude.`,
  )
  .describe("Client name of the token, e.g. laptop-claude; unique on the farm, it owns the token's leases.");

/** A token as the owner sees it: never the token itself. */
export const TokenSchema = z
  .object({
    id: TokenIdSchema,
    name: z.string().describe("Client name; the leases and tickets of the token belong to it."),
    start: z
      .string()
      .nullable()
      .describe("The first characters of the token (`by_` and three more), to tell tokens apart."),
    createdAt: TimestampSchema,
    lastUsedAt: TimestampSchema.nullable().describe("The token's last accepted request; null before its first."),
    lastIp: z.string().nullable().describe("The client address of that request, as the server saw it."),
    expiresAt: TimestampSchema.nullable().describe("When the token stops working and its leases end; null: never."),
    activeLeases: z.array(LeaseIdSchema).describe("The token's leases that have not ended, oldest first."),
  })
  .meta({ id: "Token" });
export type Token = z.infer<typeof TokenSchema>;

/** Response of `GET /api/v1/tokens`. */
export const TokenListSchema = z
  .object({ tokens: z.array(TokenSchema).describe("Every token, oldest first.") })
  .meta({ id: "TokenList" });
export type TokenList = z.infer<typeof TokenListSchema>;

/** Body of `POST /api/v1/tokens`. */
export const TokenCreateRequestSchema = z
  .strictObject({
    name: TokenNameSchema,
    expiresAt: TimestampSchema.optional().describe(
      "When the token stops working, in the future; it never does when absent.",
    ),
  })
  .meta({ id: "TokenCreateRequest" });
export type TokenCreateRequest = z.infer<typeof TokenCreateRequestSchema>;

/** Response of `POST /api/v1/tokens`: the only answer that holds the token. */
export const TokenCreatedSchema = z
  .object({
    token: TokenSchema,
    key: z.string().describe("The token, `by_` and 64 letters. Shown this once: the farm keeps only its hash."),
    servers: z
      .array(z.string())
      .min(1)
      .describe("Addresses of this server the agent may use, most likely to work first; configCommand uses the first."),
    configCommand: z
      .string()
      .describe("A shell command that writes server and token to ~/.config/boardyard/config.toml with mode 0600."),
  })
  .meta({ id: "TokenCreated" });
export type TokenCreated = z.infer<typeof TokenCreatedSchema>;

/** Response of `DELETE /api/v1/tokens/:id`. */
export const TokenRevokedSchema = z
  .object({
    token: TokenSchema.describe("The token as it was; it no longer exists."),
    endedLeases: z.array(LeaseIdSchema).describe("Leases ended revoked_by_user, detail token_revoked."),
    cancelledTickets: z.array(TicketIdSchema).describe("Queued tickets cancelled (ticket.cancelled by token_revoked)."),
  })
  .meta({ id: "TokenRevoked" });
export type TokenRevoked = z.infer<typeof TokenRevokedSchema>;

/** Query of `DELETE /api/v1/token`, a token revoking itself (`by logout`). */
export const TokenRevokeOwnQuerySchema = z
  .strictObject({
    force: z
      .enum(["true", "false"])
      .transform((value) => value === "true")
      .pipe(z.boolean())
      .optional()
      .describe(
        "true: end the token's active leases and cancel its queued tickets with it. Without it, a token that holds any is refused with token_in_use.",
      ),
  })
  .meta({ id: "TokenRevokeOwnQuery" });
