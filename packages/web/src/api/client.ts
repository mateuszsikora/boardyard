// The web UI's HTTP client (plan U24; docs/features/web-ui-technical.md): same-origin `fetch` calls to the server's
// API with the owner's session cookie, answers parsed with the schemas of @boardyard/shared, and errors rebuilt as
// BoardyardError from the shared error format. The browser adds the `Origin` header the server's CSRF check needs to
// every mutation on its own.

import {
  type Account,
  API_BASE_PATH,
  AUTH_BASE_PATH,
  type BackupPreview,
  BackupPreviewSchema,
  type Board,
  type BoardDetail,
  BoardDetailSchema,
  type BoardList,
  BoardListSchema,
  BoardSchema,
  type BoardSettings,
  BoardSettingsSchema,
  type BoardSettingsUpdate,
  BoardyardError,
  type CleanMode,
  type DeviceAuthApproveRequest,
  type DeviceAuthRequest,
  DeviceAuthRequestSchema,
  ErrorBodySchema,
  type FirstRunRequest,
  FirstRunResponseSchema,
  type FirstRunRestoreResult,
  FirstRunRestoreResultSchema,
  type FirstRunStatus,
  FirstRunStatusSchema,
  type FlashTestResult,
  FlashTestResultSchema,
  type HostSettingsUpdate,
  type HostStatus,
  HostStatusSchema,
  type IdentifyRequest,
  type IdentifyResult,
  IdentifyResultSchema,
  type Lease,
  type LeaseList,
  LeaseListSchema,
  type LeaseRequestResult,
  LeaseRequestResultSchema,
  LeaseSchema,
  type LeaseSettings,
  LeaseSettingsSchema,
  type LeaseSettingsUpdate,
  type LeaseSummary,
  LeaseSummarySchema,
  LogLimitsSchema,
  type LogRead,
  LogReadSchema,
  LogUsageSchema,
  type Notification,
  type NotificationList,
  NotificationListSchema,
  NotificationSchema,
  type NotificationsRead,
  NotificationsReadSchema,
  type Slot,
  type SlotList,
  SlotListSchema,
  SlotSchema,
  type Ticket,
  type TicketList,
  TicketListSchema,
  TicketSchema,
  type TokenCreated,
  TokenCreatedSchema,
  type TokenCreateRequest,
  type TokenList,
  TokenListSchema,
  type TokenRevoked,
  TokenRevokedSchema,
} from "@boardyard/shared";
import { z } from "zod";

/** What every call may pass: a signal that aborts it (TanStack Query passes one to cancel a query). */
export type CallOptions = { signal?: AbortSignal };

/**
 * The error of an answer the server sent outside the error format, or of a request that never reached it: a
 * BoardyardError with `internal_error` or `server_unreachable`, so the UI shows every failure the same way.
 */
function unexpected(status: number | null, text: string): BoardyardError {
  if (status === null) {
    return new BoardyardError("server_unreachable", {
      message: "The boardyard server did not answer.",
      hint: "Check that the server is running and this computer can reach it, then try again.",
    });
  }
  const shown = text.slice(0, 200).trimEnd().replace(/\.$/, "");
  return new BoardyardError("internal_error", {
    message: `The server answered ${status} without an error description${shown === "" ? "" : `: ${shown}`}.`,
    status,
  });
}

/**
 * Calls `method path` with an optional JSON body and returns the parsed answer. Throws a BoardyardError for a
 * non-2xx answer (from the shared error format, with the answer's status), for an answer `schema` rejects, and for
 * a request that fails before the server answers.
 */
export async function request<T>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  schema: z.ZodType<T>,
  options: CallOptions & { body?: unknown } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        accept: "application/json",
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw unexpected(null, "");
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    // Not JSON: an error answer is reported by its status below.
  }
  if (!response.ok) {
    const parsed = ErrorBodySchema.safeParse(body);
    throw parsed.success ? BoardyardError.fromBody(parsed.data, response.status) : unexpected(response.status, text);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = (parsed.error.issues[0]?.message ?? "invalid").replace(/\.$/, "");
    throw new BoardyardError("internal_error", {
      message: `The answer to ${method} ${path} does not have the expected form: ${issue}.`,
      hint: "The web UI and the server may be of different versions; reload the page.",
      status: response.status,
    });
  }
  return parsed.data;
}

/** True for the error of a request that needs the owner to sign in (no session, or one that ended). */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof BoardyardError && error.code === "unauthorized";
}

/** The owner's session as `GET /api/v1/auth/get-session` returns it (Better Auth's answer without its token). */
export const SessionSchema = z.object({
  user: z.object({ id: z.string(), email: z.string(), name: z.string() }),
  session: z.object({ expiresAt: z.string() }),
});
export type Session = z.infer<typeof SessionSchema>;

/**
 * The backup file as far as the UI reads it: the rest is kept as the server sent it (a loose object), so the saved
 * file is the server's own, whatever its schema version.
 */
const BackupFileSchema = z.looseObject({ format: z.string(), exportedAt: z.string() });
export type BackupFile = z.infer<typeof BackupFileSchema>;

/** The answer of sign-in: Better Auth's, of which the UI reads only the user. */
const SignInResultSchema = z.object({ user: z.object({ id: z.string(), email: z.string(), name: z.string() }) });

export const api = {
  /** The owner's session, or null when the browser is not signed in. */
  async session(options: CallOptions = {}): Promise<Session | null> {
    try {
      return await request("GET", `${AUTH_BASE_PATH}/get-session`, SessionSchema.nullable(), options);
    } catch (error) {
      if (isUnauthorized(error)) return null;
      throw error;
    }
  },

  firstRun(options: CallOptions = {}): Promise<FirstRunStatus> {
    return request("GET", `${API_BASE_PATH}/first-run`, FirstRunStatusSchema, options);
  },

  /** Creates the owner account; the answer's cookie signs the browser in. */
  async completeFirstRun(body: FirstRunRequest): Promise<Account> {
    return (await request("POST", `${API_BASE_PATH}/first-run`, FirstRunResponseSchema, { body })).user;
  },

  /** What restoring `backup` in place of the first run would write; writes nothing. */
  previewFirstRunRestore(backup: unknown): Promise<BackupPreview> {
    return request("POST", `${API_BASE_PATH}/first-run/restore/preview`, BackupPreviewSchema, { body: backup });
  },

  /** Restores `backup` on an empty install, its owner account included; the browser is not signed in. */
  restoreFirstRun(backup: unknown): Promise<FirstRunRestoreResult> {
    return request("POST", `${API_BASE_PATH}/first-run/restore`, FirstRunRestoreResultSchema, { body: backup });
  },

  async signIn(body: { email: string; password: string }): Promise<Account> {
    return (await request("POST", `${AUTH_BASE_PATH}/sign-in/email`, SignInResultSchema, { body })).user;
  },

  async signOut(): Promise<void> {
    await request("POST", `${AUTH_BASE_PATH}/sign-out`, z.unknown(), { body: {} });
  },

  boards(options: CallOptions = {}): Promise<BoardList> {
    return request("GET", `${API_BASE_PATH}/boards`, BoardListSchema, options);
  },

  board(id: string, options: CallOptions = {}): Promise<BoardDetail> {
    return request("GET", `${API_BASE_PATH}/boards/${encodeURIComponent(id)}`, BoardDetailSchema, options);
  },

  slots(options: CallOptions = {}): Promise<SlotList> {
    return request("GET", `${API_BASE_PATH}/slots`, SlotListSchema, options);
  },

  /** Tests the slot's power again; the answer is the slot back at `unverified`, `slot.power` brings the verdict. */
  verifySlotPower(slotId: string): Promise<Slot> {
    return request("POST", `${API_BASE_PATH}/slots/${encodeURIComponent(slotId)}/power/verify`, SlotSchema);
  },

  /** Every owner's leases, the newest `limit`, oldest first (`GET /leases?owner=all`). */
  leases(limit: number, options: CallOptions = {}): Promise<LeaseList> {
    return request("GET", `${API_BASE_PATH}/leases?owner=all&limit=${limit}`, LeaseListSchema, options);
  },

  forceRelease(leaseId: string): Promise<LeaseSummary> {
    return request("POST", `${API_BASE_PATH}/leases/${encodeURIComponent(leaseId)}/force-release`, LeaseSummarySchema);
  },

  /** One page of a lease's session log for one board, as lines, from `since` (the start when absent). */
  sessionLog(leaseId: string, boardId: string, since?: string, options: CallOptions = {}): Promise<LogRead> {
    const query = new URLSearchParams({ board: boardId, format: "lines", limit: String(LOG_PAGE_BYTES) });
    if (since !== undefined) query.set("since", since);
    return request(
      "GET",
      `${API_BASE_PATH}/leases/${encodeURIComponent(leaseId)}/session-log?${query}`,
      LogReadSchema,
      options,
    );
  },

  /** Every owner's waiting tickets, first in line first (`GET /tickets?owner=all`). */
  tickets(options: CallOptions = {}): Promise<TicketList> {
    return request("GET", `${API_BASE_PATH}/tickets?owner=all`, TicketListSchema, options);
  },

  removeTicket(ticketId: string): Promise<Ticket> {
    return request("POST", `${API_BASE_PATH}/tickets/${encodeURIComponent(ticketId)}/remove`, TicketSchema);
  },

  tokens(options: CallOptions = {}): Promise<TokenList> {
    return request("GET", `${API_BASE_PATH}/tokens`, TokenListSchema, options);
  },

  createToken(body: TokenCreateRequest): Promise<TokenCreated> {
    return request("POST", `${API_BASE_PATH}/tokens`, TokenCreatedSchema, { body });
  },

  revokeToken(tokenId: string): Promise<TokenRevoked> {
    return request("DELETE", `${API_BASE_PATH}/tokens/${encodeURIComponent(tokenId)}`, TokenRevokedSchema);
  },

  lookupDeviceAuth(userCode: string): Promise<DeviceAuthRequest> {
    return request("POST", `${API_BASE_PATH}/device-auth/lookup`, DeviceAuthRequestSchema, { body: { userCode } });
  },

  approveDeviceAuth(body: DeviceAuthApproveRequest): Promise<DeviceAuthRequest> {
    return request("POST", `${API_BASE_PATH}/device-auth/approve`, DeviceAuthRequestSchema, { body });
  },

  denyDeviceAuth(userCode: string): Promise<DeviceAuthRequest> {
    return request("POST", `${API_BASE_PATH}/device-auth/deny`, DeviceAuthRequestSchema, { body: { userCode } });
  },

  settings(options: CallOptions = {}): Promise<LeaseSettings> {
    return request("GET", `${API_BASE_PATH}/settings`, LeaseSettingsSchema, options);
  },

  updateSettings(body: LeaseSettingsUpdate): Promise<LeaseSettings> {
    return request("PATCH", `${API_BASE_PATH}/settings`, LeaseSettingsSchema, { body });
  },

  logUsage(options: CallOptions = {}) {
    return request("GET", `${API_BASE_PATH}/settings/logs`, LogUsageSchema, options);
  },

  updateLogLimits(body: { maxAgeDays?: number; maxBytes?: number; longLeaseMaxBytes?: number }) {
    return request("PATCH", `${API_BASE_PATH}/settings/logs`, LogLimitsSchema, { body });
  },

  /** The newest `limit` notifications, with the total kept and the unread count. */
  notifications(limit: number, options: CallOptions = {}): Promise<NotificationList> {
    return request("GET", `${API_BASE_PATH}/notifications?limit=${limit}`, NotificationListSchema, options);
  },

  readNotification(id: string): Promise<Notification> {
    return request("POST", `${API_BASE_PATH}/notifications/${encodeURIComponent(id)}/read`, NotificationSchema);
  },

  readAllNotifications(): Promise<NotificationsRead> {
    return request("POST", `${API_BASE_PATH}/notifications/read-all`, NotificationsReadSchema);
  },

  hostSettings(options: CallOptions = {}): Promise<HostStatus> {
    return request("GET", `${API_BASE_PATH}/settings/host`, HostStatusSchema, options);
  },

  updateHostSettings(body: HostSettingsUpdate): Promise<HostStatus> {
    return request("PATCH", `${API_BASE_PATH}/settings/host`, HostStatusSchema, { body });
  },

  /** The backup file as the server wrote it, unchanged, so the browser saves exactly that. */
  exportBackup(options: CallOptions = {}): Promise<BackupFile> {
    return request("GET", `${API_BASE_PATH}/backup`, BackupFileSchema, options);
  },

  /** What importing `backup` into this farm would change; writes nothing. */
  previewBackupImport(backup: unknown): Promise<BackupPreview> {
    return request("POST", `${API_BASE_PATH}/backup/preview`, BackupPreviewSchema, { body: backup });
  },

  /** Merges `backup` into this farm; the account and active leases stay as they are. */
  importBackup(backup: unknown): Promise<BackupPreview> {
    return request("POST", `${API_BASE_PATH}/backup/import`, BackupPreviewSchema, { body: backup });
  },

  /** An owner board action without a body: `retry`, `rebaseline`, `enable` or `disable`. */
  boardAction(id: string, action: "retry" | "rebaseline" | "enable" | "disable"): Promise<Board> {
    return request("POST", `${API_BASE_PATH}/boards/${encodeURIComponent(id)}/${action}`, BoardSchema);
  },

  /** A cleanup by hand in `mode`, or the board's cleanup setting without one; answers the board, cleaning. */
  cleanBoard(id: string, mode?: CleanMode): Promise<Board> {
    return request("POST", `${API_BASE_PATH}/boards/${encodeURIComponent(id)}/clean`, BoardSchema, {
      body: mode === undefined ? {} : { mode },
    });
  },

  /** The deep flash test; resolves when it has ended. */
  flashTest(id: string): Promise<FlashTestResult> {
    return request("POST", `${API_BASE_PATH}/boards/${encodeURIComponent(id)}/flash-test`, FlashTestResultSchema);
  },

  boardSettings(id: string, options: CallOptions = {}): Promise<BoardSettings> {
    return request("GET", `${API_BASE_PATH}/boards/${encodeURIComponent(id)}/settings`, BoardSettingsSchema, options);
  },

  updateBoardSettings(id: string, body: BoardSettingsUpdate): Promise<BoardSettings> {
    return request("PATCH", `${API_BASE_PATH}/boards/${encodeURIComponent(id)}/settings`, BoardSettingsSchema, {
      body,
    });
  },

  /** The owner's manual hold on a board; `forceRelease` ends an agent's lease on it first. */
  holdBoard(id: string, body: { note?: string; forceRelease?: boolean }): Promise<Lease> {
    return request("POST", `${API_BASE_PATH}/boards/${encodeURIComponent(id)}/hold`, LeaseSchema, { body });
  },

  /** Releases a lease of the owner's, such as a manual hold (`DELETE /leases/:id`). */
  releaseLease(leaseId: string): Promise<Lease> {
    return request("DELETE", `${API_BASE_PATH}/leases/${encodeURIComponent(leaseId)}`, LeaseSchema);
  },

  /** An ordinary lease request of the owner for one board: a lease at once, or a ticket in the queue (FIFO). */
  requestBoard(boardId: string): Promise<LeaseRequestResult> {
    return request("POST", `${API_BASE_PATH}/leases`, LeaseRequestResultSchema, {
      body: { selector: { boardId } },
    });
  },

  identify(id: string, body: IdentifyRequest): Promise<IdentifyResult> {
    return request("POST", `${API_BASE_PATH}/boards/${encodeURIComponent(id)}/identify`, IdentifyResultSchema, {
      body,
    });
  },
};

/** How many bytes of log data one page of a log download asks for: the route's maximum. */
export const LOG_PAGE_BYTES = 1_048_576;
