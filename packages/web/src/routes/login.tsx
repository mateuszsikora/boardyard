// Sign-in in the web UI (plan U24; docs/features/auth-user.md): the owner's email and password, sent to Better
// Auth's `POST /api/v1/auth/sign-in/email`; the session cookie it sets signs the browser in, and the page returns to
// where the owner was going.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { api } from "../api/client.ts";
import { queryKeys } from "../api/queries.ts";
import { AuthCard } from "../components/auth-card.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import { safeRedirect } from "../lib/redirect.ts";

export function LoginPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { redirect } = useSearch({ from: "/login" });
  const signIn = useMutation({
    mutationFn: api.signIn,
    // The form shows its own error.
    meta: { toast: false },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.session });
      await navigate({ href: safeRedirect(redirect) });
    },
  });

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    signIn.mutate({ email: String(form.get("email") ?? "").trim(), password: String(form.get("password") ?? "") });
  }

  return (
    <AuthCard title="Sign in" description="Sign in with the farm owner's email and password." error={signIn.error}>
      <form className="grid gap-4" onSubmit={submit}>
        <div className="grid gap-2">
          <Label htmlFor="email">Email</Label>
          <Input id="email" name="email" type="email" autoComplete="username" required />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="password">Password</Label>
          <Input id="password" name="password" type="password" autoComplete="current-password" required />
        </div>
        <Button type="submit" disabled={signIn.isPending}>
          {signIn.isPending ? "Signing in…" : "Sign in"}
        </Button>
        <p className="text-xs text-muted-foreground">
          Forgot the password? Run <code className="font-mono">boardyard admin reset-password</code> on the server.
        </p>
      </form>
    </AuthCard>
  );
}
