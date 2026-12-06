// The layout of every signed-in page (plan U24; docs/features/web-ui-technical.md): the header with the farm's
// name, the navigation, the live connection state, the theme switch, the notification icon and the owner's account
// with Sign out, the stale-data banner under it, and the page. It runs the live layer while it is mounted. Below the
// `md` breakpoint (768 px) the navigation, the theme switch, the email and Sign out move into a menu that the menu
// button opens under the header, so the header fits a phone. The menu closes on any change of page, on Escape (which
// returns the focus to the menu button), and when the window grows to `md`.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { LogOut, Menu, X } from "lucide-react";
import type * as React from "react";
import { useEffect, useRef, useState } from "react";
import { api, type Session } from "../api/client.ts";
import type { LiveEvents } from "../api/live.ts";
import { ConnectionBadge, StaleBanner, useLiveSnapshot } from "./connection-status.tsx";
import { Notifications } from "./notifications.tsx";
import { ThemeToggle } from "./theme-toggle.tsx";
import { Button } from "./ui/button.tsx";

/** The views of the spec's UI table, in its order. The Board view opens from a board. */
const NAVIGATION = [
  { to: "/", label: "Boards" },
  { to: "/queue", label: "Queue" },
  { to: "/sessions", label: "Sessions" },
  { to: "/tokens", label: "Tokens" },
  { to: "/settings", label: "Settings" },
] as const;

/** Where an Escape belongs to another layer than the menu: an open popover, or an open dialog. */
const ESCAPE_OWNERS = "[data-radix-popper-content-wrapper], dialog[open]";

export function Layout({ session, live, children }: { session: Session; live: LiveEvents; children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const snapshot = useLiveSnapshot(live);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  // Any change of page closes the menu: its own links, the logo, a notification, a link in the page, Back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the effect runs because the page changed.
  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // An Escape inside an open popover (the notifications) or dialog (a confirmation) is theirs.
      if (event.target instanceof Element && event.target.closest(ESCAPE_OWNERS)) return;
      setMenuOpen(false);
      menuButton.current?.focus();
    };
    // The menu exists only below `md`; a window that grows past it closes the menu, so it is not open on return.
    const wide = typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 48rem)") : null;
    const onWide = () => {
      if (wide?.matches) setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    wide?.addEventListener("change", onWide);
    return () => {
      window.removeEventListener("keydown", onKey);
      wide?.removeEventListener("change", onWide);
    };
  }, [menuOpen]);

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
          <nav aria-label="Main" className="hidden items-center gap-4 text-sm md:flex">
            {NAVIGATION.map((item) => (
              <Link
                key={item.to}
                to={item.to}
                activeOptions={{ exact: item.to === "/" }}
                activeProps={{ className: "text-foreground font-medium" }}
                inactiveProps={{ className: "text-muted-foreground hover:text-foreground" }}
              >
                {item.label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <ConnectionBadge snapshot={snapshot} />
            <ThemeToggle className="hidden md:flex" />
            <Notifications />
            <span className="hidden text-sm text-muted-foreground xl:inline">{session.user.email}</span>
            <Button
              variant="ghost"
              size="sm"
              className="hidden md:inline-flex"
              aria-label="Sign out"
              title={`Sign out ${session.user.email}`}
              onClick={() => signOut.mutate()}
              disabled={signOut.isPending}
            >
              <LogOut />
              <span className="hidden lg:inline">Sign out</span>
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="md:hidden"
              aria-label={menuOpen ? "Close menu" : "Open menu"}
              aria-expanded={menuOpen}
              ref={menuButton}
              aria-controls="layout-menu"
              onClick={() => setMenuOpen((open) => !open)}
            >
              {menuOpen ? <X /> : <Menu />}
            </Button>
          </div>
        </div>
        {menuOpen ? (
          <div id="layout-menu" className="border-t md:hidden">
            <nav aria-label="Main" className="grid gap-1 px-4 py-2 text-sm">
              {NAVIGATION.map((item) => (
                <Link
                  key={item.to}
                  to={item.to}
                  activeOptions={{ exact: item.to === "/" }}
                  className="rounded-md px-2 py-2 hover:bg-accent"
                  activeProps={{ className: "bg-accent text-foreground font-medium" }}
                  inactiveProps={{ className: "text-muted-foreground hover:text-foreground" }}
                >
                  {item.label}
                </Link>
              ))}
            </nav>
            <div className="flex items-center justify-between gap-3 border-t px-4 py-3">
              <span className="min-w-0 truncate text-sm text-muted-foreground">{session.user.email}</span>
              <ThemeToggle />
            </div>
            <div className="px-4 pb-3">
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={() => signOut.mutate()}
                disabled={signOut.isPending}
              >
                <LogOut />
                Sign out
              </Button>
            </div>
          </div>
        ) : null}
      </header>
      <StaleBanner snapshot={snapshot} />
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6">{children}</main>
    </div>
  );
}
