// Error responses (docs/spec.md, "Errors"; plan KTD17): every failure leaves the server as the shared error body
// `{"error": {"code", "message", "reason", "retryable", "hint", "details"}}`, with the HTTP status of its code.
// Documented in docs/features/api-technical.md.

import { BoardyardError, ErrorBodySchema, type ErrorCode } from "@boardyard/shared";
import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import type { AppEnv } from "../app.ts";
import { noRoute } from "../auth/scope.ts";
import type { Logger } from "../log.ts";

/** The message of a request whose required JSON body is missing or not sent as JSON. */
export const JSON_BODY_REQUIRED = "The request needs a JSON body, sent with content-type: application/json.";

/** The hint of a body that is missing, not JSON, or not sent as JSON: there is no field to name. */
export const JSON_BODY_HINT = "Send the body as JSON, with content-type: application/json.";

/** Hono's own HTTP errors (a malformed JSON body, an oversized one) by status, as shared error codes. */
const HTTP_CODES: Partial<Record<number, ErrorCode>> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  413: "payload_too_large",
  // The validator's answer to a body of another content type; requireJsonBody (route.ts) refuses it first.
  415: "invalid_request",
};

export function sendError(c: Context, error: BoardyardError): Response {
  // The Node adapter sends headers and status only when it refuses an upgrade.
  if (c.req.header("upgrade")?.toLowerCase() === "websocket") {
    c.header("X-Boardyard-Error", error.code);
    if (error.code === "lease_ended" && error.reason) c.header("X-Boardyard-Reason", error.reason);
  }
  return c.json(error.toBody(), (error.status ?? 500) as ContentfulStatusCode);
}

/** The hint of a form body Hono could not parse. */
export const FORM_BODY_HINT = "Send the body as multipart/form-data or application/x-www-form-urlencoded.";

/**
 * The shared error for a Hono HTTPException with a mapped status. Hono's validator throws 400 for a body it cannot
 * parse (`Malformed JSON in request body`, `Malformed FormData request.` and its variants) and 415 for a JSON route
 * sent another content type. None names a field, so `details` names the part (`json` or `form`) with no issues,
 * and the hint says how to send that part. Any other 400 keeps the table's hint and has no details.
 */
function fromHttpException(code: ErrorCode, error: HTTPException): BoardyardError {
  if (error.status === 415 || error.message.startsWith("Malformed JSON")) {
    const message = error.status === 415 ? JSON_BODY_REQUIRED : error.message;
    return new BoardyardError(code, { message, hint: JSON_BODY_HINT, details: { target: "json", issues: [] } });
  }
  if (error.message.startsWith("Malformed FormData")) {
    return new BoardyardError(code, {
      message: error.message,
      hint: FORM_BODY_HINT,
      details: { target: "form", issues: [] },
    });
  }
  return new BoardyardError(code, { message: error.message || undefined });
}

/**
 * The app's error handler. A BoardyardError keeps its code; a Hono HTTPException maps by status (500 for any other);
 * anything else is logged and answered `internal_error`, without its message, which may hold internals.
 */
export function errorHandler(logger: Logger): ErrorHandler<AppEnv> {
  return (error, c) => {
    if (error instanceof BoardyardError) return sendError(c, error);
    if (error instanceof HTTPException) {
      const code = HTTP_CODES[error.status];
      if (code !== undefined) return sendError(c, fromHttpException(code, error));
    }
    logger.error(`${c.req.method} ${c.req.path} failed`, error);
    return sendError(c, new BoardyardError("internal_error"));
  };
}

/** A path no route serves, outside the API (inside it, the scope check answers first). */
export const notFoundHandler: NotFoundHandler<AppEnv> = (c) => sendError(c, noRoute(c.req.method, c.req.path));

/** One problem of a request that failed validation, as `details.issues` lists it. */
export type ValidationIssue = { path: string[]; message: string };

/** The `invalid_request` error for a request part (`json`, `query`, `param`) that failed its schema. */
export function invalidRequest(target: string, error: z.ZodError): BoardyardError {
  const issues: ValidationIssue[] = error.issues.map((issue) => ({
    path: issue.path.map(String),
    message: issue.message,
  }));
  return new BoardyardError("invalid_request", {
    message: issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ` : "") + issue.message)
      .join(" "),
    details: { target, issues },
  });
}

/**
 * The validation hook of every route (`defaultHook` of the app): a request that fails its schema is answered
 * `invalid_request`, with each problem in `details.issues`.
 */
export function validationHook(
  result: { success: true } | { success: false; error: z.ZodError; target: string },
  c: Context,
): Response | undefined {
  if (result.success) return undefined;
  return sendError(c, invalidRequest(result.target, result.error));
}

/** The OpenAPI description of the error answer every route can give. */
export const ERROR_RESPONSE = {
  description: "Error: the code, its message, whether a retry may help, and a hint.",
  content: { "application/json": { schema: ErrorBodySchema } },
} as const;
