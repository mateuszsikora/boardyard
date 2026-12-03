// First run (docs/spec.md, "First run"; plan U22, KTD13): while the user table is empty, `POST /api/v1/first-run`
// creates the owner account and signs the browser in. Registration is blocked on the server, not only hidden in
// the UI: Better Auth's own sign-up route is not served, a before-create hook refuses any user once one exists,
// and migration 0008's trigger makes that atomic. Documented in docs/features/auth-technical.md.

import { BoardyardError, FirstRunRequestSchema, FirstRunResponseSchema, FirstRunStatusSchema } from "@boardyard/shared";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { count, eq } from "drizzle-orm";
import { defineRoute, json } from "../api/route.ts";
import type { AppEnv, Services } from "../app.ts";
import type { Database } from "../db/client.ts";
import { apikey, user } from "../db/schema.ts";
import { withSecureCookies } from "./request-guard.ts";
import { authError } from "./routes.ts";

/** The display name of an owner created without one. */
export const DEFAULT_OWNER_NAME = "Owner";

/** The message of every refused attempt to create a second account. */
export const OWNER_EXISTS = "The owner account already exists; boardyard has one account.";

/** True once the owner account exists. */
export function ownerExists(db: Database): boolean {
  return (db.select({ n: count() }).from(user).get()?.n ?? 0) > 0;
}

/** `forbidden` for a first run after the owner account exists. */
export function ownerExistsError(): BoardyardError {
  return new BoardyardError("forbidden", {
    message: OWNER_EXISTS,
    hint: "Sign in with the owner's email and password; boardyard admin reset-password sets a new password.",
  });
}

/**
 * Better Auth's before-create hook on users: refuses every user once one exists, whichever route or call creates
 * it (KTD13). The trigger of migration 0008 refuses a second row even when two creations pass this check together.
 */
export function singleOwnerHook(db: Database) {
  return async () => {
    if (ownerExists(db)) throw new APIError("FORBIDDEN", { message: OWNER_EXISTS, code: "OWNER_EXISTS" });
  };
}

/**
 * Better Auth's before hook on its endpoints: a new API key needs a name no other key has, because a token's name
 * owns its leases (the `owner` of a token principal). The unique index on `apikey.name` backs it up.
 */
export function uniqueTokenNameHook(db: Database) {
  return createAuthMiddleware(async (ctx) => {
    if (ctx.path !== "/api-key/create") return;
    const name = (ctx.body as { name?: unknown } | undefined)?.name;
    if (typeof name !== "string") return;
    if (db.select({ id: apikey.id }).from(apikey).where(eq(apikey.name, name)).get() !== undefined) {
      throw new APIError("BAD_REQUEST", {
        message: `A token named ${name} exists already; token names are unique.`,
        code: "TOKEN_NAME_TAKEN",
      });
    }
  });
}

const getFirstRun = defineRoute("getFirstRun", {
  responses: { 200: json(FirstRunStatusSchema, "Whether the owner account still has to be created.") },
});

const completeFirstRun = defineRoute("completeFirstRun", {
  request: { body: { required: true, content: { "application/json": { schema: FirstRunRequestSchema } } } },
  responses: {
    201: json(
      FirstRunResponseSchema,
      "The owner account; the session cookie comes with it, so the browser is signed in.",
    ),
  },
});

export function registerFirstRunRoutes(app: OpenAPIHono<AppEnv>, services: () => Services): void {
  app.openapi(getFirstRun, (c) => c.json({ needed: !ownerExists(services().repo.db) }, 200));

  app.openapi(completeFirstRun, async (c) => {
    const { repo, auth } = services();
    if (auth === undefined) throw new BoardyardError("internal_error", { message: "Accounts are not set up." });
    if (ownerExists(repo.db)) throw ownerExistsError();
    const { email, password, name } = c.req.valid("json");
    const signUp = () =>
      auth.auth.api.signUpEmail({
        body: { email, password, name: name ?? DEFAULT_OWNER_NAME },
        headers: c.var.client?.headers ?? c.req.raw.headers,
        returnHeaders: true,
      });
    let created: Awaited<ReturnType<typeof signUp>>;
    try {
      created = await signUp();
    } catch (error) {
      // Another first run won the race: the hook or the trigger refused this one.
      if (ownerExists(repo.db)) throw ownerExistsError();
      throw authError(error);
    }
    for (const cookie of withSecureCookies(created.headers.getSetCookie(), c.var.client?.tls === true)) {
      c.header("set-cookie", cookie, { append: true });
    }
    const owner = created.response.user;
    return c.json({ user: { id: owner.id, email: owner.email, name: owner.name } }, 201);
  });
}
