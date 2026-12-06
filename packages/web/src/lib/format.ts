// How the views write times, durations, sizes, owners and power verdicts (docs/features/web-ui-user.md).

import type { Owner, PowerVerdict } from "@boardyard/shared";
import { useEffect, useState } from "react";

/** The current time, read again every `intervalMs`, for countdowns and waiting times. */
export function useNow(intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** A length of time in seconds, e.g. `45 s`, `5 min`, `2 h 30 min`, `7 d`. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3_600) {
    const rest = s % 60;
    return rest === 0 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 60)} min ${rest} s`;
  }
  if (s < 86_400) {
    const minutes = Math.floor((s % 3_600) / 60);
    return minutes === 0 ? `${Math.floor(s / 3_600)} h` : `${Math.floor(s / 3_600)} h ${minutes} min`;
  }
  const hours = Math.floor((s % 86_400) / 3_600);
  return hours === 0 ? `${Math.floor(s / 86_400)} d` : `${Math.floor(s / 86_400)} d ${hours} h`;
}

/**
 * Time left until `until` (ISO) from `now`, in whole seconds rounded down: `4:07`, `1:02:30`, or `expiring` once
 * it has passed. Rounded down, a deadline 60 s away never shows more than `1:00`, even with a `now` up to a second old.
 */
export function formatRemaining(until: string, now: number): string {
  const ms = new Date(until).getTime() - now;
  if (Number.isNaN(ms)) return "–";
  if (ms <= 0) return "expiring";
  const total = Math.floor(ms / 1_000);
  const h = Math.floor(total / 3_600);
  const m = Math.floor((total % 3_600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** How long ago `since` (ISO) was from `now`, as a duration. */
export function formatAge(since: string, now: number): string {
  const ms = now - new Date(since).getTime();
  return Number.isNaN(ms) ? "–" : formatDuration(ms / 1_000);
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

/** A timestamp in the browser's time zone, or `–` for none. */
export function formatTime(at: string | null | undefined): string {
  if (at === null || at === undefined) return "–";
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : dateTime.format(date);
}

/** A byte count, e.g. `512 B`, `3.2 MiB`. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** A lease's or ticket's owner: the token's name, or `owner` for the farm owner. */
export function formatOwner(owner: Owner): string {
  return owner.kind === "owner" ? "owner" : owner.name;
}

/**
 * The deadline that activity cannot move: the hard limit of a normal lease, or the end of a long one; null for a
 * hold, which has none. The idle deadline is not counted down: an agent's activity moves it, and only an explicit
 * renew sends an event, so a countdown of it would reach zero on a lease that is in use.
 */
export function hardDeadline(holder: { hardExpiresAt: string | null; until: string | null }): string | null {
  return holder.hardExpiresAt ?? holder.until;
}

/**
 * What a slot's power verdict means for the owner: `unverified` until the farm tested the slot, `not available`
 * when switching its port off does not cut the board's power (the UH720), `per port` and `ganged` when it does.
 */
export function formatPowerVerdict(verdict: PowerVerdict): string {
  switch (verdict) {
    case "unverified":
      return "unverified";
    case "none":
      return "not available";
    case "per-port":
      return "per port";
    case "ganged":
      return "ganged";
  }
}
