import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { BoardyardError } from "@boardyard/shared";
import { afterEach, describe, expect, it } from "vitest";
import { Client, PROXY_DOWN_HINT } from "../../src/client.ts";
import { sendThroughTunnel } from "../../src/mcp/tools/serial.ts";

let server: Server | undefined;

afterEach(async () => {
  server?.close();
  server = undefined;
});

/** The error of `write_serial`'s tunnel when every upgrade is refused with `status` and no `X-Boardyard-Error`. */
async function refusedWith(status: number, reason: string): Promise<BoardyardError> {
  server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/html\r\nContent-Length: 6\r\n\r\n<html>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const client = new Client({
    server: new URL(`http://127.0.0.1:${port}/`),
    token: "good",
    version: "0.3.0",
    signal: new AbortController().signal,
  });
  return sendThroughTunnel(client, "lease_1", undefined, new Uint8Array([0x41]), new AbortController().signal).then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: unknown) => error as BoardyardError,
  );
}

describe("write_serial's tunnel refused without a boardyard error", () => {
  it("says the server is not answering right now on a proxy's 503, and to try again", async () => {
    const error = await refusedWith(503, "Service Unavailable");
    expect({ ...error, message: error.message }).toMatchObject({
      code: "internal_error",
      message:
        "The address refused the tunnel with HTTP 503 and no boardyard error: the boardyard server behind it is not answering right now, perhaps restarting.",
      hint: PROXY_DOWN_HINT,
      retryable: true,
      status: 503,
    });
  });

  it("keeps the plain message for a 404", async () => {
    const error = await refusedWith(404, "Not Found");
    expect({ ...error, message: error.message }).toMatchObject({
      code: "internal_error",
      message: "The server refused the tunnel with HTTP 404 and no boardyard error.",
      status: 404,
    });
  });
});
