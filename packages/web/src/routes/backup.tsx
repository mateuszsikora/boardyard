// Backup in the web UI (plan U31; docs/spec.md, "Backup"; docs/features/web-ui-user.md): the Backup section of
// Settings, which exports the farm to one JSON file and imports one, merging it into the farm, and the restore that
// the setup screen offers in place of creating the account. An import is always: choose a file, see what it would
// change (the server's preview, which writes nothing), then import or cancel. A file that is not JSON is refused here;
// a newer schema version or a malformed backup is refused by the server, and both show inline.

import type { BackupChange, BackupPreview } from "@boardyard/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { api, type BackupFile } from "../api/client.ts";
import { FARM_KEY } from "../api/queries.ts";
import { InlineError } from "../components/query-state.tsx";
import { showToast } from "../components/toaster.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import { formatTime } from "../lib/format.ts";

/** Where an import goes: an empty install's first run, or a running farm. */
export type ImportMode = "first-run" | "merge";

/** The file name a backup is saved under: `boardyard-backup-<UTC time of the export>.json`, as the server names it. */
export function backupFileName(exportedAt: string): string {
  return `boardyard-backup-${exportedAt.slice(0, 19).replace(/:/g, "-")}.json`;
}

/** The browser saves `file` as JSON. */
function save(file: BackupFile): void {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(file, null, 2)}\n`], { type: "application/json" }));
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = backupFileName(file.exportedAt);
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

/** The message of a chosen file that is not JSON at all. */
export const NOT_JSON = "This file is not JSON, so it is not a boardyard backup.";

/** The file's content as JSON, or an Error with NOT_JSON. */
export async function readBackupFile(file: Blob): Promise<unknown> {
  const text = await file.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(NOT_JSON);
  }
}

const SECTION_LABELS: Record<BackupChange["section"], string> = {
  account: "Account",
  settings: "Setting",
  boards: "Board",
  slots: "Slot",
  tokens: "Token",
};

const ACTION_LABELS: Record<BackupChange["action"], string> = { add: "add", update: "update", skip: "left out" };

/** The changes of a preview or an import, one row each. */
export function BackupChanges({ preview }: { preview: BackupPreview }) {
  const written = preview.changes.filter((each) => each.action !== "skip").length;
  return (
    <div className="grid gap-3">
      <p className="text-sm">
        Written by boardyard {preview.server} on {formatTime(preview.exportedAt)}.{" "}
        {written === 0 ? "Nothing to change" : `${written} ${written === 1 ? "change" : "changes"}`}
        {preview.unchanged === 0 ? "" : `; ${preview.unchanged} already match this farm`}.
      </p>
      {preview.changes.length === 0 ? null : (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">What</th>
                <th className="px-4 py-2 font-medium">Name</th>
                <th className="px-4 py-2 font-medium">Change</th>
                <th className="px-4 py-2 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody>
              {preview.changes.map((each, index) => (
                // A board can have two rows (its update and its eFuse protection left out), so the index keys them.
                // biome-ignore lint/suspicious/noArrayIndexKey: the list is never reordered, only replaced whole.
                <tr key={index} className="border-t" data-action={each.action}>
                  <td className="px-4 py-2">{SECTION_LABELS[each.section]}</td>
                  <td className="px-4 py-2 font-mono text-xs">{each.target}</td>
                  <td className="px-4 py-2">
                    <Badge variant={each.action === "skip" ? "outline" : "secondary"}>
                      {ACTION_LABELS[each.action]}
                    </Badge>
                  </td>
                  <td className="px-4 py-2 text-muted-foreground">{each.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Choose a backup file, see its preview, then import it or cancel. `onImported` hears the server's answer; in
 * `first-run` mode it is the restore's, with the account.
 */
export function BackupImport({
  mode,
  onImported,
}: {
  mode: ImportMode;
  onImported: (result: Awaited<ReturnType<typeof api.importBackup | typeof api.restoreFirstRun>>) => void;
}) {
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<unknown>(undefined);
  const [readError, setReadError] = useState<Error | null>(null);
  const preview = useMutation({
    mutationFn: mode === "first-run" ? api.previewFirstRunRestore : api.previewBackupImport,
    // The form shows its own error.
    meta: { toast: false },
  });
  const apply = useMutation({
    mutationFn: mode === "first-run" ? api.restoreFirstRun : api.importBackup,
    meta: { toast: false },
    onSuccess: (result) => {
      reset();
      onImported(result);
    },
  });

  function reset() {
    setFile(undefined);
    setReadError(null);
    preview.reset();
    if (input.current !== null) input.current.value = "";
  }

  async function choose(chosen: File | undefined) {
    preview.reset();
    apply.reset();
    setReadError(null);
    setFile(undefined);
    if (chosen === undefined) return;
    try {
      const content = await readBackupFile(chosen);
      setFile(content);
      preview.mutate(content);
    } catch (error) {
      setReadError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  const error = readError ?? preview.error ?? apply.error;
  const writes = preview.data?.changes.some((each) => each.action !== "skip") ?? false;
  return (
    <div className="grid gap-4">
      <div className="grid gap-1.5">
        <Label htmlFor={inputId}>Backup file</Label>
        <Input
          id={inputId}
          ref={input}
          type="file"
          accept=".json,application/json"
          disabled={apply.isPending}
          onChange={(event) => void choose(event.target.files?.[0])}
        />
      </div>
      {error === null ? null : <InlineError error={error} />}
      {preview.isPending ? <p className="text-sm text-muted-foreground">Reading the file…</p> : null}
      {preview.data === undefined ? null : (
        <>
          <BackupChanges preview={preview.data} />
          <div className="flex flex-wrap gap-2">
            {writes ? (
              <Button type="button" disabled={apply.isPending} onClick={() => apply.mutate(file)}>
                {apply.isPending ? "Importing…" : mode === "first-run" ? "Restore" : "Import"}
              </Button>
            ) : null}
            <Button type="button" variant="outline" disabled={apply.isPending} onClick={reset}>
              Cancel
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** The Backup section of Settings: export, and import with a preview. */
export function BackupSection() {
  const queryClient = useQueryClient();
  const [last, setLast] = useState<BackupPreview | null>(null);
  const exported = useMutation({
    mutationFn: () => api.exportBackup(),
    onSuccess: (file) => {
      save(file);
      showToast({ kind: "success", title: "Backup exported.", description: backupFileName(file.exportedAt) });
    },
  });
  return (
    <div className="grid gap-6">
      <div className="grid gap-2">
        <div>
          <Button type="button" variant="outline" disabled={exported.isPending} onClick={() => exported.mutate()}>
            {exported.isPending ? "Exporting…" : "Export"}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          One JSON file with the lease and log settings, each board's settings and odometer, the slots' power results,
          the agent tokens and the account. It holds the hashes of the tokens and of the password, so the tokens and the
          password keep working after an import: keep it private. Session logs and lease history are not in it; a full
          backup is a copy of the /data volume.
        </p>
      </div>
      <div className="grid gap-2">
        <h3 className="text-sm font-medium">Import</h3>
        <p className="text-xs text-muted-foreground">
          Merges a backup into this farm: its settings, board settings and power results replace this farm's, the
          odometers keep the higher count, and its tokens are added unless a token has their name. This farm's account,
          its leases and its tickets stay as they are.
        </p>
        <BackupImport
          mode="merge"
          onImported={(result) => {
            setLast(result);
            void queryClient.invalidateQueries({ queryKey: FARM_KEY });
            showToast({ kind: "success", title: "Backup imported." });
          }}
        />
        {last === null ? null : (
          <div className="grid gap-2">
            <h3 className="text-sm font-medium">Last import</h3>
            <BackupChanges preview={last} />
          </div>
        )}
      </div>
    </div>
  );
}
