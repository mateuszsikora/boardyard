// Simulated ESP boards (plan U36). See docs/features/sim-boards-technical.md.

import { createServer, type Socket } from "node:net";
import type { SerialEndpoint } from "../../tunnel/endpoint.ts";
import { lineControl } from "../../tunnel/esp-reset-detector.ts";
import { escapeData, Rfc2217 } from "../../tunnel/rfc2217.ts";

export async function loopback(endpoint: SerialEndpoint) {
  let active: Socket | undefined;
  const server = createServer((socket) => {
    if (active) {
      socket.destroy();
      return;
    }
    active = socket;
    const session = new AbortController();
    const protocol = new Rfc2217({
      endpoint,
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
    const unsubscribe = endpoint.subscribe((bytes) => {
      if (socket.writableLength > 1024 * 1024) socket.destroy();
      else socket.write(escapeData(bytes));
    });
    socket.on("data", (bytes) => {
      try {
        protocol.receive(bytes);
      } catch {
        socket.destroy();
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      session.abort();
      unsubscribe();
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
