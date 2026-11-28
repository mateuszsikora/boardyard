// The server's log: plain lines on stdout and stderr, which `docker logs` shows. Injected, so tests read what the
// server logged. Documented in docs/features/server-technical.md.

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

/** `info` to stdout; `warn` and `error` to stderr, `error` with the error's stack when there is one. */
export const consoleLogger: Logger = {
  info: (message) => console.log(message),
  warn: (message) => console.error(`WARNING: ${message}`),
  error: (message, error) => {
    if (error === undefined) console.error(`ERROR: ${message}`);
    else console.error(`ERROR: ${message}`, error);
  },
};
