// @boardyard/shared: the wire contract shared by the server, the `by` CLI and MCP server, and the web UI
// (plan KTD1). Documented in docs/features/api-technical.md.

export * from "./errors.ts";
export * from "./exit-codes.ts";
export * from "./operations.ts";
export * from "./schemas/auth.ts";
export * from "./schemas/backup.ts";
export * from "./schemas/board.ts";
export * from "./schemas/common.ts";
export * from "./schemas/device-auth.ts";
export * from "./schemas/event.ts";
export * from "./schemas/farm.ts";
export * from "./schemas/lease.ts";
export * from "./schemas/log.ts";
export * from "./schemas/notification.ts";
export * from "./schemas/power.ts";
export * from "./schemas/preview.ts";
export * from "./schemas/selector.ts";
export * from "./schemas/ticket.ts";
export * from "./schemas/token.ts";
export * from "./schemas/version.ts";
