// Open mode, the principal resolver of M1 (plan KTD13, plan R19): no authentication at all, every caller is one
// development principal with agent and owner scope. It runs only when the owner sets BOARDYARD_INSECURE_OPEN=1;
// plan U22 removes it. Documented in docs/features/auth-technical.md.

import { ENV } from "../config.ts";
import type { Principal, PrincipalResolver } from "./principal.ts";

/**
 * Every HTTP caller in open mode. Its leases belong to the token `development`, so the per-token limit applies to
 * it; it has owner scope too, so owner routes are reachable over HTTP in M1.
 */
export const DEVELOPMENT_PRINCIPAL: Principal = Object.freeze<Principal>({
  kind: "development",
  owner: { kind: "token", name: "development" },
  scopes: new Set(["agent", "owner"] as const),
});

export const openModeResolver: PrincipalResolver = () => DEVELOPMENT_PRINCIPAL;

/** Why the server refuses to start without BOARDYARD_INSECURE_OPEN=1. */
export const OPEN_MODE_REFUSAL =
  "This boardyard server has no authentication yet (milestone M1, development only): every client that reaches it " +
  `gets agent and owner access. Set ${ENV.insecureOpen}=1 to run it anyway on a development network.`;

/** Logged at every start in open mode. */
export function openModeWarning(address: string): string {
  return (
    `Running without authentication (${ENV.insecureOpen}=1): every client that reaches ${address} has agent and ` +
    "owner access. Development only; do not expose this server."
  );
}
