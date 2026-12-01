// Simulated ESP boards (plan U36). See docs/features/sim-boards-technical.md.

import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { Queryable } from "../../db/repository.ts";
import { simBoard } from "../../db/schema.ts";
import type { PortDevice } from "../../serial/logical-port.ts";
import type { TransportOpener } from "../../serial/transport.ts";
import { simTransport } from "./esp32sim-transport.ts";
import { startSimBoard } from "./sim-source.ts";

/**
 * The factor by which a simulated board's driver calls get a longer deadline than a USB board's. esptool reaches a
 * simulator through pyserial's RFC2217 client (plan KTD16), which renegotiates the port settings and the flow
 * control, each time polling every 50 ms for the reply, whenever the read timeout changes; esptool changes it before
 * and after every command. That is about 0.2 s a command where a tty takes a few milliseconds, so `flash-id` (about
 * 90 commands with the stub upload) takes about 30 s on a simulated board instead of about 2 s on a DevKit.
 */
export const SIM_DEADLINE_FACTOR = 4;

/** The deadline of a driver call on a simulated board, for a call a USB board gets `timeoutMs` for. */
export function simDeadlineMs(timeoutMs: number): number {
  return timeoutMs * SIM_DEADLINE_FACTOR;
}

export class LeasedSimBoards {
  readonly #running = new Map<string, ReturnType<typeof startSimBoard>>();
  readonly #db: Queryable;
  readonly #dataDir: string;
  readonly #failed: (id: string, detail: string) => void;
  constructor(db: Queryable, dataDir: string, failed: (id: string, detail: string) => void) {
    this.#failed = failed;
    this.#db = db;
    this.#dataDir = dataDir;
  }
  device(id: string): PortDevice | undefined {
    if (!this.#definition(id)) return undefined;
    return { tty: `sim:${id}`, usbPath: id, interfaceNumber: 0, interfaceType: "uart" };
  }
  #definition(id: string) {
    return this.#db.select().from(simBoard).where(eq(simBoard.id, id)).get();
  }
  readonly open: TransportOpener = async (options, handlers) => {
    const id = options.path.slice(4);
    const definition = this.#definition(id);
    if (!definition) throw new Error(`No simulated board ${id}`);
    const started = this.#start(id, definition);
    const fail = (error: unknown) => {
      if (this.#running.get(id) !== started) return;
      void this.release(id);
      this.#failed(id, error instanceof Error ? error.message : String(error));
    };
    try {
      const sim = await started;
      if (this.#running.get(id) !== started) throw new Error("Simulator released during startup");
      const transport = await simTransport(definition.chip)(
        { ...options, path: sim.path },
        {
          ...handlers,
          closed(error) {
            handlers.closed(error);
            if (error) fail(error);
          },
        },
      );
      void sim.exited.then(() => fail(new Error("esp32sim exited during the lease")));
      return transport;
    } catch (error) {
      fail(error);
      throw error;
    }
  };
  #start(id: string, definition: NonNullable<ReturnType<LeasedSimBoards["definition"]>>) {
    let started = this.#running.get(id);
    if (!started) {
      started = startSimBoard({ ...definition, image: join(this.#dataDir, "sim-images", definition.image) });
      this.#running.set(id, started);
    }
    return started;
  }
  definition(id: string) {
    return this.#definition(id);
  }
  /** Starts the board's simulator when it does not run (a cleanup that restarts after a server restart, plan U15). */
  async ensure(id: string): Promise<void> {
    const definition = this.#definition(id);
    if (!definition) throw new Error(`No simulated board ${id}`);
    await this.#start(id, definition);
  }
  async driverPort(id: string) {
    return (await this.#running.get(id))?.driverPort();
  }
  async release(id: string) {
    const started = this.#running.get(id);
    this.#running.delete(id);
    const sim = await started?.catch(() => undefined);
    await sim?.close();
  }
  async close() {
    await Promise.all([...this.#running.keys()].map((id) => this.release(id)));
  }
}
