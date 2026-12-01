// Simulated ESP boards (plan U36). See docs/features/sim-boards-technical.md.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { LogicalPort } from "../../serial/logical-port.ts";
import type { SimChip } from "./auto-reset.ts";
import { simTransport } from "./esp32sim-transport.ts";
import { loopback } from "./rfc2217-loopback.ts";

export type SimBoard = { chip: SimChip; mac: string; image: string };

async function openDriverEndpoint(board: SimBoard, path: string) {
  const uart = await LogicalPort.open(
    { boardId: board.mac, open: simTransport(board.chip) },
    { tty: path, usbPath: board.mac, interfaceNumber: 0, interfaceType: "uart" },
  );
  try {
    if (uart.state !== "open") throw new Error("Could not open esp32sim UART");
    const tcp = await loopback(uart);
    return {
      path: tcp.path,
      async close() {
        await tcp.close();
        await uart.close();
      },
    };
  } catch (error) {
    await uart.close();
    throw error;
  }
}

/** Start one board for a lease and keep its flash alive until cleanup releases it. */
export async function startSimBoard(board: SimBoard, binary = "esp32sim") {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Missing simulator address");
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const child = spawn(
    binary,
    [
      "--chip",
      board.chip,
      ...(board.chip === "esp32s3" ? ["--psram-mb", "8"] : []),
      "--boot",
      "rom",
      "--console",
      "uart0",
      "--mac",
      board.mac,
      "--flash-image",
      board.image,
      "--web",
      String(address.port),
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      const lines = createInterface({ input: child.stderr });
      let last = "";
      const timer = setTimeout(() => reject(new Error("Timed out starting esp32sim")), 5000);
      child.once("error", reject);
      child.once("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`esp32sim exited (${code}): ${last}`));
      });
      lines.on("line", (line) => {
        last = line;
        if (line.includes(`board UI: http://127.0.0.1:${address.port}/`)) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const path = `ws://127.0.0.1:${address.port}/ws`;
    let endpoint: ReturnType<typeof openDriverEndpoint> | undefined;
    let stopped = false;
    const closed = exited.then(async () => {
      stopped = true;
      const tcp = await endpoint?.catch(() => undefined);
      await tcp?.close();
    });
    return {
      path,
      exited,
      async driverPort() {
        if (stopped) return undefined;
        endpoint ??= openDriverEndpoint(board, path).catch((error) => {
          endpoint = undefined;
          throw error;
        });
        const tcp = await endpoint;
        return stopped ? undefined : tcp.path;
      },
      async close() {
        child.kill("SIGKILL");
        await closed;
      },
    };
  } catch (error) {
    child.kill("SIGKILL");
    await exited;
    throw error;
  }
}
