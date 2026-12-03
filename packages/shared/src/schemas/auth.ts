// Accounts (docs/spec.md, "Auth"; plan U22, KTD13): first run, which creates the single owner account, and the
// password reset of `boardyard admin reset-password`. Sign-in, sign-out and API keys are Better Auth's own routes
// under AUTH_BASE_PATH. Documented in docs/features/auth-technical.md.

import { z } from "zod";
import { API_BASE_PATH } from "./version.ts";

/** Where the server mounts Better Auth's routes (sign-in, sign-out, session, API key creation). */
export const AUTH_BASE_PATH = `${API_BASE_PATH}/auth` as const;

/** Better Auth's password limits, which the owner's password follows everywhere it is set. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export const PasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH)
  .max(PASSWORD_MAX_LENGTH)
  .describe(`The owner's password, ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`);

/** Response of `GET /api/v1/first-run`. */
export const FirstRunStatusSchema = z
  .object({
    needed: z.boolean().describe("True while no account exists: the web UI then shows the account creation screen."),
  })
  .meta({ id: "FirstRunStatus" });
export type FirstRunStatus = z.infer<typeof FirstRunStatusSchema>;

/** Body of `POST /api/v1/first-run`: the owner account. */
export const FirstRunRequestSchema = z
  .strictObject({
    email: z.email().max(254).describe("The owner's email address, used to sign in."),
    password: PasswordSchema,
    name: z.string().trim().min(1).max(100).optional().describe("Display name; `Owner` when absent."),
  })
  .meta({ id: "FirstRunRequest" });
export type FirstRunRequest = z.infer<typeof FirstRunRequestSchema>;

/** The owner account as the server reports it. */
export const AccountSchema = z
  .object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
  })
  .meta({ id: "Account" });
export type Account = z.infer<typeof AccountSchema>;

/** Response of `POST /api/v1/first-run`; the session cookie comes with it. */
export const FirstRunResponseSchema = z.object({ user: AccountSchema }).meta({ id: "FirstRunResponse" });
export type FirstRunResponse = z.infer<typeof FirstRunResponseSchema>;

/** Body of `POST /api/v1/admin/reset-password`. */
export const ResetPasswordRequestSchema = z
  .strictObject({ password: PasswordSchema })
  .meta({ id: "ResetPasswordRequest" });
export type ResetPasswordRequest = z.infer<typeof ResetPasswordRequestSchema>;

/** Response of `POST /api/v1/admin/reset-password`. */
export const ResetPasswordResultSchema = z
  .object({
    email: z.string().describe("The account whose password was set."),
    sessionsEnded: z.number().int().nonnegative().describe("Browser sessions signed out by the reset."),
  })
  .meta({ id: "ResetPasswordResult" });
export type ResetPasswordResult = z.infer<typeof ResetPasswordResultSchema>;
