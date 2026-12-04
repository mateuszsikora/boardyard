// The Settings view (plan U25; docs/spec.md, "UI"; docs/features/web-ui-user.md): one page in sections. The lease
// defaults, editable within LEASE_SETTING_MAX, the bounds the server enforces too; the power of each slot, read only
// (re-checking it comes with automatic power verification after 1.0); and the session logs' disk use with their
// retention limits. Later versions add their own sections (long leases, host health, backup).

import { LEASE_SETTING_MAX, type LeaseSettings, type LogUsage, type Slot } from "@boardyard/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type * as React from "react";
import { useState } from "react";
import { api } from "../api/client.ts";
import { FARM_KEY, logUsageQuery, settingsQuery, slotsQuery } from "../api/queries.ts";
import { QueryState } from "../components/query-state.tsx";
import { showToast } from "../components/toaster.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import { formatBytes, formatDuration } from "../lib/format.ts";

/** The lease settings the form edits, with what each means and how it is shown. */
export const LEASE_FIELDS: {
  key: keyof LeaseSettings;
  label: string;
  unit: string;
  help: string;
  describe: (value: number) => string;
}[] = [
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
    help: "How many active leases and waiting tickets one token may hold at once; the owner's are not counted.",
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

/** The value of a field, or why it is refused: a whole number from 1 to the field's maximum. */
export function checkSetting(key: keyof LeaseSettings, text: string): { value: number } | { error: string } {
  const max = LEASE_SETTING_MAX[key];
  const value = Number(text.trim());
  if (text.trim() === "" || !Number.isInteger(value) || value < 1 || value > max) {
    return { error: `A whole number from 1 to ${max.toLocaleString("en-US")}.` };
  }
  return { value };
}

function LeaseDefaults({ settings }: { settings: LeaseSettings }) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Record<keyof LeaseSettings, string>>(() => ({
    maxDuration: String(settings.maxDuration),
    ticketTtl: String(settings.ticketTtl),
    leaseLimitPerToken: String(settings.leaseLimitPerToken),
    starvationTimeout: String(settings.starvationTimeout),
  }));
  const [errors, setErrors] = useState<Partial<Record<keyof LeaseSettings, string>>>({});
  const save = useMutation({
    mutationFn: api.updateSettings,
    onSuccess: (saved) => {
      queryClient.setQueryData(settingsQuery.queryKey, saved);
      void queryClient.invalidateQueries({ queryKey: FARM_KEY });
      showToast({ kind: "success", title: "Lease settings saved." });
    },
  });
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const found: Partial<Record<keyof LeaseSettings, string>> = {};
    const changes: Partial<LeaseSettings> = {};
    for (const field of LEASE_FIELDS) {
      const checked = checkSetting(field.key, values[field.key]);
      if ("error" in checked) found[field.key] = checked.error;
      else if (checked.value !== settings[field.key]) changes[field.key] = checked.value;
    }
    setErrors(found);
    if (Object.keys(found).length > 0 || Object.keys(changes).length === 0) return;
    save.mutate(changes);
  };
  return (
    <form className="grid gap-4" onSubmit={submit} noValidate>
      {LEASE_FIELDS.map((field) => {
        const checked = checkSetting(field.key, values[field.key]);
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
                  {"value" in checked ? ` (${field.describe(checked.value)})` : ""}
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
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead className="bg-muted/50 text-left text-muted-foreground">
          <tr>
            <th className="px-4 py-2 font-medium">Slot</th>
            <th className="px-4 py-2 font-medium">Hub, port</th>
            <th className="px-4 py-2 font-medium">Backend</th>
            <th className="px-4 py-2 font-medium">Verdict</th>
            <th className="px-4 py-2 font-medium">State</th>
            <th className="px-4 py-2 font-medium">Board</th>
          </tr>
        </thead>
        <tbody>
          {slots.map((slot) => (
            <tr key={slot.id} className="border-t" data-slot-id={slot.id}>
              <td className="px-4 py-2 font-mono text-xs">{slot.id}</td>
              <td className="px-4 py-2">
                <span className="font-mono text-xs">{slot.hub.path}</span>, port {slot.port}
              </td>
              <td className="px-4 py-2">{slot.power.backend}</td>
              <td className="px-4 py-2">{slot.power.verdict}</td>
              <td className="px-4 py-2">{slot.power.state}</td>
              <td className="px-4 py-2 font-mono text-xs">{slot.boardId ?? "–"}</td>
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
    if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1 || !Number.isInteger(maxMib) || maxMib < 1) {
      setError("Both limits are whole numbers of at least 1.");
      return;
    }
    setError(null);
    // Only what changed is sent, as for the lease defaults; a size shown rounded to MiB is sent only when the owner
    // changed it, so saving the age keeps the exact size.
    const changes = {
      ...(maxAgeDays === usage.maxAgeDays ? {} : { maxAgeDays }),
      ...(maxMib === shownMib ? {} : { maxBytes: maxMib * MIB }),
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
        all logs together pass the size limit or the disk runs low. The logs of active leases are kept.
      </p>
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
  return (
    <div className="grid gap-6">
      <h1 className="text-xl font-semibold">Settings</h1>
      <Section title="Lease defaults" description="What applies to every new lease and ticket.">
        <QueryState query={settings}>{(data) => <LeaseDefaults settings={data} />}</QueryState>
      </Section>
      <Section
        title="Power per slot"
        description="How each slot can cut power. v1 has no power control, so every slot is none or unverified; a power cycle is then a reset."
      >
        <QueryState query={slots} isEmpty={(data) => data.slots.length === 0} empty="No hub seen yet.">
          {(data) => <SlotPower slots={data.slots} />}
        </QueryState>
      </Section>
      <Section title="Session logs" description="The serial logs of leases, kept on the Raspberry Pi.">
        <QueryState query={usage}>{(data) => <LogLimits usage={data} />}</QueryState>
      </Section>
    </div>
  );
}
