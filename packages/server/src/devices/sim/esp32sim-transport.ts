// Simulated ESP boards (plan U36). See docs/features/sim-boards-technical.md.

import WebSocket from "ws";
import type { TransportOpener } from "../../serial/transport.ts";
import { autoReset, type SimChip } from "./auto-reset.ts";

export function simTransport(chip: SimChip): TransportOpener {
  const connect: TransportOpener = ({ path }, handlers) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(path, { handshakeTimeout: 3000, allowSynchronousEvents: false });
      let ready = false;
      let closing = false;
      let failure: Error | undefined;
      const timeout = setTimeout(() => ws.terminate(), 5000);
      const closed = new Promise<void>((done) =>
        ws.once("close", () => {
          clearTimeout(timeout);
          const error = failure ?? new Error("esp32sim WebSocket closed");
          if (ready) handlers.closed(closing ? null : error);
          else reject(error);
          done();
        }),
      );
      ws.on("error", (err) => {
        failure = err;
      });
      const setLines = autoReset(chip, (frame) => ws.send(JSON.stringify(frame)));
      ws.on("message", (payload, binary) => {
        if (binary || closing) return;
        let frame: Record<string, unknown> | null;
        try {
          frame = JSON.parse(payload.toString());
        } catch {
          ws.terminate();
          return;
        }
        if (!ready && frame?.t === "stat") {
          failure = new MissingSnapshot();
          ws.terminate();
          return;
        }
        if (!ready && frame?.t === "board") {
          if (frame.chip !== chip) {
            failure = new Error(`Unexpected simulator chip ${frame.chip}`);
            ws.terminate();
            return;
          }
          ready = true;
          clearTimeout(timeout);
          resolve({
            path,
            async write(data, signal) {
              for (let offset = 0; offset < data.length && !signal?.aborted; offset += 65536) {
                const hex = Buffer.from(data.subarray(offset, offset + 65536)).toString("hex");
                await new Promise<void>((done, fail) =>
                  ws.send(JSON.stringify({ t: "bytes", src: "uart0", hex }), (err) => (err ? fail(err) : done())),
                );
              }
            },
            async setLines(lines) {
              const kind = setLines(lines);
              if (kind) handlers.reset?.(kind);
            },
            async setBaud() {},
            async purge() {},
            async close() {
              closing = true;
              ws.close();
              await closed;
            },
          });
        } else if (ready && frame?.t === "serial" && frame.src === "uart0") {
          if (typeof frame.hex === "string") handlers.data(Buffer.from(frame.hex, "hex"));
          else if (typeof frame.data === "string") handlers.data(Buffer.from(frame.data));
        }
      });
    });
  return async (options, handlers) => {
    try {
      return await connect(options, handlers);
    } catch (error) {
      // The first client can arrive before esp32sim publishes its first hello snapshot.
      if (!(error instanceof MissingSnapshot)) throw error;
      return connect(options, handlers);
    }
  };
}
class MissingSnapshot extends Error {}
