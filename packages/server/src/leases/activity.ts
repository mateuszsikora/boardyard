// Tunnel activity accounting (plan KTD10): tunnel bytes in either direction extend a lease only while a tunnel
// client is connected to that board of the lease. Documented in docs/features/leases-technical.md.

/**
 * Counts connected tunnel clients per lease item and turns tunnel traffic into activity. The tunnel (plan U12)
 * reports connections and bytes; bytes on an item with no connected client (server-side recording, the UI
 * preview) are not activity. Calls `touch` with the lease ID, which only moves an in-memory deadline, so it is
 * cheap enough for every chunk. A connection to a lease that `isActive` denies (ended, unknown) is not counted.
 */
export class TunnelActivity {
  readonly #touch: (leaseId: string) => void;
  readonly #isActive: (leaseId: string) => boolean;
  /** `<leaseId>\u0000<boardId>` → connected clients. */
  readonly #clients = new Map<string, number>();

  constructor(touch: (leaseId: string) => void, isActive: (leaseId: string) => boolean) {
    this.#touch = touch;
    this.#isActive = isActive;
  }

  /**
   * A tunnel client connected to `boardId` of the lease. Connecting is activity. Returns false, counting nothing,
   * when the lease is not active, so a late connection cannot leave a count that nothing removes.
   */
  connected(leaseId: string, boardId: string): boolean {
    if (!this.#isActive(leaseId)) return false;
    const key = itemKey(leaseId, boardId);
    this.#clients.set(key, (this.#clients.get(key) ?? 0) + 1);
    this.#touch(leaseId);
    return true;
  }

  /** A tunnel client disconnected. Disconnecting is not activity. */
  disconnected(leaseId: string, boardId: string): void {
    const key = itemKey(leaseId, boardId);
    const left = (this.#clients.get(key) ?? 0) - 1;
    if (left > 0) this.#clients.set(key, left);
    else this.#clients.delete(key);
  }

  /** Bytes passed through the tunnel of `boardId`, in either direction. */
  bytes(leaseId: string, boardId: string, count: number): void {
    if (count > 0 && this.isConnected(leaseId, boardId)) this.#touch(leaseId);
  }

  isConnected(leaseId: string, boardId: string): boolean {
    return (this.#clients.get(itemKey(leaseId, boardId)) ?? 0) > 0;
  }

  /** Forgets the lease's connections once it ended; the tunnel layer closes the sockets itself. */
  forget(leaseId: string): void {
    for (const key of this.#clients.keys()) if (key.startsWith(`${leaseId}\u0000`)) this.#clients.delete(key);
  }
}

const itemKey = (leaseId: string, boardId: string) => `${leaseId}\u0000${boardId}`;
