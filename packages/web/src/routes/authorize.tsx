// The Authorize page (docs/features/web-ui-user.md, "Signing in by"): where the owner approves a sign-in of `by`
// through the browser. The owner types the code `by login` shows (a link never carries it, so a link someone sends
// approves nothing), sees who asks, what the server checked (the address, the token it replaces) apart from what the
// client only says (its host name, platform and version), names the token or keeps the replaced token's name, may
// set an expiry, and approves or denies. The terminal then gets the token on its next poll.

import { type DeviceAuthRequest, TokenNameSchema } from "@boardyard/shared";
import { useMutation } from "@tanstack/react-query";
import type * as React from "react";
import { useState } from "react";
import { api } from "../api/client.ts";
import { InlineError } from "../components/query-state.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import { formatAge, formatDuration, formatRemaining, formatTime, useNow } from "../lib/format.ts";
import { expiryFrom } from "./tokens.tsx";

/** `1 active lease`, `2 active leases`. */
const leases = (n: number) => `${n} active ${n === 1 ? "lease" : "leases"}`;

/** The last use of a replaced token stands out when it came from another address than the sign-in. */
const lastUseClass = (lastIp: string | null, ip: string | null) =>
  lastIp !== null && lastIp !== ip ? "font-medium text-destructive" : "text-muted-foreground";

/** How close an inherited expiry may come before the page says so: a sign-in to renew a token would keep it. */
export const EXPIRY_SOON_MS = 7 * 86_400_000;

const soon = (at: string, now: number) => new Date(at).getTime() - now < EXPIRY_SOON_MS;

/** What the page shows for a request that can no longer be decided. */
export const CLOSED: Record<Exclude<DeviceAuthRequest["state"], "pending">, string> = {
  approved: "This sign-in was approved already. Go back to the terminal.",
  denied: "This sign-in was denied.",
  expired: "This code expired. Run by login again for a new one.",
};

function CodeForm({ onFound }: { onFound: (request: DeviceAuthRequest) => void }) {
  const lookup = useMutation({ mutationFn: api.lookupDeviceAuth, meta: { toast: false }, onSuccess: onFound });
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const code = String(new FormData(event.currentTarget).get("code") ?? "").trim();
    if (code !== "") lookup.mutate(code);
  };
  return (
    <form className="grid gap-4" onSubmit={submit}>
      <div className="grid gap-2">
        <Label htmlFor="device-code">Code from the terminal</Label>
        <Input
          id="device-code"
          name="code"
          placeholder="WDJB-MJHT"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          className="font-mono uppercase tracking-widest"
          required
        />
        <p className="text-xs text-muted-foreground">
          <code className="font-mono">by login</code> shows it. It is valid for 10 minutes.
        </p>
      </div>
      {lookup.isError ? <InlineError error={lookup.error} /> : null}
      <Button type="submit" disabled={lookup.isPending} className="justify-self-start">
        Continue
      </Button>
    </form>
  );
}

/** An ISO time as the value of a `datetime-local` input, in local time: `2027-06-30T14:05`. */
export function localInputValue(at: string): string {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="break-words">{children}</dd>
    </>
  );
}

function Decide({
  request,
  onDecided,
}: {
  request: DeviceAuthRequest;
  onDecided: (request: DeviceAuthRequest) => void;
}) {
  const now = useNow();
  const [problem, setProblem] = useState<string | null>(null);
  const replaces = request.replaces;
  // A replacing sign-in keeps the replaced token's expiry unless the owner changes it here.
  const [expires, setExpires] = useState(replaces?.expiresAt != null);
  // The inherited expiry as the field shows it; the warning about it goes once the owner picks another date.
  const inherited = replaces?.expiresAt == null ? null : localInputValue(replaces.expiresAt);
  const [expiryValue, setExpiryValue] = useState(inherited ?? "");
  const approve = useMutation({ mutationFn: api.approveDeviceAuth, meta: { toast: false }, onSuccess: onDecided });
  const deny = useMutation({
    mutationFn: () => api.denyDeviceAuth(request.userCode),
    meta: { toast: false },
    onSuccess: onDecided,
  });
  const expired = new Date(request.expiresAt).getTime() <= now;
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    // A replacing sign-in keeps its token's name, which the server knows: no name is sent.
    let name: string | undefined;
    if (replaces === null) {
      const parsed = TokenNameSchema.safeParse(String(form.get("name") ?? "").trim());
      if (!parsed.success) {
        setProblem(parsed.error.issues[0]?.message ?? "Not a token name.");
        return;
      }
      name = parsed.data;
    }
    // Without an expiry: none for a new token; null, so the replaced token's expiry is dropped as the form says.
    let expiresAt: string | null | undefined = replaces === null ? undefined : null;
    if (expires) {
      const expiry = expiryFrom(String(form.get("expiresAt") ?? ""), Date.now());
      if ("error" in expiry) {
        setProblem(expiry.error);
        return;
      }
      expiresAt = expiry.at;
    }
    setProblem(null);
    approve.mutate({
      userCode: request.userCode,
      ...(name === undefined ? {} : { name }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    });
  };
  return (
    <form className="grid gap-5" onSubmit={submit} noValidate>
      <p className="text-sm">
        Check that the terminal shows the code{" "}
        <strong className="font-mono whitespace-nowrap">{request.userCode}</strong>. Approve only a sign-in you started
        yourself, or one a person you trust asked you for.
      </p>
      <dl className="grid grid-cols-[6.5rem_1fr] gap-x-4 gap-y-1 text-sm" data-testid="device-auth-checked">
        <Fact label="Address">
          {request.ip ?? "unknown"}
          {request.forwardedIgnored ? (
            <span className="block text-xs text-muted-foreground">
              The request carried proxy headers from this address, which were ignored: it is not a trusted proxy
              (BOARDYARD_TRUSTED_PROXY).
            </span>
          ) : null}
        </Fact>
        <Fact label="Asked at">{formatTime(request.startedAt)}</Fact>
        <Fact label="Expires in">{formatRemaining(request.expiresAt, now)}</Fact>
      </dl>
      <div className="grid gap-1 text-sm">
        <p className="text-xs text-muted-foreground">The client says, and the farm cannot check:</p>
        <dl className="grid grid-cols-[6.5rem_1fr] gap-x-4 gap-y-1" data-testid="device-auth-reported">
          <Fact label="Machine">{request.client.hostname}</Fact>
          <Fact label="Platform">{request.client.platform}</Fact>
          <Fact label="by version">{request.client.version}</Fact>
        </dl>
      </div>
      {replaces === null ? (
        <div className="grid gap-2">
          <Label htmlFor="device-auth-name">Token name</Label>
          <Input id="device-auth-name" name="name" defaultValue={request.suggestedName} autoComplete="off" required />
          <p className="text-xs text-muted-foreground">
            The machine's name on the farm; its leases and tickets belong to it. Letters, digits and ._-, up to 32.
          </p>
        </div>
      ) : (
        <div className="grid gap-2 rounded-md border p-3 text-sm" data-testid="device-auth-replaces">
          <p>
            Replaces the token <strong>{replaces.name}</strong>, with {leases(replaces.activeLeases.length)}, which{" "}
            {replaces.activeLeases.length === 1 ? "stays" : "stay"} with the new token. The new token keeps the name;
            the old one stops working once the terminal has the new one.
          </p>
          <p data-testid="device-auth-last-use" className={lastUseClass(replaces.lastIp, request.ip)}>
            {replaces.lastUsedAt === null
              ? "The farm has not seen this token used yet."
              : `The farm last saw it used from ${replaces.lastIp ?? "an unknown address"}, ${formatAge(replaces.lastUsedAt, now)} ago${
                  replaces.lastIp !== null && replaces.lastIp !== request.ip
                    ? ", not the address this sign-in comes from: approve only if you know why."
                    : "."
                }`}
          </p>
        </div>
      )}
      <div className="grid gap-2">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={expires}
            onChange={(event) => {
              setExpires(event.target.checked);
              // The date field mounts again with the inherited date.
              setExpiryValue(inherited ?? "");
            }}
          />
          The token expires
        </label>
        {expires ? (
          <Input
            type="datetime-local"
            name="expiresAt"
            aria-label="Expires at"
            defaultValue={inherited ?? undefined}
            onChange={(event) => setExpiryValue(event.target.value)}
          />
        ) : null}
        {replaces?.expiresAt != null && expires && expiryValue === inherited && soon(replaces.expiresAt, now) ? (
          <p className="text-xs font-medium text-destructive" data-testid="device-auth-expiry-soon">
            The replaced token expires in {formatDuration((new Date(replaces.expiresAt).getTime() - now) / 1000)}, and
            the new one keeps that date: set a later one to renew it.
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {replaces?.expiresAt == null
            ? "Without an expiry the token works until it is revoked."
            : "Filled with the replaced token's expiry. Without an expiry the token works until it is revoked."}
        </p>
      </div>
      {problem === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
      {approve.isError ? <InlineError error={approve.error} /> : null}
      {deny.isError ? <InlineError error={deny.error} /> : null}
      {expired ? (
        <p role="alert" className="text-sm text-destructive">
          {CLOSED.expired}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={expired || approve.isPending || deny.isPending}>
          Authorize
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={expired || approve.isPending || deny.isPending}
          onClick={() => deny.mutate()}
        >
          Deny
        </Button>
      </div>
    </form>
  );
}

export function AuthorizePage() {
  const [request, setRequest] = useState<DeviceAuthRequest | null>(null);
  const [decided, setDecided] = useState<DeviceAuthRequest | null>(null);
  let body: React.ReactNode;
  if (decided !== null) {
    body = (
      <p className="text-sm" role="status">
        {decided.state === "approved"
          ? "Authorized. Go back to the terminal: by finishes signing in there."
          : "Denied. The terminal says so and gets no token."}
      </p>
    );
  } else if (request === null) {
    body = <CodeForm onFound={setRequest} />;
  } else if (request.state !== "pending") {
    body = (
      <div className="grid gap-4">
        <p className="text-sm" role="status">
          {CLOSED[request.state]}
        </p>
        <Button variant="outline" className="justify-self-start" onClick={() => setRequest(null)}>
          Enter another code
        </Button>
      </div>
    );
  } else {
    body = <Decide request={request} onDecided={setDecided} />;
  }
  return (
    <div className="mx-auto grid max-w-xl gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Authorize by</CardTitle>
          <CardDescription>
            A <code className="font-mono">by</code> on some machine asks for a token for this farm.
          </CardDescription>
        </CardHeader>
        <CardContent>{body}</CardContent>
      </Card>
    </div>
  );
}
