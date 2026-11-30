import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { LogicalPort, MAX_PENDING_WRITE_BYTES } from "../../src/serial/logical-port.ts";
import { openSerialportTransport } from "../../src/serial/serialport-transport.ts";
import { Rfc2217 } from "../../src/tunnel/rfc2217.ts";

it.skipIf(process.platform === "win32")(
  "answers RX and TX PURGE before pySerial's timeout on a full POSIX tty",
  async () => {
    // The keeper leaves the master open and never reads from it.
    const keeper = spawn("python3", [
      "-I",
      "-S",
      "-c",
      "import os, pty, sys; master, slave = pty.openpty(); print(os.ttyname(slave), flush=True); sys.stdin.read()",
    ]);
    const exit = once(keeper, "close");
    let port: LogicalPort | undefined;
    try {
      const [path] = await once(keeper.stdout, "data");
      port = await LogicalPort.open(
        { boardId: "pty", open: openSerialportTransport },
        { tty: path.toString().trim(), interfaceType: "uart", interfaceNumber: 0, usbPath: "pty" },
      );
      const replies: number[][] = [];
      const protocol = new Rfc2217({ endpoint: port, send: (bytes) => replies.push([...bytes]), control: (v) => v });
      let dispatched = 0;
      port.write(Buffer.alloc(MAX_PENDING_WRITE_BYTES), (bytes) => {
        dispatched += bytes.length;
      });
      let drained = false;
      void port.settled().then(() => {
        drained = true;
      });
      await vi.waitFor(() => expect(dispatched).toBeGreaterThan(0));
      for (const direction of [1, 2]) {
        protocol.receive(Uint8Array.of(255, 250, 44, 12, direction, 255, 240));
        await vi.waitFor(() => expect(replies).toContainEqual([255, 250, 44, 112, direction, 255, 240]), {
          timeout: 2500,
        });
        if (direction === 1) expect(drained).toBe(false);
      }
      await port.settled();
      expect(dispatched).toBeLessThan(MAX_PENDING_WRITE_BYTES);
    } finally {
      keeper.stdin.end();
      await exit;
      await port?.close();
    }
  },
);
