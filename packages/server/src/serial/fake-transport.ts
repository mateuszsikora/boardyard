// Fake serial transports for tests (plan U8, KTD15): a test plays the board, sending bytes with `emit`, making the
// device vanish with `lose`, and reading what the server did from `calls`. Documented in
// docs/features/serial-logs-technical.md.

import type {
  LineState,
  PurgeDirection,
  SerialTransport,
  TransportHandlers,
  TransportOpener,
  TransportOpenOptions,
} from "./transport.ts";

/** What the server did to a fake device, in order. */
export type FakeTransportCall =
  | { path: string; op: "open"; baud: number }
  | { path: string; op: "write"; data: Uint8Array }
  | { path: string; op: "purge"; direction: PurgeDirection }
  | { path: string; op: "baud"; baud: number }
  | { path: string; op: "lines"; lines: LineState }
  | { path: string; op: "coalescing"; enabled: boolean }
  | { path: string; op: "close" };

class FakeTransport implements SerialTransport {
  readonly path: string;
  readonly #owner: FakeTransports;
  readonly handlers: TransportHandlers;
  open = true;

  constructor(owner: FakeTransports, path: string, handlers: TransportHandlers) {
    this.#owner = owner;
    this.path = path;
    this.handlers = handlers;
  }

  async write(data: Uint8Array): Promise<void> {
    this.#check();
    this.#owner.record({ path: this.path, op: "write", data: data.slice() });
  }

  async purge(direction: PurgeDirection) {
    this.#check();
    this.#owner.record({ path: this.path, op: "purge", direction });
  }
  async setBaud(baud: number): Promise<void> {
    this.#check();
    this.#owner.record({ path: this.path, op: "baud", baud });
  }

  async setLines(lines: LineState): Promise<void> {
    this.#check();
    this.#owner.record({ path: this.path, op: "lines", lines: { ...lines } });
  }

  setReadCoalescing(enabled: boolean): void {
    this.#owner.record({ path: this.path, op: "coalescing", enabled });
  }

  async close(): Promise<void> {
    if (!this.open) return;
    this.#owner.record({ path: this.path, op: "close" });
    this.#owner.end(this, null);
  }

  #check(): void {
    if (!this.open) throw new Error(`${this.path} is closed`);
  }
}

/** A set of fake devices by path. `open` is the TransportOpener to hand to a logical port. */
export class FakeTransports {
  readonly calls: FakeTransportCall[] = [];
  readonly #listeners = new Set<(call: FakeTransportCall) => void>();
  readonly #open = new Map<string, FakeTransport>();
  readonly #missing = new Set<string>();

  readonly open: TransportOpener = async (options: TransportOpenOptions, handlers: TransportHandlers) => {
    if (this.#missing.has(options.path)) throw new Error(`${options.path}: no such device`);
    if (this.#open.has(options.path)) throw new Error(`${options.path} is open already`);
    const transport = new FakeTransport(this, options.path, handlers);
    this.#open.set(options.path, transport);
    this.record({ path: options.path, op: "open", baud: options.baud });
    return transport;
  };

  /**
   * Calls `listener` with every call from now on, as it happens, so a test can play a board that answers a reset
   * or a baud change; the returned function stops it.
   */
  listen(listener: (call: FakeTransportCall) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** @internal Records a call and tells the listeners. */
  record(call: FakeTransportCall): void {
    this.calls.push(call);
    for (const listener of this.#listeners) listener(call);
  }

  /** Whether `path` is open now. */
  isOpen(path: string): boolean {
    return this.#open.has(path);
  }

  /** The board sends `data` on `path`. Throws when the port is not open, as the bytes would go nowhere. */
  emit(path: string, data: Uint8Array | string): void {
    const transport = this.#open.get(path);
    if (transport === undefined) throw new Error(`${path} is not open`);
    transport.handlers.data(typeof data === "string" ? new TextEncoder().encode(data) : data);
  }

  /** The device on `path` vanishes (unplugged, re-enumerated); opening it fails until `restore`. */
  lose(path: string): void {
    this.#missing.add(path);
    const transport = this.#open.get(path);
    if (transport !== undefined) this.end(transport, new Error(`${path}: device disconnected`));
  }

  /** The device on `path` can be opened again. */
  restore(path: string): void {
    this.#missing.delete(path);
  }

  /** The bytes written to `path`, all writes joined. */
  written(path: string): Uint8Array {
    return Buffer.concat(this.calls.flatMap((c) => (c.path === path && c.op === "write" ? [c.data] : [])));
  }

  /** @internal Ends a transport: it is closed and its `closed` handler runs. */
  end(transport: FakeTransport, error: Error | null): void {
    if (!transport.open) return;
    transport.open = false;
    this.#open.delete(transport.path);
    transport.handlers.closed(error);
  }
}
