// `boardyard admin` (plan KTD23): owner commands sent to the running server over the admin socket, so they go
// through the scheduler. Documented in docs/features/admin-cli-user.md and docs/features/admin-cli-technical.md.

import { request } from "node:http";
import { join } from "node:path";
import {
  API_BASE_PATH,
  BoardyardError,
  ErrorBodySchema,
  EXIT_CODES,
  type FarmStatus,
  FarmStatusSchema,
  getOperation,
  isDoneAnswer,
  type LeaseSettings,
  LeaseSettingsSchema,
  type LeaseSummary,
  LeaseSummarySchema,
  SimBoardDefinitionSchema,
} from "@boardyard/shared";
import type { z } from "zod";

import { ADMIN_SOCKET_FILE, dataDirFrom } from "../config.ts";

export type AdminIo = {
  env: Readonly<Record<string, string | undefined>>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
};

export const ADMIN_USAGE = `Usage: boardyard admin <command> [--json]

Commands, sent to the running server over <data dir>/admin.sock:
  sim list                       List simulated board definitions.
  sim add <chip> <mac> <image>   Define a simulated board with a file from sim-images/.
  sim remove <board id>          Remove an unused definition.
  status                         Active leases (normal, long, hold) and waiting tickets.
  lease release <lease id>       End a lease as the owner (reason revoked_by_user).
  settings                       Show the lease settings.
  settings set <name> <value>    Change one: maxDuration, ticketTtl (seconds), leaseLimitPerToken.

Options:
  --json                         Print the server's JSON answer instead of text, errors included (on stdout).

The data directory is BOARDYARD_DATA_DIR (default /data).
`;

const SETTING_NAMES = ["maxDuration", "ticketTtl", "leaseLimitPerToken"] as const;

/**
 * A failure of the admin client itself, with the code of the shared table that fits it (`invalid_request` for a
 * usage error, `server_unreachable`, `internal_error`), so its exit code and its `--json` body follow the table.
 * Printed without the code, which only server errors show.
 */
class AdminError extends BoardyardError {
  constructor(
    code: "invalid_request" | "server_unreachable" | "internal_error",
    message: string,
    hint?: string,
    options: { retryable?: boolean } = {},
  ) {
    super(code as string, { message, ...(hint === undefined ? { hint: "" } : { hint }), ...options });
  }
}

const usage = (message: string) =>
  new AdminError("invalid_request", message, "boardyard admin --help lists the commands.");

/**
 * Sends one request to the admin socket and returns the parsed answer. A non-2xx answer throws the server's
 * BoardyardError; a socket nobody answers on, or an answer that does not parse, throws an AdminError.
 */
export function adminRequest<S extends z.ZodType>(
  socketPath: string,
  method: string,
  path: string,
  schema: S,
  body?: unknown,
): Promise<z.infer<S>> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: payload === undefined ? {} : { "content-type": "application/json" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            reject(
              new AdminError("internal_error", `The server answered ${res.statusCode} with a body that is not JSON.`),
            );
            return;
          }
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            const error = ErrorBodySchema.safeParse(parsed);
            reject(
              error.success
                ? BoardyardError.fromBody(error.data, status)
                : new AdminError("internal_error", `The server answered ${status} without an error body.`),
            );
            return;
          }
          const result = schema.safeParse(parsed);
          if (result.success) resolve(result.data);
          else reject(new AdminError("internal_error", `The server's answer to ${method} ${path} did not parse.`));
        });
      },
    );
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
        reject(
          new AdminError(
            "server_unreachable",
            `No boardyard server answers on ${socketPath} (${error.code}).`,
            "Admin commands go through the running server; start it, and check BOARDYARD_DATA_DIR.",
          ),
        );
      } else if (error.code === "EACCES") {
        reject(
          new AdminError(
            "server_unreachable",
            `Permission denied on ${socketPath}.`,
            "Run boardyard admin as the user the server runs as (root in the container).",
            // Unlike a server that is down, running the same command again as the same user never helps.
            { retryable: false },
          ),
        );
      } else reject(error);
    });
    req.end(payload);
  });
}

function ends(lease: LeaseSummary): string {
  if (lease.mode === "hold") return "never";
  if (lease.mode === "long") return `until ${lease.until ?? "?"}`;
  const deadlines = [
    lease.idleExpiresAt === null ? null : `idle ${lease.idleExpiresAt}`,
    lease.hardExpiresAt === null ? null : `max ${lease.hardExpiresAt}`,
  ].filter((each) => each !== null);
  return deadlines.length === 0 ? "-" : deadlines.join(", ");
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((row) => row[i]?.length ?? 0))) ?? [];
  return rows
    .map((row) =>
      row
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function formatStatus(status: FarmStatus): string {
  const count = (mode: LeaseSummary["mode"]) => status.leases.filter((lease) => lease.mode === mode).length;
  const summary =
    `boardyard ${status.server}: ${plural(status.leases.length, "active lease", "active leases")} ` +
    `(${count("normal")} normal, ${count("long")} long, ${count("hold")} hold), ` +
    `${plural(status.queuedTickets, "ticket", "tickets")} waiting.`;
  if (status.leases.length === 0) return `${summary}\n`;
  const rows = [
    ["LEASE", "MODE", "STATE", "OWNER", "BOARDS", "SINCE", "ENDS"],
    ...status.leases.map((lease) => [
      lease.id,
      lease.mode,
      lease.state,
      `${lease.owner.kind} ${lease.owner.name}`,
      lease.boards.join(","),
      lease.createdAt,
      ends(lease),
    ]),
  ];
  return `${summary}\n\n${table(rows)}\n`;
}

export function formatSettings(settings: LeaseSettings): string {
  return `${table(SETTING_NAMES.map((name) => [name, String(settings[name])]))}\n`;
}

function parseArgs(args: readonly string[]): { words: string[] } {
  const words: string[] = [];
  for (const arg of args) {
    if (arg === "--json") continue;
    if (arg.startsWith("-")) throw usage(`Unknown option ${arg}.`);
    words.push(arg);
  }
  return { words };
}

/** Runs `boardyard admin <args>`; resolves to the exit code. */
export async function runAdmin(args: readonly string[], io: AdminIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
    io.stdout(ADMIN_USAGE);
    return EXIT_CODES.ok;
  }
  if (args.length === 0) {
    io.stderr(ADMIN_USAGE);
    return EXIT_CODES.usage;
  }
  const socket = join(dataDirFrom(io.env), ADMIN_SOCKET_FILE);
  // Known before parsing, so a usage error is printed as JSON too.
  const json = args.includes("--json");
  const print = (value: unknown, text: string) => io.stdout(json ? `${JSON.stringify(value, null, 2)}\n` : text);
  try {
    const { words } = parseArgs(args);
    const [command, ...rest] = words;
    if (command === "sim" && rest[0] === "list" && rest.length === 1) {
      const rows = await adminRequest(
        socket,
        "GET",
        getOperation("listSimBoards").path,
        SimBoardDefinitionSchema.array(),
      );
      print(
        rows,
        `${table([["BOARD", "CHIP", "MAC", "IMAGE"], ...rows.map((row) => [row.id, row.chip, row.mac, row.image])])}\n`,
      );
    } else if (command === "sim" && rest[0] === "add" && rest.length === 4) {
      const [, chip, mac, image] = rest;
      const row = await adminRequest(socket, "POST", getOperation("defineSimBoard").path, SimBoardDefinitionSchema, {
        chip,
        mac,
        image,
      });
      print(row, `Defined ${row.id}.\n`);
    } else if (command === "sim" && rest[0] === "remove" && rest.length === 2) {
      const row = await adminRequest(
        socket,
        "DELETE",
        getOperation("removeSimBoard").path.replace(":id", encodeURIComponent(rest[1] as string)),
        SimBoardDefinitionSchema,
      );
      print(row, `Removed ${row.id}.\n`);
    } else if (command === "status" && rest.length === 0) {
      const status = await adminRequest(socket, "GET", `${API_BASE_PATH}/status`, FarmStatusSchema);
      print(status, formatStatus(status));
    } else if (command === "lease" && rest[0] === "release" && rest.length === 2) {
      const id = rest[1] as string;
      const path = `${API_BASE_PATH}/leases/${encodeURIComponent(id)}/force-release`;
      try {
        const lease = await adminRequest(socket, "POST", path, LeaseSummarySchema);
        print(lease, `Lease ${lease.id} ended (revoked_by_user); cleanup starts on ${lease.boards.join(", ")}.\n`);
      } catch (error) {
        // The registry's doneAnswer: the owner had already ended this lease, so the command's goal holds.
        if (!(error instanceof BoardyardError) || !isDoneAnswer(getOperation("forceReleaseLease"), error)) throw error;
        print(
          { id, alreadyEnded: true, ended: { reason: "revoked_by_user" } },
          `Lease ${id} had already been ended by the owner (revoked_by_user).\n`,
        );
      }
    } else if (command === "settings" && rest.length === 0) {
      const settings = await adminRequest(socket, "GET", `${API_BASE_PATH}/settings`, LeaseSettingsSchema);
      print(settings, formatSettings(settings));
    } else if (command === "settings" && rest[0] === "set" && rest.length === 3) {
      const [, name, value] = rest as [string, string, string];
      if (!(SETTING_NAMES as readonly string[]).includes(name)) {
        throw usage(`Unknown setting ${name}; the settings are ${SETTING_NAMES.join(", ")}.`);
      }
      if (!/^[1-9]\d*$/.test(value)) throw usage(`${name} must be a positive whole number; got ${value}.`);
      const settings = await adminRequest(socket, "PATCH", `${API_BASE_PATH}/settings`, LeaseSettingsSchema, {
        [name]: Number(value),
      });
      print(settings, formatSettings(settings));
    } else {
      throw usage(`Unknown command: boardyard admin ${words.join(" ")}`.trimEnd());
    }
    return EXIT_CODES.ok;
  } catch (error) {
    if (!(error instanceof BoardyardError)) throw error;
    if (json) io.stdout(`${JSON.stringify(error.toBody(), null, 2)}\n`);
    else {
      const code = error instanceof AdminError ? "" : ` (${error.code})`;
      io.stderr(`boardyard admin: ${error.message}${code}\n${error.hint === "" ? "" : `hint: ${error.hint}\n`}`);
    }
    return error.exitCode;
  }
}
