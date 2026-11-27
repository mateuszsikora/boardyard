// Exit codes of the `farm` CLI (docs/spec.md, "Client: CLI and MCP"; plan KTD17).
// Every error code in errors.ts maps to one of these, so `farm` exits the same way for the same failure
// whether the error came from the server or from the CLI itself.

export const EXIT_CODES = {
  /** The command did what it was asked. */
  ok: 0,
  /** Any failure that no other code covers: authentication, network, server errors, ownership. */
  error: 1,
  /** The command line or the request was malformed. */
  usage: 2,
  /** No present board can ever satisfy the selector. */
  no_matching_board: 3,
  /** Waiting in the queue ended without a lease. */
  queue_timeout: 4,
  /** The lease has ended; it can never be used again. */
  lease_ended: 5,
  /** The board, or an operation on it, failed or cannot be done. */
  board_error: 6,
  /** The client version is outside the range the server supports. */
  client_outdated: 7,
} as const;

export type ExitCodeName = keyof typeof EXIT_CODES;
export type ExitCode = (typeof EXIT_CODES)[ExitCodeName];
