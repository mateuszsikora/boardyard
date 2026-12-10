// Agent tokens as `Authorization: Bearer <key>` (docs/spec.md, "API"; plan KTD13). The API key plugin reads
// `x-api-key` by default and would turn a key into a session; boardyard reads the Bearer header itself and calls
// the plugin's verification, which checks the hash, `enabled` and the expiry, and stamps `last_request`. The
// client address goes to our own `last_ip` column, which the plugin does not have. For the start of a sign-in
// through the browser, the token's use before the request is read first, by the key's hash, so the principal can say
// where it was used last. Documented in
// docs/features/auth-technical.md.

import { defaultKeyHasher } from "@better-auth/api-key";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { apikey } from "../db/schema.ts";
import type { Auth } from "./better-auth.ts";
import { type Principal, TOKEN_SCOPES } from "./principal.ts";

/**
 * The principal of agent token `key`, or null when the plugin does not accept it (unknown, disabled, expired).
 * A token's leases belong to its name. `last_ip` is written only when `clientIp` differs from it. With
 * `previousUse`, the principal carries the token's `last_request` and `last_ip` from before this request.
 */
export async function verifyBearer(
  auth: Auth,
  db: Database,
  key: string,
  clientIp: string | null,
  options: { previousUse?: boolean } = {},
): Promise<Principal | null> {
  // The plugin stamps `last_request` while it verifies, and the update below writes `last_ip`: read both before,
  // for the one route that needs them. The plugin stores the key as defaultKeyHasher hashes it (check again when
  // bumping @better-auth/api-key).
  const before =
    options.previousUse === true
      ? (db
          .select({ at: apikey.lastRequest, ip: apikey.lastIp })
          .from(apikey)
          .where(eq(apikey.key, await defaultKeyHasher(key)))
          .get() ?? { at: null, ip: null })
      : undefined;
  const result = await auth.api.verifyApiKey({ body: { key } });
  if (!result.valid || result.key === null) return null;
  const { id, name } = result.key;
  if (clientIp !== null) {
    db.update(apikey)
      .set({ lastIp: clientIp })
      .where(and(eq(apikey.id, id), or(isNull(apikey.lastIp), ne(apikey.lastIp, clientIp))))
      .run();
  }
  return {
    kind: "token",
    owner: { kind: "token", name: name ?? id },
    scopes: TOKEN_SCOPES,
    credential: { kind: "token", id },
    ...(before === undefined ? {} : { previousUse: before }),
  };
}
