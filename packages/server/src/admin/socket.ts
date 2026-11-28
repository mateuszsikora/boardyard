// The admin socket (plan KTD23): a Unix socket in the data directory, mode 0600, on which the server answers the
// owner routes of the app as the owner principal. `boardyard admin` talks to it, so its commands go through the
// running scheduler instead of writing rows the in-memory state would not see. Documented in
// docs/features/admin-cli-technical.md.

import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import { BoardyardError } from "@boardyard/shared";
import { getRequestListener } from "@hono/node-server";

/** Mode of the socket file: only the user the server runs as (root in the container) may connect. */
export const ADMIN_SOCKET_MODE = 0o600;

/** What the socket answers until `serve` is called: the server is still starting (migrations, recovery). */
export const STARTING_MESSAGE = "The server is still starting; try again in a moment.";

type Fetch = (request: Request) => Response | Promise<Response>;

export type AdminSocket = {
  readonly path: string;
  /** Starts answering with `fetch` (the app built with the admin principal). */
  serve(fetch: Fetch): void;
  close(): Promise<void>;
};

/**
 * Whether a server accepts connections on the socket at `path`. Only `ECONNREFUSED` (or the file vanishing) means
 * nobody listens; any other failure, such as `EACCES` on another user's socket, is thrown, so a live socket is
 * never taken for a stale one.
 */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
      else reject(new Error(`Cannot tell whether a server answers on ${path} (${error.code}): ${error.message}`));
    });
  });
}

/**
 * Removes a socket file left by a server that did not shut down cleanly. Refuses when a server still answers on
 * it (one server owns a data directory), or when the path is something other than a socket.
 */
export async function clearStaleSocket(path: string): Promise<void> {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isSocket()) {
    throw new Error(`${path} exists and is not a socket; move it away so the admin socket can be created there.`);
  }
  if (await answers(path)) {
    throw new Error(
      `Another boardyard server answers on ${path}; stop it first, since one server owns a data directory.`,
    );
  }
  try {
    unlinkSync(path);
  } catch (error) {
    // Another server starting at the same moment removed it first; its bind or ours then fails with EADDRINUSE.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Binds the admin socket at `path`, creating its directory when missing, after clearStaleSocket. `startServer`
 * calls it first, before the database is opened, so binding the socket is the server's claim on the data
 * directory: a second server fails here (refused by clearStaleSocket, or `EADDRINUSE` from the bind when both
 * start at once) before it touches anything. Until `serve` is called, every request is answered 503
 * `internal_error` with STARTING_MESSAGE.
 *
 * The file is created with mode 0600: the umask is narrowed while it is bound, which is safe because nothing else
 * runs yet at that point of the startup, and it is set again with chmod. `close` stops accepting, ends open
 * connections, and Node removes the file.
 */
export async function listenAdminSocket(path: string): Promise<AdminSocket> {
  mkdirSync(dirname(path), { recursive: true });
  await clearStaleSocket(path);
  const starting: Fetch = () => {
    const error = new BoardyardError("internal_error", { message: STARTING_MESSAGE, status: 503 });
    return Response.json(error.toBody(), { status: 503 });
  };
  let fetch: Fetch = starting;
  const server: Server = createServer(getRequestListener((request) => fetch(request)));
  const umask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) =>
        reject(
          error.code === "EADDRINUSE"
            ? new Error(
                `Another boardyard server answers on ${path}; stop it first, since one server owns a data directory.`,
              )
            : error,
        ),
      );
      server.listen(path, () => resolve());
    });
  } finally {
    process.umask(umask);
  }
  server.removeAllListeners("error");
  chmodSync(path, ADMIN_SOCKET_MODE);
  return {
    path,
    serve: (app) => {
      fetch = app;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
