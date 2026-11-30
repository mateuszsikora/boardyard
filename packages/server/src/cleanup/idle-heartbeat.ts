// The parser of the idle firmware heartbeat (plan U14), format v1. The format is specified in
// docs/idle-heartbeat-v1.md; how cleanup uses it is in docs/features/cleanup-technical.md.

/** The first word of every heartbeat line, whatever its version. */
export const IDLE_HEARTBEAT_MARKER = "BOARDYARD-IDLE";

/** One heartbeat line of format v1, field by field. */
export type IdleHeartbeat = {
  version: 1;
  /** The ESP-IDF target the image was built for: `esp32`, `esp32s3`, `esp32c3`, `esp32c6`. */
  chip: string;
  /** The factory MAC from eFuse, lowercase, colon-separated. */
  mac: string;
  /** Whole seconds since the firmware started. */
  uptimeSeconds: number;
  /** The flash self-test run at startup. */
  flash: "ok" | "fail";
  /** The sector of the `selftest` partition that the self-test wrote; null when the firmware found no partition. */
  flashSector: number | null;
  /** PSRAM in MB; null for `psram=none`. */
  psramMb: number | null;
  /** Whether the board is blinking for `identify`; null when the line does not say. */
  identify: "on" | "off" | null;
};

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
const CHIP = /^[a-z0-9]+$/;
const COUNT = /^(0|[1-9][0-9]*)$/;
const PSRAM = /^([1-9][0-9]*)MB$/;
const REQUIRED = ["chip", "mac", "uptime", "flash", "psram"] as const;

/**
 * Parses one line of serial output. Returns null for anything that is not a well-formed v1 heartbeat: a line without
 * the marker, a heartbeat of another version (so a newer firmware is never misread), a missing or invalid required
 * field, or a field given twice. Text before the marker (the rest of a line the board was printing when it reset)
 * and a trailing `\r` are ignored, and so are fields v1 does not know, so the firmware can add fields within v1.
 */
export function parseIdleHeartbeat(line: string): IdleHeartbeat | null {
  const start = line.indexOf(`${IDLE_HEARTBEAT_MARKER} `);
  if (start < 0) return null;
  const [marker, version, ...tokens] = line.slice(start).trim().split(/\s+/);
  if (marker !== IDLE_HEARTBEAT_MARKER || version !== "v1") return null;

  const fields = new Map<string, string>();
  for (const token of tokens) {
    const equals = token.indexOf("=");
    if (equals <= 0) return null;
    const key = token.slice(0, equals);
    if (fields.has(key)) return null;
    fields.set(key, token.slice(equals + 1));
  }
  for (const key of REQUIRED) if (!fields.has(key)) return null;

  const chip = fields.get("chip") ?? "";
  const mac = fields.get("mac") ?? "";
  const uptime = fields.get("uptime") ?? "";
  const flash = fields.get("flash");
  const psram = fields.get("psram") ?? "";
  const sector = fields.get("sector");
  const identify = fields.get("identify");
  if (!CHIP.test(chip) || !MAC.test(mac) || !COUNT.test(uptime)) return null;
  if (flash !== "ok" && flash !== "fail") return null;
  const psramMatch = PSRAM.exec(psram);
  if (psram !== "none" && psramMatch === null) return null;
  if (sector !== undefined && sector !== "none" && !COUNT.test(sector)) return null;
  if (identify !== undefined && identify !== "on" && identify !== "off") return null;

  return {
    version: 1,
    chip,
    mac: mac.toLowerCase(),
    uptimeSeconds: Number(uptime),
    flash,
    flashSector: sector === undefined || sector === "none" ? null : Number(sector),
    psramMb: psramMatch === null ? null : Number(psramMatch[1]),
    identify: identify ?? null,
  };
}
