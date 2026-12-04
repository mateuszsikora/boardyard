// The serial log download of the Sessions and Board views (plan U25, R14; docs/features/web-ui-user.md): every page
// of `GET /api/v1/leases/:id/session-log` for one board, from the start, joined into one text file the browser
// saves. The owner's route reads any lease, ended ones included, and is never lease activity.

import type { LogEntry } from "@boardyard/shared";
import { api } from "../api/client.ts";

/** The most pages one download reads (1 MiB of log data each), so a runaway read stops. */
export const MAX_LOG_PAGES = 512;

/**
 * One line of the file: the RPi time, the direction (`rx` from the board, `tx` toward it) or `--` for a marker, and
 * the text, or the marker with its detail in brackets.
 */
export function formatLogEntry(entry: LogEntry): string {
  if (entry.kind === "line") return `${entry.at}\t${entry.dir}\t${entry.text}`;
  return `${entry.at}\t--\t[${entry.marker}${entry.detail === undefined ? "" : ` ${entry.detail}`}]`;
}

/** The last line of a download that stopped at MAX_LOG_PAGES while the log went on. */
export const LOG_CUT_LINE = `--\t--\t[the download stops after ${MAX_LOG_PAGES} MiB of log data; the log goes on]`;

/**
 * The whole log of `boardId` in lease `leaseId` as text, one part per page, read until the server says it is
 * complete or MAX_LOG_PAGES pages were read. `cut` is true in the second case, and the text then ends with
 * LOG_CUT_LINE.
 */
export async function readWholeLog(leaseId: string, boardId: string): Promise<{ parts: string[]; cut: boolean }> {
  const parts: string[] = [];
  let since: string | undefined;
  for (let page = 0; page < MAX_LOG_PAGES; page++) {
    const read = await api.sessionLog(leaseId, boardId, since);
    // The route answers the format asked for; anything else ends the download as it is.
    if (read.format !== "lines") return { parts, cut: false };
    if (read.entries.length > 0) parts.push(`${read.entries.map(formatLogEntry).join("\n")}\n`);
    if (!read.truncated) return { parts, cut: false };
    since = read.cursor;
  }
  parts.push(`${LOG_CUT_LINE}\n`);
  return { parts, cut: true };
}

/** The file name of a download: `<lease>-<board>.log`. */
export function logFileName(leaseId: string, boardId: string): string {
  return `${leaseId}-${boardId}.log`;
}

/** Reads the whole log and has the browser save it; resolves with whether the download was cut (readWholeLog). */
export async function downloadLog(leaseId: string, boardId: string): Promise<{ cut: boolean }> {
  const { parts, cut } = await readWholeLog(leaseId, boardId);
  const url = URL.createObjectURL(new Blob(parts, { type: "text/plain;charset=utf-8" }));
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = logFileName(leaseId, boardId);
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  return { cut };
}
