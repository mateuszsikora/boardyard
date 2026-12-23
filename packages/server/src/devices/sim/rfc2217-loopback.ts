// Simulated ESP boards (plan U36). See docs/features/sim-boards-technical.md.

import { createServer, type Socket } from "node:net";
import type { SerialEndpoint } from "../../tunnel/endpoint.ts";
import { lineControl } from "../../tunnel/esp-reset-detector.ts";
import { escapeData, Rfc2217 } from "../../tunnel/rfc2217.ts";
import { UartPacer } from "./uart-pacer.ts";

export async function loopback(endpoint: SerialEndpoint) {
  let active: Socket | undefined;
  const server = createServer((socket) => {
    if (active) {
      socket.destroy();
      return;
    }
    active = socket;
    const session = new AbortController();
    const output = new UartPacer(
      () => endpoint.baud,
      (bytes) => {
        if (socket.writableLength > 1024 * 1024) socket.destroy();
        else socket.write(escapeData(bytes));
      },
    );
    const protocol = new Rfc2217({
      endpoint: {
        get baud() {
          return endpoint.baud;
        },
        write: (bytes, onDispatch) => endpoint.write(bytes, onDispatch),
        purge(direction, tty) {
          // What still waits for the line is the receive buffer of this port.
          if (direction & 1) output.clear();
          return endpoint.purge(direction, tty);
        },
        setBaud: (rate) => endpoint.setBaud(rate),
      },
      send: (data) => socket.write(data),
      control: lineControl(
        endpoint,
        { dtr: false, rts: false },
        {
          esp: false,
          active: () => !socket.destroyed,
          signal: session.signal,
          async reset() {},
          failed: () => socket.destroy(),
        },
      ),
    });
    const unsubscribe = endpoint.subscribe((bytes) => output.push(bytes));
    socket.on("data", (bytes) => {
      try {
        // Without setEncoding() the chunks are Buffers, never strings.
        protocol.receive(bytes as Buffer);
      } catch {
        socket.destroy();
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      session.abort();
      unsubscribe();
      output.clear();
      active = undefined;
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing TCP address");
  return {
    path: `rfc2217://127.0.0.1:${address.port}`,
    async close() {
      active?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
