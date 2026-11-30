// The transport for real ttys (plan U8, KTD9, KTD16), on `@serialport/bindings-cpp`, the native layer of
// `serialport`, without its stream wrapper. Ports are opened with `hupcl: false`, so closing and reopening one
// (esptool handover, re-enumeration, restart) never drops DTR and RTS and resets a board. Documented in
// docs/features/serial-logs-technical.md.

import { autoDetect } from "@serialport/bindings-cpp";
import type { LineState, SerialTransport, TransportHandlers, TransportOpenOptions } from "./transport.ts";

/** Bytes asked for per read; a read returns what has arrived, at least one byte. */
export const READ_BUFFER_BYTES = 64 * 1024;

type BindingPort = Awaited<ReturnType<ReturnType<typeof autoDetect>["open"]>>;

/** Opens `options.path` at `options.baud`, 8N1, no flow control, no hang-up on close, and starts reading. */
export async function openSerialportTransport(
  options: TransportOpenOptions,
  handlers: TransportHandlers,
): Promise<SerialTransport> {
  const port = await autoDetect().open({ path: options.path, baudRate: options.baud, hupcl: false });
  return new SerialportTransport(options.path, port, handlers);
}

class SerialportTransport implements SerialTransport {
  readonly path: string;
  readonly #port: BindingPort;
  readonly #handlers: TransportHandlers;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(path: string, port: BindingPort, handlers: TransportHandlers) {
    this.path = path;
    this.#port = port;
    this.#handlers = handlers;
    void this.#readLoop();
  }

  write(data: Uint8Array): Promise<void> {
    return this.#port.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  setBaud(baud: number): Promise<void> {
    return this.#port.update({ baudRate: baud });
  }

  setLines(lines: LineState): Promise<void> {
    return this.#port.set({ dtr: lines.dtr, rts: lines.rts });
  }

  close(): Promise<void> {
    this.#closing ??= this.#port.isOpen ? this.#port.close() : Promise.resolve();
    return this.#closing.then(() => this.#finish(null));
  }

  async #readLoop(): Promise<void> {
    const buffer = Buffer.alloc(READ_BUFFER_BYTES);
    for (;;) {
      try {
        const { bytesRead } = await this.#port.read(buffer, 0, buffer.length);
        if (bytesRead > 0) this.#handlers.data(new Uint8Array(buffer.subarray(0, bytesRead)));
      } catch (error) {
        // A read cancelled by close() is the normal end; any other error is a lost device.
        if (this.#closing !== undefined) return;
        if (this.#port.isOpen) await this.#port.close().catch(() => {});
        this.#finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  }

  #finish(error: Error | null): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#handlers.closed(error);
  }
}
