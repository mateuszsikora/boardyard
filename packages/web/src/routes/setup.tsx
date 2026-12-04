// First run in the web UI (plan U24, U31; docs/spec.md, "First run", "Backup"): while no account exists, every visit
// lands here, and the form creates the owner account with `POST /api/v1/first-run`, which also signs the browser in.
// In its place the owner can restore a backup (routes/backup.tsx): its preview, then `POST /api/v1/first-run/restore`,
// which brings the backup's account; the browser then signs in with it on the login screen.

import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@boardyard/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../api/client.ts";
import { queryKeys } from "../api/queries.ts";
import { AuthCard } from "../components/auth-card.tsx";
import { showToast } from "../components/toaster.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import { BackupImport } from "./backup.tsx";

/** The message of a confirmation that differs from the password. */
export const PASSWORDS_DIFFER = "The two passwords differ.";

/** Restoring a backup in place of creating the account; the account comes from the backup. */
function RestorePage({ onCancel }: { onCancel: () => void }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return (
    <AuthCard
      title="Restore from a backup"
      description="Choose a file that Settings, Backup, Export wrote on another install. Its account takes the place of a new one: sign in with that account's email and password afterwards."
      error={null}
      wide
    >
      <BackupImport
        mode="first-run"
        onImported={(result) => {
          queryClient.setQueryData(queryKeys.firstRun, { needed: false });
          const email = "user" in result ? result.user.email : "";
          showToast({ kind: "success", title: "Backup restored.", description: `Sign in as ${email}.` });
          void navigate({ to: "/login", search: { redirect: undefined } });
        }}
      />
      <Button type="button" variant="link" className="justify-self-start px-0" onClick={onCancel}>
        Create a new account instead
      </Button>
    </AuthCard>
  );
}

export function SetupPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [mismatch, setMismatch] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const create = useMutation({
    mutationFn: api.completeFirstRun,
    // The form shows its own error.
    meta: { toast: false },
    onSuccess: async () => {
      queryClient.setQueryData(queryKeys.firstRun, { needed: false });
      await queryClient.invalidateQueries({ queryKey: queryKeys.session });
      await navigate({ to: "/" });
    },
  });

  if (restoring) return <RestorePage onCancel={() => setRestoring(false)} />;

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const password = String(form.get("password") ?? "");
    if (password !== String(form.get("confirm") ?? "")) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    const name = String(form.get("name") ?? "").trim();
    create.mutate({ email: String(form.get("email") ?? "").trim(), password, ...(name === "" ? {} : { name }) });
  }

  return (
    <AuthCard
      title="Create the owner account"
      description="boardyard has one account, the farm owner's. Agents get tokens later, from the signed-in UI."
      error={mismatch ? new Error(PASSWORDS_DIFFER) : create.error}
    >
      <form className="grid gap-4" onSubmit={submit}>
        <div className="grid gap-2">
          <Label htmlFor="name">Name (optional)</Label>
          <Input id="name" name="name" autoComplete="name" maxLength={100} placeholder="Owner" />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="email">Email</Label>
          <Input id="email" name="email" type="email" autoComplete="username" required maxLength={254} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="password">Password</Label>
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN_LENGTH}
            maxLength={PASSWORD_MAX_LENGTH}
            aria-describedby="password-help"
          />
          <p id="password-help" className="text-xs text-muted-foreground">
            {PASSWORD_MIN_LENGTH} to {PASSWORD_MAX_LENGTH} characters.
          </p>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="confirm">Repeat the password</Label>
          <Input
            id="confirm"
            name="confirm"
            type="password"
            autoComplete="new-password"
            required
            aria-invalid={mismatch || undefined}
          />
        </div>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? "Creating…" : "Create account"}
        </Button>
      </form>
      <p className="text-center text-sm text-muted-foreground">
        Moving a farm?{" "}
        <Button type="button" variant="link" className="h-auto p-0" onClick={() => setRestoring(true)}>
          Restore from a backup
        </Button>{" "}
        instead.
      </p>
    </AuthCard>
  );
}
