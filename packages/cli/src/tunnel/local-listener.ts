// The local end of a `by` tunnel (plan U18, R11): a TCP listener on the loopback interface only, at
// `rfc2217://localhost:<port>`, whose one client at a time is piped to the lease's tunnel WebSocket (WsPipe). The
// tunnel ends when the lease does: told by the tunnel itself, by `lease.ended` on `WS /events`, or by the lease
// list after the event stream was down. Used by `by attach` and `by exec`, and meant for `by mcp` (plan U33).
// Documented in docs/features/cli-technical.md.

import { createServer, isIP, type Server, type Socket } from "node:net";
import { BoardyardError, LeaseListSchema, MAX_LEASE_LIST } from "@boardyard/shared";
import type { Client } from "../client.ts";
import { leaseEnded, type PipeOptions, WsPipe } from "./ws-pipe.ts";

/** Where the listener binds unless told otherwise. */
export const LOOPBACK_HOST = "127.0.0.1";

/** True for `localhost` and the addresses of the loopback interface (127.0.0.0/8, ::1). */
export function isLoopback(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (bare === "localhost") return true;
  if (isIP(bare) === 4) return bare.startsWith("127.");
  if (isIP(bare) === 6) return bare === "::1" || /^::ffff:127\./.test(bare);
  return false;
}

export type ListenOptions = {
  /** A loopback address; 127.0.0.1 by default. Anything else is refused. */
  host?: string;
  /** The port, or 0 (the default) for a free one. */
  port?: number;
  onConnection: (socket: Socket) => void;
};

export type Listener = { server: Server; port: number; url: string; close: () => Promise<void> };

/**
 * Listens on a loopback address; refuses any other with `invalid_request` (exit 2), and a port in use too, before
 * anything listens. The URL names `localhost`, as RFC2217 clients take it.
 */
export async function listenLocal(options: ListenOptions): Promise<Listener> {
  const host = options.host ?? LOOPBACK_HOST;
  if (!isLoopback(host)) {
    throw new BoardyardError("invalid_request", {
      message: `The tunnel listens on the loopback interface only (127.0.0.1 or ::1), not on ${host}: anyone who reaches the port could use the board.`,
      hint: "Leave the address out; tools on this machine reach the tunnel at rfc2217://localhost:<port>.",
    });
  }
  const server = createServer({ noDelay: true }, options.onConnection);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: host.replace(/^\[(.*)\]$/, "$1"), port: options.port ?? 0 }, () => {
      server.off("error", reject);
      resolve();
    });
  }).catch((error: NodeJS.ErrnoException) => {
    throw new BoardyardError("invalid_request", {
      message: `The tunnel cannot listen on ${host}:${options.port ?? 0}: ${error.code === "EADDRINUSE" ? "the port is in use" : error.message}.`,
      hint: "Pick another --port, or leave it out for a free one.",
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    server,
    port,
    url: `rfc2217://localhost:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export type TunnelOptions = {
  client: Client;
  leaseId: string;
  /** The board of a lease that holds several. */
  board?: string;
  /** Names the tunnel in notes; the board ID. */
  label: string;
  host?: string;
  port?: number;
  onNotice: (text: string) => void;
  /** Replaces TUNNEL_RECONNECT_DELAYS_MS and FIRST_CONNECT_MS, for tests. */
  pipe?: Pick<PipeOptions, "delays" | "firstConnectMs">;
};

export type Tunnel = {
  url: string;
  port: number;
  /** Settles with why the tunnel ended on its own (`lease_ended`, or a refusal); never rejects. */
  ended: Promise<BoardyardError>;
  /** True while a local client is connected and its WebSocket is open, so this tunnel holds the board's one tunnel. */
  readonly connected: boolean;
  /** Closes the listener, the local connection and the WebSocket. */
  close: () => Promise<void>;
};

/**
 * Opens a local listener for the lease's board. Each local client gets a WsPipe of its own; a second one while the
 * first is connected is closed at once, since the server takes one tunnel per board. The lease is watched on
 * `WS /events` meanwhile, so a lease that ends while no client is connected ends the tunnel too.
 */
export async function openTunnel(options: TunnelOptions): Promise<Tunnel> {
  const { client, leaseId, label, onNotice } = options;
  let finish: (error: BoardyardError) => void = () => {};
  const ended = new Promise<BoardyardError>((resolve) => {
    finish = resolve;
  });
  let active: { socket: Socket; pipe: WsPipe } | undefined;
  let done = false;
  const end = (error: BoardyardError) => {
    if (done) return;
    done = true;
    finish(error);
  };
  const listener = await listenLocal({
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.port === undefined ? {} : { port: options.port }),
    onConnection: (socket) => {
      socket.on("error", () => {});
      if (done || active !== undefined) {
        if (!done) onNotice(`Refused a second local connection: the board takes one tunnel connection at a time.`);
        socket.destroy();
        return;
      }
      // The token generation of the last open, so a refusal counts a token another request took meanwhile.
      let sentAt = client.tokenGeneration;
      const pipe = new WsPipe({
        open: () => {
          sentAt = client.tokenGeneration;
          return client.webSocket("openTunnel", {
            params: { id: leaseId },
            ...(options.board === undefined ? {} : { query: { board: options.board } }),
          });
        },
        leaseId,
        label,
        deliver: (bytes) => {
          if (!socket.destroyed) socket.write(bytes);
        },
        onNotice,
        onEnd: (error) => {
          socket.destroy();
          end(error);
        },
        refreshToken: () => client.refreshToken(sentAt),
        ...options.pipe,
      });
      const current = { socket, pipe };
      active = current;
      // Without setEncoding() the chunks are Buffers, never strings.
      socket.on("data", (bytes) => pipe.send(bytes as Buffer));
      socket.on("close", () => {
        pipe.close();
        if (active === current) active = undefined;
      });
    },
  });
  const watch = watchLease(client, leaseId, end);
  return {
    url: listener.url,
    port: listener.port,
    ended,
    get connected() {
      return active?.pipe.state === "open";
    },
    close: async () => {
      done = true;
      watch.close();
      if (active !== undefined) {
        active.pipe.close();
        active.socket.destroy();
        active = undefined;
      }
      await listener.close();
    },
  };
}

/**
 * Calls `onEnded` once the lease has ended: on its `lease.ended` event, or when the stream opens (the first time,
 * and again after a drop) and the lease is among the caller's ended ones, so an end before the stream was open is
 * not missed (listing leases is not activity on them).
 */
export function watchLease(client: Client, leaseId: string, onEnded: (error: BoardyardError) => void) {
  return client.subscribe({
    onEvent: (event) => {
      if (event.type === "lease.ended" && event.data.leaseId === leaseId) onEnded(leaseEnded(leaseId, event.data.end));
    },
    onOpen: () => {
      void client
        .call("listLeases", LeaseListSchema, {
          query: { owner: "me", active: "false", limit: String(MAX_LEASE_LIST) },
          quiet: true,
        })
        .then(
          (list) => {
            const lease = list.leases.find((each) => each.id === leaseId);
            if (lease?.ended != null) onEnded(leaseEnded(leaseId, lease.ended));
          },
          () => {},
        );
    },
  });
}
