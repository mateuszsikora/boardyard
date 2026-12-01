import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { simTransport } from "../../../src/devices/sim/esp32sim-transport.ts";

it("drops replay on every open and preserves live binary UART0 frames", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  server.on("connection", (ws) => {
    for (const frame of [
      { t: "serial", src: "uart0", data: "replay" },
      { t: "board", chip: "esp32" },
      { t: "serial", src: "usb", data: "usb" },
      { t: "serial", src: "uart0", hex: "00ff", data: "bad" },
    ])
      ws.send(JSON.stringify(frame));
  });
  const data = vi.fn();
  try {
    for (let i = 1; i <= 2; i++) {
      const uart = await simTransport("esp32")(
        { path: `ws://127.0.0.1:${address.port}/ws`, baud: 115200 },
        { data, closed: vi.fn() },
      );
      try {
        await vi.waitFor(() => expect(data).toHaveBeenCalledTimes(i));
        expect(data).toHaveBeenLastCalledWith(Buffer.from([0, 255]));
      } finally {
        await uart.close();
      }
    }
  } finally {
    server.close();
  }
});
