// The layout of every signed-in page (plan U24; docs/features/web-ui-technical.md): the header with the farm's
// name, the navigation, the live connection state, the notification icon and the owner's account with Sign out,
// the stale-data banner under it, and the page. It runs the live layer while it is mounted.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { LogOut } from "lucide-react";
import type * as React from "react";
import { useEffect } from "react";
import { api, type Session } from "../api/client.ts";
import type { LiveEvents } from "../api/live.ts";
import { ConnectionBadge, StaleBanner, useLiveSnapshot } from "./connection-status.tsx";
import { Notifications } from "./notifications.tsx";
import { Button } from "./ui/button.tsx";

export function Layout({ session, live, children }: { session: Session; live: LiveEvents; children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const snapshot = useLiveSnapshot(live);

  useEffect(() => {
    live.start();
    return () => live.stop();
  }, [live]);

  const signOut = useMutation({
    mutationFn: api.signOut,
    onSuccess: async () => {
      live.stop();
      queryClient.clear();
      await navigate({ to: "/login", search: { redirect: undefined } });
    },
  });

  return (
    <div className="flex min-h-svh flex-col">
      <header className="border-b">
        <div className="mx-auto flex h-14 max-w-7xl items-center gap-6 px-4">
          <Link to="/" className="font-semibold tracking-tight">
            boardyard
          </Link>
          <nav className="flex items-center gap-4 text-sm">
            <Link
              to="/"
              className="text-muted-foreground hover:text-foreground"
              activeProps={{ className: "text-foreground font-medium" }}
            >
              Boards
            </Link>
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <ConnectionBadge snapshot={snapshot} />
            <Notifications />
            <span className="hidden text-sm text-muted-foreground sm:inline">{session.user.email}</span>
            <Button variant="ghost" size="sm" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
              <LogOut />
              Sign out
            </Button>
          </div>
        </div>
      </header>
      <StaleBanner snapshot={snapshot} />
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6">{children}</main>
    </div>
  );
}
