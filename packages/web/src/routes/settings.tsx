// The Settings view (plan U25, U27, U31; docs/spec.md, "UI"; docs/features/web-ui-user.md): one page in sections.
// The lease defaults and the long-lease settings (the longest long lease and the optional per-chip cap), editable
// within LEASE_SETTING_MAX, the bounds the server enforces too; the power of each slot, with "Check again", which
// tests the slot's power once more (plan U29); the session logs' disk use with their retention limits and the
// cap of a long lease's log; the host's health: the thresholds of its disk and temperature notifications, what it
// reads now, and the daily version check; and the backup export and import (routes/backup.tsx).

import {
  HOST_THRESHOLD_BOUNDS,
  type HostSettingsUpdate,
  type HostStatus,
  LEASE_SETTING_MAX,
  type LeaseSettings,
  type LeaseSettingsUpdate,
  type LogUsage,
  type Slot,
} from "@boardyard/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type * as React from "react";
import { useState } from "react";
import { api } from "../api/client.ts";
import { FARM_KEY, hostSettingsQuery, logUsageQuery, settingsQuery, slotsQuery } from "../api/queries.ts";
import { QueryState } from "../components/query-state.tsx";
import { showToast } from "../components/toaster.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import { formatBytes, formatDuration, formatPowerVerdict, formatTime } from "../lib/format.ts";
import { BackupSection } from "./backup.tsx";

type SettingField = {
  key: keyof LeaseSettings;
  label: string;
  unit: string;
  help: string;
  describe: (value: number) => string;
  /** Left empty, the setting is null: no limit. */
  optional?: boolean;
};

/** The lease settings the form edits, with what each means and how it is shown. */
export const LEASE_FIELDS: SettingField[] = [
  {
    key: "maxDuration",
    label: "Longest lease",
    unit: "s",
    help: "A normal lease ends this long after it was granted, whatever its activity.",
    describe: formatDuration,
  },
  {
    key: "ticketTtl",
    label: "Ticket without a heartbeat",
    unit: "s",
    help: "A waiting ticket whose client stops sending heartbeats leaves the queue after this long.",
    describe: formatDuration,
  },
  {
    key: "leaseLimitPerToken",
    label: "Leases and tickets per token",
    unit: "",
    help: "How many active leases and waiting tickets one token may hold at once, all agent sessions that share it together; the owner's are not counted.",
    describe: (value) => `${value} at once`,
  },
  {
    key: "starvationTimeout",
    label: "Multi-board ticket starves after",
    unit: "s",
    help: "A ticket for several boards that has waited this long gets the free boards it can use reserved for it.",
    describe: formatDuration,
  },
];

/** The long-lease settings (plan U27): the longest long lease and the optional cap per chip. */
export const LONG_LEASE_FIELDS: SettingField[] = [
  {
    key: "longLeaseMaxDuration",
    label: "Longest long lease",
    unit: "s",
    help: "A long lease's end (until) may be at most this long after it was granted, extensions included.",
    describe: formatDuration,
  },
  {
    key: "longLeaseLimitPerChip",
    label: "Long leases per chip",
    unit: "boards",
    help: "How many boards of one chip long leases may hold at once; a long request over it is refused (long_lease_limit) instead of waiting. Empty: no limit.",
    describe: (value) => `${value} at once`,
    optional: true,
  },
];

/**
 * The value of a field, or why it is refused: a whole number from 1 to the field's maximum, or null for an empty
 * optional field.
 */
export function checkSetting(
  key: keyof LeaseSettings,
  text: string,
  optional = false,
): { value: number | null } | { error: string } {
  const max = LEASE_SETTING_MAX[key];
  if (optional && text.trim() === "") return { value: null };
  const value = Number(text.trim());
  if (text.trim() === "" || !Number.isInteger(value) || value < 1 || value > max) {
    return {
      error: `A whole number from 1 to ${max.toLocaleString("en-US")}${optional ? ", or empty for no limit" : ""}.`,
    };
  }
  return { value };
}

function SettingsForm({
  settings,
  fields,
  savedTitle,
}: {
  settings: LeaseSettings;
  fields: SettingField[];
  /** The toast after a save. */
  savedTitle: string;
}) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Partial<Record<keyof LeaseSettings, string>>>(() =>
    Object.fromEntries(fields.map((field) => [field.key, String(settings[field.key] ?? "")])),
  );
  const [errors, setErrors] = useState<Partial<Record<keyof LeaseSettings, string>>>({});
  const save = useMutation({
    mutationFn: api.updateSettings,
    onSuccess: (saved) => {
      queryClient.setQueryData(settingsQuery.queryKey, saved);
      void queryClient.invalidateQueries({ queryKey: FARM_KEY });
      showToast({ kind: "success", title: savedTitle });
    },
  });
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const found: Partial<Record<keyof LeaseSettings, string>> = {};
    const changes: LeaseSettingsUpdate = {};
    for (const field of fields) {
      const checked = checkSetting(field.key, values[field.key] ?? "", field.optional);
      if ("error" in checked) found[field.key] = checked.error;
      else if (checked.value !== settings[field.key]) Object.assign(changes, { [field.key]: checked.value });
    }
    setErrors(found);
    if (Object.keys(found).length > 0 || Object.keys(changes).length === 0) return;
    save.mutate(changes);
  };
  return (
    <form className="grid gap-4" onSubmit={submit} noValidate>
      {fields.map((field) => {
        const checked = checkSetting(field.key, values[field.key] ?? "", field.optional);
        const error = errors[field.key];
        return (
          <div key={field.key} className="grid gap-1.5 sm:grid-cols-[16rem_1fr] sm:items-start sm:gap-4">
            <Label htmlFor={`setting-${field.key}`} className="sm:pt-2">
              {field.label}
            </Label>
            <div className="grid gap-1">
              <div className="flex items-center gap-2">
                <Input
                  id={`setting-${field.key}`}
                  name={field.key}
                  inputMode="numeric"
                  value={values[field.key]}
                  aria-invalid={error !== undefined}
                  onChange={(event) => setValues((all) => ({ ...all, [field.key]: event.target.value }))}
                  className="w-40"
                />
                <span className="text-sm text-muted-foreground">
                  {field.unit}
                  {"value" in checked
                    ? ` (${checked.value === null ? "no limit" : field.describe(checked.value)})`
                    : ""}
                </span>
              </div>
              {error === undefined ? null : (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {field.help} At most {field.describe(LEASE_SETTING_MAX[field.key])}.
              </p>
            </div>
          </div>
        );
      })}
      <div>
        <Button type="submit" disabled={save.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
}

function SlotPower({ slots }: { slots: readonly Slot[] }) {
  const queryClient = useQueryClient();
  const check = useMutation({
    mutationFn: (slotId: string) => api.verifySlotPower(slotId),
    onSuccess: (slot) => {
      void queryClient.invalidateQueries({ queryKey: FARM_KEY });
      showToast({ kind: "success", title: `Testing the power of slot ${slot.id}.` });
    },
  });
  return (
    <div className="relative overflow-x-auto rounded-lg border">
      <table className="stacked-table w-full text-sm">
        <thead className="bg-muted/50 text-left text-muted-foreground">
          <tr>
            <th className="px-4 py-2 font-medium">Slot</th>
            <th className="px-4 py-2 font-medium">Hub, port</th>
            <th className="px-4 py-2 font-medium">Backend</th>
            <th className="px-4 py-2 font-medium">Verdict</th>
            <th className="px-4 py-2 font-medium">State</th>
            <th className="px-4 py-2 font-medium">Board</th>
            <th className="px-4 py-2 font-medium">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {slots.map((slot) => (
            <tr key={slot.id} className="border-t" data-slot-id={slot.id}>
              <td data-label="Slot" className="px-4 py-2 font-mono text-xs">
                {slot.id}
              </td>
              <td data-label="Hub, port" className="px-4 py-2">
                <span>
                  <span className="font-mono text-xs">{slot.hub.path}</span>, port {slot.port}
                </span>
              </td>
              <td data-label="Backend" className="px-4 py-2">
                {slot.power.backend}
              </td>
              <td data-label="Verdict" className="px-4 py-2" title={slot.power.verdict}>
                {formatPowerVerdict(slot.power.verdict)}
              </td>
              <td data-label="State" className="px-4 py-2">
                {slot.power.state}
              </td>
              <td data-label="Board" className="px-4 py-2 font-mono text-xs">
                {slot.boardId ?? "–"}
              </td>
              <td className="px-4 py-2 text-right">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={slot.boardId === null || check.isPending}
                  title={
                    slot.boardId === null
                      ? "The test needs a free board with the idle firmware in the slot."
                      : "Switch the port off for 2 s and see whether the board lost power."
                  }
                  onClick={() => check.mutate(slot.id)}
                >
                  Check again
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const MIB = 1024 * 1024;

function LogLimits({ usage }: { usage: LogUsage }) {
  const queryClient = useQueryClient();
  const [days, setDays] = useState(String(usage.maxAgeDays));
  // The size shown in whole MiB, at least 1, so a limit below half a MiB still shows a value the form accepts.
  const shownMib = Math.max(1, Math.round(usage.maxBytes / MIB));
  const [mib, setMib] = useState(String(shownMib));
  const shownLongMib = Math.max(1, Math.round(usage.longLeaseMaxBytes / MIB));
  const [longMib, setLongMib] = useState(String(shownLongMib));
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: api.updateLogLimits,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: FARM_KEY });
      showToast({ kind: "success", title: "Log limits saved." });
    },
  });
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const maxAgeDays = Number(days.trim());
    const maxMib = Number(mib.trim());
    const maxLongMib = Number(longMib.trim());
    if ([maxAgeDays, maxMib, maxLongMib].some((value) => !Number.isInteger(value) || value < 1)) {
      setError("Every limit is a whole number of at least 1.");
      return;
    }
    setError(null);
    // Only what changed is sent, as for the lease defaults; a size shown rounded to MiB is sent only when the owner
    // changed it, so saving the age keeps the exact size.
    const changes = {
      ...(maxAgeDays === usage.maxAgeDays ? {} : { maxAgeDays }),
      ...(maxMib === shownMib ? {} : { maxBytes: maxMib * MIB }),
      ...(maxLongMib === shownLongMib ? {} : { longLeaseMaxBytes: maxLongMib * MIB }),
    };
    if (Object.keys(changes).length > 0) save.mutate(changes);
  };
  return (
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <p className="text-sm">
        Session logs use <strong>{formatBytes(usage.totalBytes)}</strong>; the data partition has{" "}
        {formatBytes(usage.freeBytes)} free.
      </p>
      <div className="flex flex-wrap items-end gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="log-days">Keep logs for (days)</Label>
          <Input
            id="log-days"
            inputMode="numeric"
            value={days}
            onChange={(e) => setDays(e.target.value)}
            className="w-32"
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="log-mib">At most (MiB in total)</Label>
          <Input
            id="log-mib"
            inputMode="numeric"
            value={mib}
            onChange={(e) => setMib(e.target.value)}
            className="w-32"
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="log-long-mib">One long lease's board log (MiB)</Label>
          <Input
            id="log-long-mib"
            inputMode="numeric"
            value={longMib}
            onChange={(e) => setLongMib(e.target.value)}
            className="w-32"
          />
        </div>
        <Button type="submit" disabled={save.isPending}>
          Save
        </Button>
      </div>
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        The logs of ended leases are deleted, the longest ended first, once they are older than the age limit, and while
        all logs together pass the size limit or the disk runs low. The logs of active leases are kept. A board's log in
        a long lease that passes its own limit loses its oldest 16 MiB segments, except the first, which holds the start
        of the test.
      </p>
    </form>
  );
}

/** A threshold field's value, or why it is refused: a whole number within HOST_THRESHOLD_BOUNDS. */
export function checkThreshold(
  key: keyof typeof HOST_THRESHOLD_BOUNDS,
  text: string,
): { value: number } | { error: string } {
  const { min, max } = HOST_THRESHOLD_BOUNDS[key];
  const value = Number(text.trim());
  if (text.trim() === "" || !Number.isInteger(value) || value < min || value > max) {
    return { error: `A whole number from ${min} to ${max}.` };
  }
  return { value };
}

/** What the last version check found, in words. */
export function describeVersionCheck(status: Pick<HostStatus, "latestVersion" | "versionCheckedAt">): string {
  if (status.versionCheckedAt === null) return "No version check has answered yet.";
  const checked = `checked ${formatTime(status.versionCheckedAt)}`;
  return status.latestVersion === null
    ? `The last check found no release (${checked}).`
    : `The newest release is ${status.latestVersion} (${checked}).`;
}

function HostHealth({ status }: { status: HostStatus }) {
  const queryClient = useQueryClient();
  const [disk, setDisk] = useState(String(status.diskUsagePercent));
  const [temperature, setTemperature] = useState(String(status.temperatureCelsius));
  const [versionCheck, setVersionCheck] = useState(status.versionCheck);
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: api.updateHostSettings,
    onSuccess: (saved) => {
      queryClient.setQueryData(hostSettingsQuery.queryKey, saved);
      showToast({ kind: "success", title: "Host settings saved." });
    },
  });
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const checkedDisk = checkThreshold("diskUsagePercent", disk);
    const checkedTemperature = checkThreshold("temperatureCelsius", temperature);
    if ("error" in checkedDisk || "error" in checkedTemperature) {
      // Both at once, so fixing one does not reveal the other only at the next Save.
      const errors = [
        "error" in checkedDisk ? `Disk: ${checkedDisk.error}` : null,
        "error" in checkedTemperature ? `Temperature: ${checkedTemperature.error}` : null,
      ];
      setError(errors.filter((each) => each !== null).join(" "));
      return;
    }
    setError(null);
    const changes: HostSettingsUpdate = {
      ...(checkedDisk.value === status.diskUsagePercent ? {} : { diskUsagePercent: checkedDisk.value }),
      ...(checkedTemperature.value === status.temperatureCelsius
        ? {}
        : { temperatureCelsius: checkedTemperature.value }),
      ...(versionCheck === status.versionCheck ? {} : { versionCheck }),
    };
    if (Object.keys(changes).length > 0) save.mutate(changes);
  };
  return (
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <p className="text-sm">
        {status.disk === null ? (
          "The data partition could not be read."
        ) : (
          <>
            The data partition is <strong>{status.disk.usedPercent}%</strong> full ({formatBytes(status.disk.freeBytes)}{" "}
            free of {formatBytes(status.disk.totalBytes)}).
          </>
        )}{" "}
        {status.temperature === null ? (
          "The host has no temperature sensor."
        ) : (
          <>
            The Raspberry Pi is at <strong>{status.temperature} °C</strong>.
          </>
        )}
      </p>
      <div className="flex flex-wrap items-end gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="host-disk">Notify when the disk is (% full)</Label>
          <Input
            id="host-disk"
            inputMode="numeric"
            value={disk}
            onChange={(e) => setDisk(e.target.value)}
            className="w-32"
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="host-temperature">Notify when the host is (°C)</Label>
          <Input
            id="host-temperature"
            inputMode="numeric"
            value={temperature}
            onChange={(e) => setTemperature(e.target.value)}
            className="w-32"
          />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <input
          id="host-version-check"
          type="checkbox"
          checked={versionCheck}
          onChange={(e) => setVersionCheck(e.target.checked)}
          className="size-4"
        />
        <Label htmlFor="host-version-check">Check GitHub once a day for a new release</Label>
      </div>
      <p className="text-xs text-muted-foreground">
        {describeVersionCheck(status)} A reading that reaches its threshold, and a newer release, appear in the
        notifications. The disk threshold is from {HOST_THRESHOLD_BOUNDS.diskUsagePercent.min} to{" "}
        {HOST_THRESHOLD_BOUNDS.diskUsagePercent.max} %, the temperature from{" "}
        {HOST_THRESHOLD_BOUNDS.temperatureCelsius.min} to {HOST_THRESHOLD_BOUNDS.temperatureCelsius.max} °C.
      </p>
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div>
        <Button type="submit" disabled={save.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
}

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-4 rounded-xl border bg-card p-5 shadow-sm">
      <div className="grid gap-1">
        <h2 className="font-semibold">{title}</h2>
        {description === undefined ? null : <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  );
}

export function SettingsPage() {
  const settings = useQuery(settingsQuery);
  const slots = useQuery(slotsQuery);
  const usage = useQuery(logUsageQuery);
  const host = useQuery(hostSettingsQuery);
  return (
    <div className="grid gap-6">
      <h1 className="text-xl font-semibold">Settings</h1>
      <Section title="Lease defaults" description="What applies to every new lease and ticket.">
        <QueryState query={settings}>
          {(data) => <SettingsForm settings={data} fields={LEASE_FIELDS} savedTitle="Lease settings saved." />}
        </QueryState>
      </Section>
      <Section
        title="Long leases"
        description="Leases an agent takes with mode long for a test that runs for hours or days; they end at their until."
      >
        <QueryState query={settings}>
          {(data) => (
            <SettingsForm settings={data} fields={LONG_LEASE_FIELDS} savedTitle="Long-lease settings saved." />
          )}
        </QueryState>
      </Section>
      <Section
        title="Power per slot"
        description="Whether switching a slot's port off cuts the board's power. The farm tests one slot of each hub under a free board with the idle firmware, and the hub's other slots take its verdict; on a slot where power is not available, a power cycle is a reset."
      >
        <QueryState query={slots} isEmpty={(data) => data.slots.length === 0} empty="No hub seen yet.">
          {(data) => <SlotPower slots={data.slots} />}
        </QueryState>
      </Section>
      <Section title="Session logs" description="The serial logs of leases, kept on the Raspberry Pi.">
        <QueryState query={usage}>{(data) => <LogLimits usage={data} />}</QueryState>
      </Section>
      <Section title="Host health" description="The Raspberry Pi's disk and temperature, and new releases.">
        <QueryState query={host}>{(data) => <HostHealth status={data} />}</QueryState>
      </Section>
      <Section
        title="Backup"
        description="Move the farm's settings, board history, tokens and account to another install, or keep a copy."
      >
        <BackupSection />
      </Section>
    </div>
  );
}
