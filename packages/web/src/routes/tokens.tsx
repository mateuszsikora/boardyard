// The Tokens view (plan U25, R20; docs/spec.md, "UI" and "API tokens"; docs/features/web-ui-user.md): every agent
// token with its last use, address and active leases; New token, a dialog (name, optional expiry) that ends with the
// token shown once, with the command that saves it and copy buttons, closable only once the owner confirms they saved
// it; and Revoke, which says how many active leases it will end before it runs.

import { type Token, type TokenCreated, TokenNameSchema } from "@boardyard/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Plus } from "lucide-react";
import type * as React from "react";
import { useState } from "react";
import { api } from "../api/client.ts";
import { FARM_KEY, tokensQuery } from "../api/queries.ts";
import { ConfirmAction } from "../components/confirm.tsx";
import { InlineError, QueryState } from "../components/query-state.tsx";
import { showToast } from "../components/toaster.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogFooter } from "../components/ui/dialog.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import { formatTime } from "../lib/format.ts";

/** `1 lease`, `2 leases`. */
const count = (n: number, noun: string) => `${n} ${n === 1 ? noun : `${noun}s`}`;

/** Copies `text`, and says so in a toast. */
async function copy(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast({ kind: "success", title: `${what} copied.` });
  } catch {
    showToast({
      kind: "error",
      title: "The browser did not allow copying.",
      description: "Select the text and copy it.",
    });
  }
}

/** The local time of a `datetime-local` input as a UTC timestamp, or an error message. */
export function expiryFrom(value: string, now: number): { at: string } | { error: string } {
  const date = new Date(value);
  if (value === "" || Number.isNaN(date.getTime())) return { error: "Pick the date and time the token stops working." };
  if (date.getTime() <= now) return { error: "The expiry must be in the future." };
  return { at: date.toISOString() };
}

function CreateForm({ onCreated }: { onCreated: (created: TokenCreated) => void }) {
  const [problem, setProblem] = useState<string | null>(null);
  const [expires, setExpires] = useState(false);
  const create = useMutation({ mutationFn: api.createToken, meta: { toast: false }, onSuccess: onCreated });
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = TokenNameSchema.safeParse(String(form.get("name") ?? "").trim());
    if (!name.success) {
      setProblem(name.error.issues[0]?.message ?? "Not a token name.");
      return;
    }
    let expiresAt: string | undefined;
    if (expires) {
      const expiry = expiryFrom(String(form.get("expiresAt") ?? ""), Date.now());
      if ("error" in expiry) {
        setProblem(expiry.error);
        return;
      }
      expiresAt = expiry.at;
    }
    setProblem(null);
    create.mutate(expiresAt === undefined ? { name: name.data } : { name: name.data, expiresAt });
  };
  return (
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <div className="grid gap-2">
        <Label htmlFor="token-name">Client name</Label>
        <Input id="token-name" name="name" placeholder="laptop-claude" autoComplete="off" required />
        <p className="text-xs text-muted-foreground">
          The agent's name on the farm; its leases and tickets belong to it. Letters, digits and ._-, up to 32.
        </p>
      </div>
      <div className="grid gap-2">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={expires} onChange={(event) => setExpires(event.target.checked)} />
          The token expires
        </label>
        {expires ? <Input type="datetime-local" name="expiresAt" aria-label="Expires at" /> : null}
        <p className="text-xs text-muted-foreground">Without an expiry the token works until it is revoked.</p>
      </div>
      {problem === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
      {create.isError ? <InlineError error={create.error} /> : null}
      <DialogFooter>
        <Button type="submit" disabled={create.isPending}>
          Create token
        </Button>
      </DialogFooter>
    </form>
  );
}

function Reveal({ created, onDone }: { created: TokenCreated; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <div className="grid gap-4" data-testid="token-reveal">
      <p className="text-sm">This is the only time the token is shown: the farm keeps only its hash. Save it now.</p>
      <div className="grid gap-2">
        <Label>Token</Label>
        <div className="flex gap-2">
          <Input readOnly value={created.key} className="font-mono text-xs" aria-label="Token" />
          <Button variant="outline" size="sm" onClick={() => void copy(created.key, "The token")}>
            <Copy />
            Copy
          </Button>
        </div>
      </div>
      <div className="grid gap-2">
        <Label>Run this on the agent's computer</Label>
        <pre className="overflow-x-auto rounded-md border bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all">
          {created.configCommand}
        </pre>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void copy(created.configCommand, "The command")}>
            <Copy />
            Copy the command
          </Button>
          <span className="text-xs text-muted-foreground">
            It writes the server and the token to ~/.config/boardyard/config.toml (mode 0600) for <code>by</code>.
          </span>
        </div>
        {created.servers.length > 1 ? (
          <p className="text-xs text-muted-foreground">
            Other addresses of this server: {created.servers.slice(1).join(", ")}.
          </p>
        ) : null}
      </div>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)} />I have saved the
        token
      </label>
      <DialogFooter>
        <Button onClick={onDone} disabled={!saved}>
          Close
        </Button>
      </DialogFooter>
    </div>
  );
}

function NewToken() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<TokenCreated | null>(null);
  const close = () => {
    setOpen(false);
    setCreated(null);
  };
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Plus />
        New token
      </Button>
      <Dialog
        open={open}
        onClose={close}
        dismissible={created === null}
        title={created === null ? "New token" : `Token ${created.token.name} created`}
      >
        {created === null ? (
          <CreateForm
            onCreated={(result) => {
              setCreated(result);
              void queryClient.invalidateQueries({ queryKey: FARM_KEY });
            }}
          />
        ) : (
          <Reveal created={created} onDone={close} />
        )}
      </Dialog>
    </>
  );
}

function RevokeButton({ token }: { token: Token }) {
  const queryClient = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => api.revokeToken(token.id),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: FARM_KEY });
      showToast({
        kind: "success",
        title: `Token ${result.token.name} revoked.`,
        description: `${count(result.endedLeases.length, "lease")} ended, ${count(result.cancelledTickets.length, "ticket")} cancelled.`,
      });
    },
  });
  const leases = token.activeLeases.length;
  return (
    <ConfirmAction
      title={`Revoke ${token.name}?`}
      description={
        <>
          The token stops working at once and its open connections close.{" "}
          <strong data-testid="revoke-leases">
            {leases === 0 ? "It has no active lease." : `It ends ${leases} active ${leases === 1 ? "lease" : "leases"}`}
          </strong>
          {leases === 0 ? "" : " (revoked_by_user), and the boards are cleaned."} Its waiting tickets are cancelled.
        </>
      }
      confirm="Revoke"
      onConfirm={() => revoke.mutateAsync()}
    >
      Revoke
    </ConfirmAction>
  );
}

export function TokensPage() {
  const tokens = useQuery(tokensQuery);
  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-xl font-semibold">Tokens</h1>
        <NewToken />
      </div>
      <QueryState
        query={tokens}
        isEmpty={(list) => list.tokens.length === 0}
        empty="No token yet. Create one for each agent or computer that uses the farm."
      >
        {(list) => (
          <div className="relative overflow-x-auto rounded-lg border">
            <table className="stacked-table w-full text-sm">
              <thead className="bg-muted/50 text-left text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Name</th>
                  <th className="px-4 py-2 font-medium">Token</th>
                  <th className="px-4 py-2 font-medium">Created</th>
                  <th className="px-4 py-2 font-medium">Last use</th>
                  <th className="px-4 py-2 font-medium">Address</th>
                  <th className="px-4 py-2 font-medium">Expires</th>
                  <th className="px-4 py-2 font-medium">Active leases</th>
                  <th className="px-4 py-2 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.tokens.map((token) => (
                  <tr key={token.id} className="border-t" data-token={token.name}>
                    <td data-label="Name" className="px-4 py-2 font-medium">
                      {token.name}
                    </td>
                    <td data-label="Token" className="px-4 py-2 font-mono text-xs">
                      {token.start === null ? "–" : `${token.start}…`}
                    </td>
                    <td data-label="Created" className="px-4 py-2">
                      {formatTime(token.createdAt)}
                    </td>
                    <td data-label="Last use" className="px-4 py-2">
                      {token.lastUsedAt === null ? "never" : formatTime(token.lastUsedAt)}
                    </td>
                    <td data-label="Address" className="px-4 py-2 font-mono text-xs">
                      {token.lastIp ?? "–"}
                    </td>
                    <td data-label="Expires" className="px-4 py-2">
                      {token.expiresAt === null ? "never" : formatTime(token.expiresAt)}
                    </td>
                    <td data-label="Active leases" className="px-4 py-2 tabular-nums">
                      {token.activeLeases.length}
                    </td>
                    <td className="px-4 py-2 text-right">
                      <RevokeButton token={token} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </QueryState>
    </div>
  );
}
