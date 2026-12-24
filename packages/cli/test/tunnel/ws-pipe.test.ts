import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { type AddressInfo, createServer as createSilentServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { BoardyardError } from "@boardyard/shared";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { Client } from "../../src/client.ts";
import { isLoopback, listenLocal, watchLease } from "../../src/tunnel/local-listener.ts";
import {
  baudCommand,
  COM_PORT_OPTION,
  comPortCommand,
  DO,
  IAC,
  LocalResponder,
  SB,
  SE,
  TelnetSplitter,
  WILL,
} from "../../src/tunnel/rfc2217.ts";
import { WsPipe } from "../../src/tunnel/ws-pipe.ts";
import { eventually } from "../helpers.ts";

type Refusal = { status: number; code?: string; reason?: string };

/** A tunnel endpoint that records what each connection received and can drop it or refuse the next upgrade. */
async function fakeServer() {
  const wss = new WebSocketServer({ noServer: true });
  const http = createServer();
  const connections: { socket: WebSocket; received: Buffer[] }[] = [];
  const refusals: Refusal[] = [];
  let upgrades = 0;
  http.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    upgrades++;
    const refusal = refusals.shift();
    if (refusal !== undefined) {
      const headers = [
        ...(refusal.code === undefined ? [] : [`X-Boardyard-Error: ${refusal.code}`]),
        ...(refusal.reason === undefined ? [] : [`X-Boardyard-Reason: ${refusal.reason}`]),
      ];
      socket.end(
        `HTTP/1.1 ${refusal.status} No\r\n${headers.map((h) => `${h}\r\n`).join("")}Content-Length: 0\r\n\r\n`,
      );
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const connection = { socket: ws, received: [] as Buffer[] };
      ws.on("message", (data) => connection.received.push(Buffer.from(data as Buffer)));
      connections.push(connection);
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  const url = `ws://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/tunnel`;
  closers.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => http.close(resolve));
  });
  return {
    url,
    connections,
    refusals,
    upgrades: () => upgrades,
    received: (index: number) => Buffer.concat(connections[index]?.received ?? []),
  };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function pipeTo(url: string, firstConnectMs = 1500, connectTimeoutMs?: number) {
  const delivered: Buffer[] = [];
  const notices: string[] = [];
  let ended: BoardyardError | undefined;
  const pipe = new WsPipe({
    open: () => new WebSocket(url),
    leaseId: "l_1",
    label: "board-1",
    deliver: (bytes) => delivered.push(Buffer.from(bytes)),
    onNotice: (text) => notices.push(text),
    onEnd: (error) => {
      ended = error;
    },
    delays: [20, 40],
    firstConnectMs,
    ...(connectTimeoutMs === undefined ? {} : { connectTimeoutMs }),
  });
  closers.push(async () => pipe.close());
  return { pipe, delivered: () => Buffer.concat(delivered), notices, ended: () => ended };
}

const sub = (...payload: number[]) => Buffer.from([IAC, SB, ...payload, IAC, SE]);

describe("TelnetSplitter", () => {
  it("holds a unit back until it is whole, and keeps IAC IAC escaped in raw and unescaped in data", () => {
    const splitter = new TelnetSplitter();
    expect(splitter.push(Buffer.from([1, 2, IAC]))).toEqual([
      { kind: "data", raw: Uint8Array.of(1, 2), data: Uint8Array.of(1, 2) },
    ]);
    expect(splitter.partial).toBe(true);
    const [escaped, start] = [splitter.push(Buffer.from([IAC, 3])), splitter.push(Buffer.from([IAC, SB, 44, 1]))];
    expect(escaped).toEqual([{ kind: "data", raw: Uint8Array.of(IAC, IAC, 3), data: Uint8Array.of(IAC, 3) }]);
    expect(start).toEqual([]);
    expect(splitter.push(Buffer.from([0, IAC, IAC, 0, 0, IAC, SE, IAC, WILL, 44]))).toEqual([
      {
        kind: "sub",
        raw: Uint8Array.of(IAC, SB, 44, 1, 0, IAC, IAC, 0, 0, IAC, SE),
        payload: Uint8Array.of(44, 1, 0, IAC, 0, 0),
      },
      { kind: "option", raw: Uint8Array.of(IAC, WILL, 44), verb: WILL, option: 44 },
    ]);
    expect(splitter.partial).toBe(false);
  });
});

describe("LocalResponder", () => {
  it("answers a fresh pySerial open and its settings like the server, and replays only the gap's latest changes", () => {
    const responder = new LocalResponder();
    const answer = (bytes: Buffer) =>
      new TelnetSplitter().push(bytes).flatMap((unit) => responder.answer(unit).map((reply) => Buffer.from(reply)));
    expect(answer(Buffer.from([IAC, WILL, COM_PORT_OPTION]))).toEqual([
      Buffer.from([IAC, DO, 0]),
      Buffer.from([IAC, DO, COM_PORT_OPTION]),
    ]);
    // pySerial's answer to DO BINARY gets none.
    expect(answer(Buffer.from([IAC, WILL, 0]))).toEqual([]);
    expect(answer(Buffer.from([IAC, DO, COM_PORT_OPTION]))).toEqual([
      Buffer.from([IAC, WILL, COM_PORT_OPTION]),
      Buffer.from(comPortCommand(107, [0])),
    ]);
    expect(answer(sub(44, 2, 8))).toEqual([Buffer.from(comPortCommand(102, [8]))]);
    expect(answer(sub(44, 5, 1))).toEqual([Buffer.from(comPortCommand(105, [1]))]);
    expect(answer(sub(44, 5, 11))).toEqual([Buffer.from(comPortCommand(105, [11]))]);
    expect(answer(sub(44, 5, 8))).toEqual([Buffer.from(comPortCommand(105, [8]))]);
    expect(answer(sub(44, 5, 12))).toEqual([Buffer.from(comPortCommand(105, [12]))]);
    expect(answer(sub(44, 5, 10))).toEqual([Buffer.from(comPortCommand(105, [12]))]);
    expect(answer(Buffer.from(baudCommand(1, 0xff00ff)))).toEqual([Buffer.from(baudCommand(101, 0xff00ff))]);
    expect(answer(sub(44, 12, 3))).toEqual([Buffer.from(comPortCommand(112, [3]))]);
    // DTR changed before RTS's last change, so DTR is replayed first.
    expect(responder.takeReplay()).toEqual({
      requests: [comPortCommand(5, [8]), comPortCommand(5, [12]), baudCommand(1, 0xff00ff)],
      answers: [105, 105, 101],
    });
    expect(responder.takeReplay()).toEqual({ requests: [], answers: [] });
  });
});

describe("watchLease", () => {
  it("notes nothing while its lease list fails and is sent again, in the background of a tunnel", async () => {
    const server = await fakeServer();
    const notes: string[] = [];
    let tries = 0;
    const client = new Client({
      server: new URL("/", server.url.replace(/^ws/, "http")),
      token: "t",
      version: "0.7.0",
      signal: new AbortController().signal,
      onNote: (text) => notes.push(text),
      fetch: async () => {
        tries++;
        throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
      },
    });
    const watch = watchLease(client, "l_1", () => {});
    closers.push(async () => watch.close());
    await eventually(() => tries === 3, 5000);
    expect(notes).toEqual([]);
  });
});

describe("WsPipe", () => {
  it("gives up on a WebSocket that does not open in time, and opens another", async () => {
    const sockets: Socket[] = [];
    // Accepts TCP and never answers the upgrade.
    const silent = createSilentServer((socket) => {
      socket.on("error", () => {});
      sockets.push(socket);
    });
    silent.listen(0, "127.0.0.1");
    await once(silent, "listening");
    closers.push(async () => {
      for (const socket of sockets) socket.destroy();
      silent.close();
    });
    const { notices } = pipeTo(`ws://127.0.0.1:${(silent.address() as AddressInfo).port}/tunnel`, 200, 50);
    await eventually(() => sockets.length >= 3);
    await eventually(() => notices.length > 0);
    expect(notices[0]).toContain("The tunnel to board-1 is not open yet (could not connect)");
  });

  it("never forwards a subnegotiation cut by a drop: it is answered locally and replayed whole", async () => {
    const server = await fakeServer();
    const { pipe, delivered, notices } = pipeTo(server.url);
    await eventually(() => server.connections.length === 1);
    await eventually(() => pipe.state === "open");
    const request = Buffer.from(baudCommand(1, 460800));
    pipe.send(Buffer.from("abc"));
    pipe.send(request.subarray(0, 5));
    await eventually(() => server.received(0).equals(Buffer.from("abc")));
    server.connections[0]?.socket.terminate();
    await eventually(() => pipe.state !== "open");
    pipe.send(request.subarray(5));
    // Answered at once while disconnected.
    expect(delivered()).toEqual(Buffer.from(baudCommand(101, 460800)));
    pipe.send(Buffer.from("dropped"));
    await eventually(() => server.connections.length === 2 && pipe.state === "open");
    await eventually(() => server.received(1).length > 0);
    expect(server.received(0)).toEqual(Buffer.from("abc"));
    expect(server.received(1)).toEqual(request);
    // The server's answer to the replay is not passed on; what follows is.
    server.connections[1]?.socket.send(Buffer.concat([Buffer.from(baudCommand(101, 460800)), Buffer.from("x")]));
    await eventually(() => delivered().subarray(-1).toString() === "x");
    expect(delivered()).toEqual(Buffer.concat([Buffer.from(baudCommand(101, 460800)), Buffer.from("x")]));
    expect(notices).toEqual([
      "The tunnel to board-1 closed (1006); reconnecting; meanwhile, by answers the client's settings itself and drops its data.",
      "The tunnel to board-1 is open again; the latest baud rate and line levels were sent on; 7 bytes the client sent meanwhile were dropped.",
    ]);
  });

  it("holds a new client's bytes for the first WebSocket, retrying a busy tunnel, and sends them once it opens", async () => {
    const server = await fakeServer();
    server.refusals.push({ status: 409, code: "tunnel_in_use" }, { status: 503 });
    const { pipe, delivered } = pipeTo(server.url);
    pipe.send(Buffer.from([IAC, WILL, COM_PORT_OPTION, 0x41]));
    await eventually(() => server.connections.length === 1 && server.received(0).length === 4);
    expect(server.upgrades()).toBe(3);
    expect(server.received(0)).toEqual(Buffer.from([IAC, WILL, COM_PORT_OPTION, 0x41]));
    expect(delivered()).toEqual(Buffer.alloc(0));
  });

  it("drops all data after the held bytes overflow before the first WebSocket opens, and says so", async () => {
    const server = await fakeServer();
    server.refusals.push({ status: 409, code: "tunnel_in_use" });
    const { pipe, notices } = pipeTo(server.url);
    pipe.send(Buffer.from("abc"));
    pipe.send(Buffer.alloc(70 * 1024, 0x61));
    // Small enough to fit, but after the overflow: dropped too, so the server never sees a stream with a hole.
    pipe.send(Buffer.from("tail"));
    await eventually(() => server.connections.length === 1 && pipe.state === "open");
    await eventually(() => server.received(0).length > 0);
    expect(server.received(0)).toEqual(Buffer.from("abc"));
    expect(notices).toEqual([
      `The tunnel to board-1 is open; ${70 * 1024 + 4} bytes the client sent before it opened were dropped, past the first 65536 held for it.`,
    ]);
  });

  it("answers a client itself when the first WebSocket does not open in time", async () => {
    const server = await fakeServer();
    for (let i = 0; i < 100; i++) server.refusals.push({ status: 503 });
    const { pipe, delivered, notices } = pipeTo(server.url, 100);
    pipe.send(Buffer.from([IAC, WILL, COM_PORT_OPTION]));
    await eventually(() => delivered().length > 0);
    expect(delivered()).toEqual(Buffer.from([IAC, DO, 0, IAC, DO, COM_PORT_OPTION]));
    // Under load the timer may fire before the first refusal arrives; the note then has no refusal to name yet.
    expect(notices[0]).toMatch(
      /^The tunnel to board-1 is not open yet \((refused: HTTP 503|not connected yet)\); until it is, by answers/,
    );
  });

  it("ends with lease_ended on the server's lease.ended message, or on a refusal saying so", async () => {
    const server = await fakeServer();
    const first = pipeTo(server.url);
    await eventually(() => server.connections.length === 1 && first.pipe.state === "open");
    const end = { reason: "expired_idle", detail: null, boardId: null, at: "2026-12-01T10:00:00.000Z" };
    server.connections[0]?.socket.send(JSON.stringify({ type: "lease.ended", leaseId: "l_1", end }));
    await eventually(() => first.ended() !== undefined);
    expect(first.ended()).toMatchObject({ code: "lease_ended", reason: "expired_idle", exitCode: 5 });
    expect(first.pipe.state).toBe("closed");

    server.refusals.push({ status: 410, code: "lease_ended", reason: "released" });
    const second = pipeTo(server.url);
    await eventually(() => second.ended() !== undefined);
    expect(second.ended()).toMatchObject({ code: "lease_ended", reason: "released" });

    server.refusals.push({ status: 403, code: "lease_not_owned" });
    const third = pipeTo(server.url);
    await eventually(() => third.ended() !== undefined);
    expect(third.ended()).toMatchObject({ code: "lease_not_owned", exitCode: 1 });
  });

  it("passes board events on as notes", async () => {
    const server = await fakeServer();
    const { pipe, notices } = pipeTo(server.url);
    await eventually(() => server.connections.length === 1 && pipe.state === "open");
    server.connections[0]?.socket.send(
      JSON.stringify({ type: "board.interface_changed", data: { boardId: "b", interface: "usb-cdc" } }),
    );
    await eventually(() => notices.length === 1);
    expect(notices).toEqual(["Board b now uses its usb-cdc interface for the tunnel."]);
  });
});

describe("the local listener", () => {
  it("binds to loopback addresses only", async () => {
    for (const host of ["127.0.0.1", "127.1.2.3", "::1", "[::1]", "localhost"]) expect(isLoopback(host)).toBe(true);
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "boardyard.local", "128.0.0.1"]) {
      expect(isLoopback(host)).toBe(false);
      await expect(listenLocal({ host, onConnection: () => {} })).rejects.toMatchObject({ code: "invalid_request" });
    }
    const listener = await listenLocal({ onConnection: () => {} });
    expect(listener.url).toBe(`rfc2217://localhost:${listener.port}`);
    expect(listener.server.address()).toMatchObject({ address: "127.0.0.1" });
    await expect(listenLocal({ port: listener.port, onConnection: () => {} })).rejects.toMatchObject({
      message: expect.stringContaining("the port is in use"),
    });
    await listener.close();
  });
});
