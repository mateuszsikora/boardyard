// @vitest-environment jsdom
// The theme under jsdom, with the system's colour scheme faked through matchMedia: public/theme.js, which sets the
// class before the page paints, against src/lib/theme.ts; what each choice of the switch stores and shows; and that
// Auto follows the system, and a choice made in another tab arrives, with no switch on the page (the account screens).

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
// The script as the page loads it, as text, to run it as the browser would.
import THEME_JS from "../public/theme.js?raw";
import { ThemeToggle } from "../src/components/theme-toggle.tsx";
import {
  readThemeChoice,
  resolveTheme,
  setThemeChoice,
  startTheme,
  THEME_KEY,
  type ThemeChoice,
} from "../src/lib/theme.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/** The system's `prefers-color-scheme: dark`, which a test flips. */
const system = {
  dark: false,
  listeners: new Set<() => void>(),
  flip(dark: boolean) {
    this.dark = dark;
    for (const listener of this.listeners) listener();
  },
};

const matchMedia = ((query: string) => ({
  media: query,
  get matches() {
    return system.dark;
  },
  addEventListener: (_type: string, listener: () => void) => system.listeners.add(listener),
  removeEventListener: (_type: string, listener: () => void) => system.listeners.delete(listener),
})) as unknown as typeof window.matchMedia;
Object.assign(window, { matchMedia });
Object.assign(globalThis, { matchMedia });

let root: Root | null = null;
let container: HTMLElement;

beforeAll(() => {
  startTheme();
});

beforeEach(() => {
  system.dark = false;
  // The module keeps the current choice: start each test from Auto with nothing stored and a light system.
  setThemeChoice("system");
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

function render() {
  act(() => {
    root = createRoot(container);
    root.render(createElement(ThemeToggle));
  });
}

const button = (choice: string) => container.querySelector<HTMLButtonElement>(`[data-theme-choice="${choice}"]`);
const pressed = () => container.querySelector('[aria-pressed="true"]')?.getAttribute("data-theme-choice");
const dark = () => document.documentElement.classList.contains("dark");

function fromAnotherTab(choice: ThemeChoice) {
  if (choice === "system") localStorage.removeItem(THEME_KEY);
  else localStorage.setItem(THEME_KEY, choice);
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", { key: THEME_KEY, newValue: choice === "system" ? null : choice }),
    );
  });
}

describe("public/theme.js", () => {
  const cases: { stored: string | null; systemDark: boolean; expected: boolean }[] = [
    { stored: "dark", systemDark: false, expected: true },
    { stored: "light", systemDark: true, expected: false },
    { stored: null, systemDark: true, expected: true },
    { stored: null, systemDark: false, expected: false },
    { stored: "sepia", systemDark: true, expected: true },
  ];
  for (const { stored, systemDark, expected } of cases) {
    it(`sets the class as src/lib/theme.ts reads ${String(stored)} with a ${systemDark ? "dark" : "light"} system`, () => {
      if (stored !== null) localStorage.setItem(THEME_KEY, stored);
      system.dark = systemDark;
      document.documentElement.classList.toggle("dark", !expected);
      new Function(THEME_JS)();
      expect(dark()).toBe(expected);
      expect(dark()).toBe(resolveTheme(readThemeChoice(), systemDark) === "dark");
    });
  }
});

describe("the theme", () => {
  it("resolves Auto by the system and the others as they are", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  it("stores and shows each choice, and Auto follows the system while chosen", () => {
    render();
    expect(pressed()).toBe("system");
    expect(container.querySelector("fieldset")?.getAttribute("aria-label")).toBe("Theme");

    act(() => button("dark")?.click());
    expect(pressed()).toBe("dark");
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    expect(dark()).toBe(true);

    act(() => button("light")?.click());
    expect(pressed()).toBe("light");
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
    expect(dark()).toBe(false);
    act(() => system.flip(true));
    expect(dark()).toBe(false);

    act(() => button("system")?.click());
    expect(pressed()).toBe("system");
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
    expect(dark()).toBe(true);
    act(() => system.flip(false));
    expect(dark()).toBe(false);
  });

  it("takes a choice made in another tab into the switch", () => {
    render();
    fromAnotherTab("dark");
    expect(pressed()).toBe("dark");
    expect(dark()).toBe(true);
  });

  it("follows the system and other tabs with no switch on the page", () => {
    expect(container.querySelector("fieldset")).toBeNull();
    act(() => system.flip(true));
    expect(dark()).toBe(true);
    act(() => system.flip(false));
    expect(dark()).toBe(false);
    fromAnotherTab("dark");
    expect(dark()).toBe(true);
    act(() => system.flip(false));
    expect(dark()).toBe(true);
    fromAnotherTab("system");
    expect(dark()).toBe(false);
  });
});
