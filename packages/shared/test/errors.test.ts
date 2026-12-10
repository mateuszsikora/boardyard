import { describe, expect, it } from "vitest";
import {
  BoardyardError,
  ERROR_CODES,
  ERRORS,
  ErrorBodySchema,
  EXIT_CODES,
  errorBody,
  exitCodeFor,
} from "../src/index.ts";

describe("error table", () => {
  it.each(ERROR_CODES)("%s has an exit code, a retryable flag, a message, and a hint", (code) => {
    const spec: Record<string, unknown> = ERRORS[code];
    expect(Object.keys(spec).sort()).toEqual(["exit", "hint", "message", "retryable", "status"]);
    expect(Object.keys(EXIT_CODES)).toContain(spec.exit);
    expect(typeof spec.retryable).toBe("boolean");
    expect(spec.message).toMatch(/\S/);
    expect(spec.hint).toMatch(/\S/);
    expect(spec.status === null || (Number.isInteger(spec.status) && (spec.status as number) >= 400)).toBe(true);
  });

  it("uses snake_case codes", () => {
    for (const code of ERROR_CODES) expect(code).toMatch(/^[a-z]+(_[a-z]+)*$/);
  });

  it("maps codes to the spec's exit codes", () => {
    expect(exitCodeFor("client_outdated")).toBe(7);
    expect(exitCodeFor("no_matching_board")).toBe(3);
    expect(exitCodeFor("queue_timeout")).toBe(4);
    expect(exitCodeFor("lease_ended")).toBe(5);
    expect(exitCodeFor("flash_failed")).toBe(6);
    expect(exitCodeFor("invalid_request")).toBe(2);
  });

  it("gives the sign-in and sign-out refusals exit 1 and HTTP 409, not a usage error", () => {
    for (const code of ["token_in_use", "sign_in_failed"] as const) {
      expect(exitCodeFor(code)).toBe(EXIT_CODES.error);
      expect(ERRORS[code].status).toBe(409);
      expect(ERRORS[code].retryable).toBe(false);
    }
  });

  it("contains the codes of the spec and of plan KTD17", () => {
    const required = [
      "unauthorized",
      "no_matching_board",
      "lease_ended",
      "lease_not_owned",
      "capability_missing",
      "board_busy_operation",
      "flash_failed",
      "long_lease_limit",
      "interrupted",
      "lease_limit",
      "client_outdated",
      "ticket_expired",
      "image_rejected",
    ];
    expect(ERROR_CODES).toEqual(expect.arrayContaining(required));
    expect(ERRORS.board_busy_operation.status).toBe(409);
    expect(ERRORS.image_rejected.retryable).toBe(false);
    expect(ERRORS.lease_ended.retryable).toBe(false);
    // Sending the same request again never succeeds; the hint says what to send instead.
    expect(ERRORS.ticket_expired.retryable).toBe(false);
    expect(ERRORS.cursor_expired.retryable).toBe(false);
    // Events take only an event ID as since, so the hint must not send a timestamp to them.
    expect(ERRORS.cursor_expired.hint).toContain("a log read may give a timestamp");
    // Clients compare their version with GET /api/version themselves; the server never answers with this code.
    expect(ERRORS.client_outdated.status).toBeNull();
    // ticketTtl is in no response; heartbeatExpiresAt is.
    expect(ERRORS.ticket_expired.hint).toContain("heartbeatExpiresAt");
  });

  it("keeps the exit code table to distinct numbers", () => {
    const values = Object.values(EXIT_CODES);
    expect(new Set(values).size).toBe(values.length);
    expect(EXIT_CODES.ok).toBe(0);
    expect(EXIT_CODES.usage).toBe(2);
  });
});

describe("error bodies", () => {
  it("fills retryable and hint from the table", () => {
    const body = errorBody("lease_ended", { reason: "expired_idle" });
    expect(ErrorBodySchema.parse(body)).toEqual({
      error: {
        code: "lease_ended",
        message: ERRORS.lease_ended.message,
        reason: "expired_idle",
        retryable: false,
        hint: ERRORS.lease_ended.hint,
      },
    });
  });

  it("round-trips through BoardyardError", () => {
    const error = new BoardyardError("capability_missing", {
      message: "c6-a1b2c3 cannot power off: its slot has no power control.",
      details: { capability: "power" },
    });
    expect(error.status).toBe(409);
    expect(error.exitCode).toBe(6);
    expect(error.retryable).toBe(false);
    const rebuilt = BoardyardError.fromBody(ErrorBodySchema.parse(error.toBody()));
    expect(rebuilt).toBeInstanceOf(BoardyardError);
    expect(rebuilt.code).toBe("capability_missing");
    expect(rebuilt.message).toBe(error.message);
    expect(rebuilt.details).toEqual({ capability: "power" });
  });

  it("accepts a code from a newer server and keeps the body's retryable and hint", () => {
    const body = ErrorBodySchema.parse({
      error: { code: "board_quarantined", message: "Quarantined.", retryable: true, hint: "Wait.", extra: 1 },
    });
    const error = BoardyardError.fromBody(body);
    expect(error.code).toBe("board_quarantined");
    expect(error.known).toBe(false);
    expect(error.exitCode).toBe(EXIT_CODES.error);
    expect(error.status).toBeNull();
    expect(error.retryable).toBe(true);
    expect(error.hint).toBe("Wait.");
    expect(error.toBody()).toEqual({
      error: { code: "board_quarantined", message: "Quarantined.", retryable: true, hint: "Wait." },
    });
  });

  it("keeps the cause on the error but out of the body", () => {
    const cause = new Error("esptool exited 2");
    const error = new BoardyardError("flash_failed", { cause });
    expect(error.cause).toBe(cause);
    expect(error.toBody().error).not.toHaveProperty("cause");
  });

  it("keeps the HTTP status of the response it was rebuilt from", () => {
    const body = errorBody("internal_error");
    expect(BoardyardError.fromBody(body).status).toBe(500);
    expect(BoardyardError.fromBody(body, 502).status).toBe(502);
    const error = new BoardyardError("lease_ended", { reason: "released" });
    expect([error.known, error.status, error.exitCode]).toEqual([true, 410, 5]);
  });

  it("still requires the fields of the specification's error format", () => {
    expect(ErrorBodySchema.safeParse({ error: { code: "", message: "", retryable: false, hint: "" } }).success).toBe(
      false,
    );
    expect(ErrorBodySchema.safeParse({ error: { code: "lease_ended" } }).success).toBe(false);
    expect(ErrorBodySchema.safeParse({ error: { message: "x" } }).success).toBe(false);
  });

  it("parses a body in the specification's format and fills retryable and hint from the table", () => {
    const body = ErrorBodySchema.parse({ error: { code: "unauthorized", message: "No token." } });
    const error = BoardyardError.fromBody(body, 401);
    expect([error.known, error.retryable, error.hint, error.status]).toEqual([
      true,
      ERRORS.unauthorized.retryable,
      ERRORS.unauthorized.hint,
      401,
    ]);
    const unknown = BoardyardError.fromBody(
      ErrorBodySchema.parse({ error: { code: "board_quarantined", message: "Q." } }),
    );
    expect([unknown.known, unknown.retryable, unknown.hint, unknown.exitCode]).toEqual([
      false,
      false,
      "",
      EXIT_CODES.error,
    ]);
  });
});
