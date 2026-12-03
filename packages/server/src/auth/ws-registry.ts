// Every open WebSocket by the credential that opened it (plan KTD13): `WS /events` and tunnels are closed with an
// auth-ended frame when their session is signed out or reset, or their API key is revoked or expires, so ending a
// credential takes effect at once and not only when a lease ends. Documented in docs/features/auth-technical.md.

import type { Clock, TimeoutHandle } from "../clock.ts";
import type { Credential, Principal } from "./principal.ts";

/** The close frame of a socket whose credential ended. */
export const AUTH_ENDED_CLOSE = {
  code: 4401,
  reason: "The session or token that opened this socket has ended.",
} as const;

/** How often `WsRegistry.start` checks the credentials of open sockets for expiry and deletion. */
export const CREDENTIAL_SWEEP_MS = 60_000;

/** The part of a socket the registry uses: hono's WSContext and `ws`'s socket both have it. */
export type ClosableSocket = { close(code: number, reason: string): void };

/** Whether a credential still holds: a session row that has not expired, an enabled API key that has not. */
export type CredentialCheck = (credential: Credential) => boolean | Promise<boolean>;

const keyOf = (credential: Credential) => `${credential.kind}:${credential.id}`;

export class WsRegistry {
  readonly #sockets = new Map<string, { credential: Credential; sockets: Set<ClosableSocket> }>();
  #timer: TimeoutHandle | undefined;
  #clock: Clock | undefined;
  #check: CredentialCheck | undefined;
  #running = false;

  /**
   * Tracks `socket` under the principal's credential and returns the function that stops tracking it (call it from
   * the socket's close handler). A principal without a credential (the admin socket, a test's) is not tracked.
   * Once `start` gave the registry its check, a credential that ended between the upgrade's authentication and
   * this call (a token revoked meanwhile) is checked again here, and its sockets closed at once.
   */
  track(principal: Principal, socket: ClosableSocket): () => void {
    const credential = principal.credential;
    if (credential === undefined) return () => {};
    const key = keyOf(credential);
    let entry = this.#sockets.get(key);
    if (entry === undefined) {
      entry = { credential, sockets: new Set() };
      this.#sockets.set(key, entry);
    }
    entry.sockets.add(socket);
    const tracked = entry;
    const holds = this.#check?.(credential);
    if (holds === false) this.close(credential);
    else if (holds instanceof Promise) {
      holds.then((ok) => (ok ? undefined : this.close(credential))).catch(() => {});
    }
    return () => {
      tracked.sockets.delete(socket);
      if (tracked.sockets.size === 0 && this.#sockets.get(key) === tracked) this.#sockets.delete(key);
    };
  }

  /** How many sockets are open under `credential`. */
  count(credential: Credential): number {
    return this.#sockets.get(keyOf(credential))?.sockets.size ?? 0;
  }

  /** Closes every socket of `credential` with AUTH_ENDED_CLOSE; returns how many. */
  close(credential: Credential): number {
    const entry = this.#sockets.get(keyOf(credential));
    if (entry === undefined) return 0;
    this.#sockets.delete(keyOf(credential));
    // Counted first: a socket whose close handler runs at once would untrack itself from the set.
    const sockets = [...entry.sockets];
    for (const socket of sockets) socket.close(AUTH_ENDED_CLOSE.code, AUTH_ENDED_CLOSE.reason);
    return sockets.length;
  }

  /** Closes every socket opened with a credential of `kind`, e.g. all sessions after a password reset. */
  closeKind(kind: Credential["kind"]): number {
    let closed = 0;
    for (const { credential } of [...this.#sockets.values()]) {
      if (credential.kind === kind) closed += this.close(credential);
    }
    return closed;
  }

  /** Checks every tracked credential once and closes the sockets of those that no longer hold. */
  async sweep(check: CredentialCheck): Promise<number> {
    let closed = 0;
    for (const { credential } of [...this.#sockets.values()]) {
      if (!(await check(credential))) closed += this.close(credential);
    }
    return closed;
  }

  /** Sweeps every CREDENTIAL_SWEEP_MS until `stop()`, so expired credentials lose their sockets within a minute. */
  start(clock: Clock, check: CredentialCheck, onError: (error: unknown) => void): void {
    this.stop();
    this.#clock = clock;
    this.#check = check;
    this.#running = true;
    const arm = () => {
      this.#timer = clock.setTimeout(() => {
        this.sweep(check)
          .catch(onError)
          .finally(() => {
            if (this.#running) arm();
          });
      }, CREDENTIAL_SWEEP_MS);
    };
    arm();
  }

  stop(): void {
    this.#running = false;
    if (this.#timer !== undefined) this.#clock?.clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
