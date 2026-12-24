// The error contract (docs/spec.md, "Errors"; plan KTD17): every error code the server or a client can
// produce, with its HTTP status, `by` exit code, retryable flag, default message, and hint.
// Adding a code means adding a full row here; test/errors.test.ts fails on an incomplete one.

import { z } from "zod";
import { EXIT_CODES, type ExitCode, type ExitCodeName } from "./exit-codes.ts";

export interface ErrorSpec {
  /** HTTP status the server answers with, or null for codes that only a client produces. */
  readonly status: number | null;
  /** Name of the `by` exit code in EXIT_CODES. */
  readonly exit: ExitCodeName;
  /**
   * True when sending the same request again later, unchanged, may succeed. A hint, not a promise: a client
   * resends on its own only what the registry's `resend` allows, and only a bounded number of times.
   */
  readonly retryable: boolean;
  /** Default `message`, used when the producer has nothing more specific. */
  readonly message: string;
  /** What the caller should do next. */
  readonly hint: string;
}

export const ERRORS = {
  invalid_request: {
    status: 400,
    exit: "usage",
    retryable: false,
    message: "The request is not valid.",
    hint: "Fix what the message names and send the request again.",
  },
  unauthorized: {
    status: 401,
    exit: "error",
    retryable: false,
    message: "Authentication is required.",
    hint: "Pass a token with --token, BOARDYARD_TOKEN, or ~/.config/boardyard/config.toml.",
  },
  forbidden: {
    status: 403,
    exit: "error",
    retryable: false,
    message: "This operation needs owner access.",
    hint: "Agent tokens cannot call owner operations; the farm owner can, from the web UI or with boardyard admin.",
  },
  not_found: {
    status: 404,
    exit: "error",
    retryable: false,
    message: "No such resource.",
    hint: "Check the ID: by leases (the MCP tool list_my_leases) lists your leases, and by boards (list_boards) the boards.",
  },
  lease_not_owned: {
    status: 403,
    exit: "error",
    retryable: false,
    message: "The lease belongs to another token.",
    hint: "Use the token that created the lease, or request a lease of your own.",
  },
  ticket_not_owned: {
    status: 403,
    exit: "error",
    retryable: false,
    message: "The ticket belongs to another token.",
    hint: "Use the token that created the ticket, or request a lease of your own.",
  },
  lease_ended: {
    status: 410,
    exit: "lease_ended",
    retryable: false,
    message: "The lease has ended.",
    hint: "A lease never comes back; request a new one. reason says why it ended.",
  },
  ticket_expired: {
    status: 410,
    exit: "queue_timeout",
    retryable: false,
    message: "The ticket expired because it got no heartbeat in time.",
    hint: "Request the lease again and heartbeat the new ticket before its heartbeatExpiresAt.",
  },
  ticket_cancelled: {
    status: 410,
    exit: "queue_timeout",
    retryable: false,
    message: "The ticket was cancelled.",
    hint: "It was deleted by its client, removed by the owner, or its token was revoked or expired; request again with a valid token if still needed.",
  },
  no_matching_board: {
    status: 409,
    exit: "no_matching_board",
    retryable: false,
    message: "No board matches the selector.",
    hint: "details lists the families, chips, tags, and interfaces of the boards that can be leased and the closest boards; relax the selector.",
  },
  long_lease_limit: {
    status: 409,
    exit: "error",
    retryable: true,
    message: "The limit on long leases for this chip is reached.",
    hint: "Request a normal lease, or try again when a long lease ends.",
  },
  lease_limit: {
    status: 429,
    exit: "error",
    retryable: true,
    message: "This token holds as many leases as it may.",
    hint: "Other sessions may share this token: release only leases you took, or try again when one ends.",
  },
  board_required: {
    status: 400,
    exit: "usage",
    retryable: false,
    message: "The lease holds several boards; name one with the board parameter.",
    hint: "Pass board=BOARD_ID (--board in the CLI); the lease's items list its boards.",
  },
  board_not_in_lease: {
    status: 400,
    exit: "usage",
    retryable: false,
    message: "The board is not part of this lease.",
    hint: "Pass the ID of one of the boards in the lease's items.",
  },
  capability_missing: {
    status: 409,
    exit: "board_error",
    retryable: false,
    message: "The board cannot do this.",
    hint: "Check the board's capabilities first; details.capability names the missing one.",
  },
  board_busy_operation: {
    status: 409,
    exit: "board_error",
    retryable: true,
    message: "Another operation is running, and a lease runs one operation at a time.",
    hint: "Run the operations of a lease one after another, or try again when the running one ends; to run them on several boards at the same time, lease each board separately.",
  },
  tunnel_in_use: {
    status: 409,
    exit: "board_error",
    retryable: true,
    message: "A tunnel to this board of the lease is already connected.",
    hint: "Only one local connection per board is allowed; close the other tunnel first.",
  },
  board_unavailable: {
    status: 409,
    exit: "board_error",
    retryable: true,
    message: "The board is not in a state that allows this.",
    hint: "Try again when the board's status changes; by boards (the MCP tool list_boards) shows it.",
  },
  payload_too_large: {
    status: 413,
    exit: "usage",
    retryable: false,
    message: "The upload is larger than the server accepts.",
    hint: "details.limit gives the limit in bytes; flash a smaller image.",
  },
  image_rejected: {
    status: 422,
    exit: "usage",
    retryable: false,
    message: "The image was rejected by the server's protection policy.",
    hint: "Images that burn eFuses or enable secure boot or flash encryption need a board with efuse_writable.",
  },
  flash_failed: {
    status: 502,
    exit: "board_error",
    retryable: true,
    message: "Flashing failed.",
    hint: "The lease is still active; message carries the flasher's error. Try again or reset the board.",
  },
  operation_failed: {
    status: 502,
    exit: "board_error",
    retryable: true,
    message: "The operation on the board failed.",
    hint: "The lease is still active; reason says how it failed (for example timeout). Try again.",
  },
  interrupted: {
    status: 503,
    exit: "board_error",
    retryable: true,
    message: "The operation was interrupted by a server restart.",
    hint: "The lease is still active; run the operation again.",
  },
  cursor_expired: {
    status: 410,
    exit: "error",
    retryable: false,
    message: "The cursor points at data that is no longer kept.",
    hint: "Read again without the cursor and continue from the cursor in the answer; a log read may give a timestamp instead.",
  },
  rate_limited: {
    status: 429,
    exit: "error",
    retryable: true,
    message: "Too many failed sign-in attempts from this address.",
    hint: "Wait a minute before signing in again; the Retry-After header says how many seconds.",
  },
  token_in_use: {
    status: 409,
    exit: "error",
    retryable: false,
    message: "The token still holds leases or queued tickets.",
    hint: "Release them first (details.leases and details.tickets list them), or sign out with force=true to end them.",
  },
  sign_in_failed: {
    status: 409,
    exit: "error",
    retryable: false,
    message: "The sign-in of by ended without a token.",
    hint: "Run by login again; reason says why: name_taken or expiry_passed (from the server), denied or expired (from by).",
  },
  client_outdated: {
    status: null,
    exit: "client_outdated",
    retryable: false,
    message: "The client version is outside the range this server supports.",
    hint: "Install a client version inside clients of GET /api/version: from min, inclusive, to below, exclusive.",
  },
  internal_error: {
    status: 500,
    exit: "error",
    retryable: true,
    message: "The server failed unexpectedly.",
    hint: "Try again; if it persists, the server log has the details.",
  },
  queue_timeout: {
    status: null,
    exit: "queue_timeout",
    retryable: true,
    message: "No board was granted before the wait ended.",
    hint: "Wait longer (--wait), or relax the selector.",
  },
  server_unreachable: {
    status: null,
    exit: "error",
    retryable: true,
    message: "The server could not be reached.",
    hint: "Check the server address in ~/.config/boardyard/config.toml (default boardyard.local) and the network.",
  },
  server_timeout: {
    status: null,
    exit: "error",
    retryable: true,
    message: "The server did not answer in time.",
    hint: "The server got the request and may still be carrying it out: see what it did (by log LEASE, the MCP tool read_serial) before sending it again.",
  },
  config_invalid: {
    status: null,
    exit: "error",
    retryable: false,
    message: "The configuration file cannot be used.",
    hint: "~/.config/boardyard/config.toml must be readable by its owner only (chmod 600) and hold server and token as TOML strings.",
  },
} as const satisfies Record<string, ErrorSpec>;

export type ErrorCode = keyof typeof ERRORS;

export const ERROR_CODES = Object.keys(ERRORS) as [ErrorCode, ...ErrorCode[]];

export const ErrorCodeSchema = z.enum(ERROR_CODES);

export function isErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(ERRORS, code);
}

/**
 * The error object of every non-2xx response. `code` is any string, so a client keeps working when a newer
 * server of the same major adds a code; the known codes are listed in the schema for the OpenAPI document.
 * A boardyard server always sends `retryable` and `hint`; they are optional here because the specification's
 * format is only `{code, message, reason}`, and a body in that format (from a proxy, or middleware written to the
 * specification) must still parse. `BoardyardError.fromBody` then fills them from ERRORS.
 */
export const ErrorDetailSchema = z
  .object({
    code: z.union([ErrorCodeSchema, z.string().min(1)]),
    message: z.string(),
    reason: z.string().optional().describe("Refines the code, e.g. the end reason for lease_ended."),
    retryable: z.boolean().optional().describe("Always sent by the server; filled from the code's row when missing."),
    hint: z.string().optional().describe("Always sent by the server; filled from the code's row when missing."),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ id: "ErrorDetail" });
export type ErrorDetail = z.infer<typeof ErrorDetailSchema>;

/** The error format of every non-2xx response: `{"error": {"code", "message", "reason", ...}}`. */
export const ErrorBodySchema = z
  .object({ error: ErrorDetailSchema })
  .meta({ id: "Error", description: "Error response body." });

export type ErrorBody = z.infer<typeof ErrorBodySchema>;

export function exitCodeFor(code: ErrorCode): ExitCode {
  return EXIT_CODES[ERRORS[code].exit];
}

/** Options of BoardyardError. Not named ErrorOptions, which is the ES2022 global of Error itself. */
export interface BoardyardErrorOptions {
  message?: string;
  reason?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

/**
 * An error carrying a code. The server throws it with a code from the table; a client rebuilds it from a
 * response body with `fromBody`, where `code` may be one this client does not know: it then exits 1
 * (`EXIT_CODES.error`), has the response's HTTP status or null, and keeps the body's `retryable` and `hint`.
 * A body without `retryable` or `hint` gets the table's for a known code, and `false` and `""` for an unknown one.
 */
export class BoardyardError extends Error {
  override readonly name = "BoardyardError";
  /** An `ErrorCode`, or a code from a newer server when built by `fromBody`. */
  readonly code: string;
  readonly reason: string | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly retryable: boolean;
  readonly hint: string;
  /** True when `code` is in this version's table. */
  readonly known: boolean;
  /** The HTTP status: the one the response carried when built by `fromBody`, else the table's (null if none). */
  readonly status: number | null;
  /** The `by` exit code: the table's, or 1 (`EXIT_CODES.error`) for a code this version does not know. */
  readonly exitCode: ExitCode;

  /** A code from the table; `retryable` and `hint` come from its row. */
  constructor(code: ErrorCode, options?: BoardyardErrorOptions);
  /** Any code, e.g. one read from a response body, with the `retryable` and `hint` that came with it, if any. */
  constructor(code: string, options: BoardyardErrorOptions & { retryable?: boolean; hint?: string; status?: number });
  constructor(
    code: string,
    options: BoardyardErrorOptions & { retryable?: boolean; hint?: string; status?: number } = {},
  ) {
    const spec = isErrorCode(code) ? ERRORS[code] : undefined;
    super(options.message ?? spec?.message ?? code, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.reason = options.reason;
    this.details = options.details;
    this.retryable = options.retryable ?? spec?.retryable ?? false;
    this.hint = options.hint ?? spec?.hint ?? "";
    this.known = spec !== undefined;
    this.status = options.status ?? spec?.status ?? null;
    this.exitCode = spec === undefined ? EXIT_CODES.error : EXIT_CODES[spec.exit];
  }

  toBody(): ErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.reason === undefined ? {} : { reason: this.reason }),
        retryable: this.retryable,
        hint: this.hint,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }

  /** Rebuilds an error from a response body; `status` is the HTTP status of that response, when known. */
  static fromBody(body: ErrorBody, status?: number): BoardyardError {
    const { code, message, reason, details, retryable, hint } = body.error;
    return new BoardyardError(code, {
      message,
      reason,
      details,
      ...(retryable === undefined ? {} : { retryable }),
      ...(hint === undefined ? {} : { hint }),
      ...(status === undefined ? {} : { status }),
    });
  }
}

/** Builds a response body for a code, filling `retryable` and `hint` from the table. */
export function errorBody(code: ErrorCode, options: Omit<BoardyardErrorOptions, "cause"> = {}): ErrorBody {
  return new BoardyardError(code, options).toBody();
}
