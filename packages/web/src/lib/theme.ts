// The owner's theme (docs/features/web-ui-technical.md, "The theme"): light, dark, or `system` (shown as Auto), which
// follows the system's `prefers-color-scheme`. The choice is kept in localStorage `boardyard-theme` (none for
// `system`) and shown as the class `dark` on <html>, which public/theme.js sets before the page paints and this
// module keeps current from `startTheme()` on, which main.tsx calls once, so on every page, the account screens
// included: on a choice, on a change of the system's setting while the choice is `system`, and on a choice made in
// another tab.

import { useSyncExternalStore } from "react";

export type ThemeChoice = "light" | "dark" | "system";

export const THEME_KEY = "boardyard-theme";

const DARK_QUERY = "(prefers-color-scheme: dark)";

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The stored choice; `system` when there is none, it is not one of the three, or storage is blocked. */
export function readThemeChoice(): ThemeChoice {
  const stored = storage()?.getItem(THEME_KEY);
  return stored === "light" || stored === "dark" ? stored : "system";
}

function systemPrefersDark(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(DARK_QUERY).matches;
}

/** The theme a choice shows, given whether the system prefers dark. */
export function resolveTheme(choice: ThemeChoice, systemDark: boolean): "light" | "dark" {
  return choice === "system" ? (systemDark ? "dark" : "light") : choice;
}

function apply(choice: ThemeChoice): void {
  document.documentElement.classList.toggle("dark", resolveTheme(choice, systemPrefersDark()) === "dark");
}

let current: ThemeChoice | null = null;
const listeners = new Set<() => void>();

function snapshot(): ThemeChoice {
  current ??= readThemeChoice();
  return current;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function onSystemChange(): void {
  if (snapshot() === "system") apply("system");
}

function onStorage(event: StorageEvent): void {
  if (event.key !== THEME_KEY && event.key !== null) return;
  current = readThemeChoice();
  apply(current);
  emit();
}

let started = false;

/**
 * Applies the stored choice and from then on follows the system's setting (for `system`) and choices made in other
 * tabs, for the life of the page. Calling it again does nothing.
 */
export function startTheme(): void {
  if (started) return;
  started = true;
  current = readThemeChoice();
  apply(current);
  if (typeof window.matchMedia === "function") {
    window.matchMedia(DARK_QUERY).addEventListener("change", onSystemChange);
  }
  window.addEventListener("storage", onStorage);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Makes `choice` the theme: stores it, shows it, and tells every `useThemeChoice`. */
export function setThemeChoice(choice: ThemeChoice): void {
  const store = storage();
  try {
    if (choice === "system") store?.removeItem(THEME_KEY);
    else store?.setItem(THEME_KEY, choice);
  } catch {
    // Storage full or blocked: the choice holds until the page is reloaded.
  }
  current = choice;
  apply(choice);
  emit();
}

/** The current choice, kept current while mounted; a choice made in another tab reaches it once `startTheme()` ran. */
export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(subscribe, snapshot, () => "system");
}
