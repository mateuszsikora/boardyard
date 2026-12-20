// The agent session `by` names in the Boardyard-Session header of every request (docs/decisions/leases.md): every
// agent session of a machine sends the same token since `by login`, so the farm stores this on a lease to tell the
// sessions' leases apart, and `list_my_leases` of `by mcp` marks the leases of its own session. Documented in
// docs/features/cli-user.md.

import { randomUUID } from "node:crypto";
import { BoardyardError, ClientSessionSchema } from "@boardyard/shared";

/** The variable an agent harness, or the user, sets to name the agent session. */
export const SESSION_ENV = "BOARDYARD_SESSION";

/**
 * The variables agent harnesses set on their own, read when SESSION_ENV is not set: Claude Code gives the commands
 * it runs its session's ID in `CLAUDE_CODE_SESSION_ID`.
 */
export const HARNESS_SESSION_ENVS = ["CLAUDE_CODE_SESSION_ID"] as const;

/**
 * The session `by` sends: SESSION_ENV, then the first harness variable that holds a valid ID; without either, a new
 * UUID when `perProcess` (`by mcp`, one session per process), else none. A SESSION_ENV that is not 1 to 128
 * visible ASCII characters is `invalid_request` (exit 2), since the user set it; a harness variable that is not is
 * passed over.
 */
export function agentSession(env: Readonly<Record<string, string | undefined>>, perProcess: boolean): string | null {
  const named = env[SESSION_ENV];
  if (named !== undefined && named !== "") {
    if (!ClientSessionSchema.safeParse(named).success) {
      throw new BoardyardError("invalid_request", {
        message: `${SESSION_ENV} is not a session ID: give 1 to 128 visible ASCII characters, e.g. a UUID.`,
        details: { field: SESSION_ENV },
      });
    }
    return named;
  }
  for (const name of HARNESS_SESSION_ENVS) {
    const value = env[name];
    if (value !== undefined && ClientSessionSchema.safeParse(value).success) return value;
  }
  return perProcess ? randomUUID() : null;
}
